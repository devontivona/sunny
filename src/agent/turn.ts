import { readFileSync } from 'node:fs';
import { convertToModelMessages, type ModelMessage, type UIMessage } from 'ai';
import type { StoredMessage } from '../gateway/store.js';
import {
  MEDIA,
  dataUrl,
  isHeic,
  modelIngestKind,
  prepareImageForModel,
  type AttachmentRef,
  videoSheetPath,
  type PreparedImage,
} from '../gateway/media.js';
import { relayText, type Relay } from '../untrusted.js';
import { groupSpeakerPrefix as speakerPrefix, isDirectSpeech, lastToolIndex } from './delivery.js';

/**
 * Stored-row → model-message conversion + inbound media resolution (D-MG9 / D-MM3).
 *
 * The side-effect-FREE delivery helpers (classification, steer folding, the persisted
 * turn-record builder) live in `delivery.ts` so they stay Node-free and sandbox-safe
 * for the durable workflow; they are re-exported here so existing `./turn.js` imports
 * keep working. The functions that remain in this module read the filesystem (inbound
 * media), so this module is NOT safe to import from workflow/orchestrator code.
 */
export {
  assistantUIMessageFromResponse,
  buildTurnRecord,
  calledStaySilent,
  classifyTextDelivery,
  extractFinalText,
  extractInterimText,
  extractScratch,
  extractSends,
  extractTranslatorUpdates,
  groupSpeakerPrefix,
  steerMessageText,
  translatorPart,
  trimTrailingNonUser,
  usageOf,
  type Delivery,
  type TurnUsage,
} from './delivery.js';

/**
 * Convert the stored recent window (D-MG9) into model messages. Each row carries a
 * `UIMessage` payload — the real turn (scratch + tool calls incl. every
 * `send_message`) — so the converted history reflects what actually happened.
 * Legacy pre-D-MG9 rows (no payload) get a minimal reconstruction.
 */
export interface MediaResolveOptions {
  /** Injectable byte reader (tests pass a fake; production reads from disk). */
  readFile?: (path: string) => Buffer;
  /** How notes name a saved file. Default: where it is on this host. */
  fileName?: (path: string) => string;
  /** Injectable image preparer (tests fake it; production downscales via ImageMagick). */
  prepareImage?: (bytes: Buffer, mediaType: string) => PreparedImage | null;
  maxInlineCount?: number;
  maxInlineBytes?: number;
  /** `direct`: replay assistant turns as exactly what the person received (`renderAsHeard`),
   *  ignoring the two translator options below. */
  speechMode?: 'direct' | 'narrated';
  /** How persisted `data-translator` parts render in history (config.translatorHistory,
   *  text-delivery Phase 3): 'attributed' (default) — as `[progress update relayed to
   *  <subject>: "…"]` text lines, so the model knows what the user already heard;
   *  'excluded' — stripped (the A/B arm). Read-time only, like `envelope`. */
  translatorHistory?: 'attributed' | 'excluded';
  /** Whom the attributed line names (the owner; cosmetic context). */
  translatorSubject?: string;
}

export function toModelMessages(
  window: StoredMessage[],
  isGroup: boolean,
  opts: MediaResolveOptions = {},
): Promise<ModelMessage[]> {
  const renderSpeech = (msg: Omit<UIMessage, 'id'>): Omit<UIMessage, 'id'> =>
    opts.speechMode === 'direct'
      ? renderAsHeard(msg)
      : renderTranslatorParts(
          // Interim notes are marked BEFORE translator parts render to text — a relayed
          // update WAS seen and must never be wrapped as a private note.
          renderInterimNoteParts(msg, opts.translatorSubject ?? 'the user'),
          opts.translatorHistory ?? 'attributed',
          opts.translatorSubject ?? 'the user',
        );
  const ui = window.map((row) =>
    stripReasoning(
      resolveMedia(renderDeliveryFailureParts(renderSpeech(rowToUIMessage(row, isGroup))), opts),
    ),
  );
  return convertToModelMessages(ui.map(splitSteps), { ignoreIncompleteToolCalls: true }).then(
    (messages) => messages.map(ensureNonEmptyUserContent),
  );
}

/**
 * Put a step boundary wherever a past turn's text follows a tool part, so it converts to
 * `call → result → text`, the order it happened in. Rows store no boundaries, and without one the
 * converter emits `[call, text] → result`: history in which Sunny announces the outcome before the
 * tool has run and then says nothing once it has.
 */
function splitSteps(msg: Omit<UIMessage, 'id'>): Omit<UIMessage, 'id'> {
  if (msg.role !== 'assistant') return msg;
  const parts = msg.parts.flatMap((p, i): UIMessage['parts'] =>
    p.type === 'text' && msg.parts[i - 1]?.type.startsWith('tool-')
      ? [{ type: 'step-start' }, p]
      : [p],
  );
  return { ...msg, parts };
}

/**
 * A user message that renders to NO content becomes a bracketed note instead of an empty
 * message. Real case (2026-07-12): a carrier-side media failure delivers an inbound webhook
 * with empty text and no attachment → the row renders to `content: []` → the Anthropic API
 * 400s the whole turn ("user messages must have non-empty content") UNLESS merge-geometry
 * happens to fold it into an adjacent tool message — so one such row poisoned every
 * subsequent turn on the owner thread. An empty arrival is also real information the model
 * should see (it can say "your image didn't come through") rather than a hole.
 */
function ensureNonEmptyUserContent(m: ModelMessage): ModelMessage {
  if (m.role !== 'user') return m;
  const empty =
    typeof m.content === 'string'
      ? m.content.trim() === ''
      : m.content.length === 0 || m.content.every((p) => p.type === 'text' && p.text.trim() === '');
  if (!empty) return m;
  return {
    ...m,
    content: [
      {
        type: 'text',
        text: '[a message arrived here with no readable content — e.g. an attachment the carrier failed to deliver]',
      },
    ],
  };
}

/**
 * Render a persisted `data-delivery-failure` part (delivery-status-tracking: a send whose
 * Sendblue status callbacks reported terminal failure after retries) as a bracketed text
 * line, so future turns KNOW the preceding reply never reached the person — instead of
 * "waiting" on an answer to a message nobody received (the Kate phantom-send incidents,
 * Jul 05 + Jul 07 2026). Always rendered — an undelivered message is a fact the model must
 * see, not an A/B arm.
 */
export function renderDeliveryFailureParts(msg: Omit<UIMessage, 'id'>): Omit<UIMessage, 'id'> {
  if (!msg.parts.some((p) => p.type === 'data-delivery-failure')) return msg;
  return {
    ...msg,
    parts: msg.parts.map((p) =>
      p.type === 'data-delivery-failure'
        ? ({
            type: 'text',
            text: `\n[${(p as { data?: { note?: string } }).data?.note ?? 'DELIVERY FAILURE: this message was never delivered'}]`,
          } as UIMessage['parts'][number])
        : p,
    ),
  };
}

/**
 * Render a persisted turn's `data-translator` parts (relayed progress updates, text-delivery
 * Phase 3) for history replay. `attributed` converts each to a bracketed text line — the model
 * should know what the user already heard so the final reply doesn't repeat it; `excluded`
 * strips them (the A/B arm). Rows always persist the parts; this is READ-time only (the
 * `stripReasoning`/`envelope` pattern), so toggling the config needs no migration — it just
 * invalidates the prompt cache once.
 */
export function renderTranslatorParts(
  msg: Omit<UIMessage, 'id'>,
  mode: 'attributed' | 'excluded',
  subject: string,
): Omit<UIMessage, 'id'> {
  if (!msg.parts.some((p) => p.type === 'data-translator')) return msg;
  if (mode === 'excluded') {
    return { ...msg, parts: msg.parts.filter((p) => p.type !== 'data-translator') };
  }
  return {
    ...msg,
    parts: msg.parts.map((p) =>
      p.type === 'data-translator'
        ? ({
            type: 'text',
            text: `[progress update relayed to ${subject}: ${JSON.stringify(
              (p as { data?: { text?: string } }).data?.text ?? '',
            )}]`,
          } as UIMessage['parts'][number])
        : p,
    ),
  };
}

/**
 * Render a past assistant turn as exactly what the person received (`speechMode: 'direct'`):
 * plain text for what was sent, nothing for what was not. No bracketed labels. The model copied
 * those into its own output, then acted as if the copy had been delivered (2026-12-30).
 *
 * Rows written under `direct` only need unsent text dropped. For older rows, text at/before the
 * last tool call was hidden, so it is dropped too. So are relayed translator updates: the person
 * did receive those, but another model wrote them, and replaying them taught this one to open
 * quick jobs with the same filler.
 */
export function renderAsHeard(msg: Omit<UIMessage, 'id'>): Omit<UIMessage, 'id'> {
  if (msg.role !== 'assistant') return msg;
  const boundary = isDirectSpeech(msg.metadata) ? -1 : lastToolIndex(msg.parts);
  const parts = msg.parts.flatMap((p, i): UIMessage['parts'] => {
    if (p.type === 'data-unsent' || p.type === 'data-translator') return [];
    return p.type === 'text' && i <= boundary ? [] : [p];
  });
  return { ...msg, parts };
}

/**
 * Wrap a past assistant turn's INTERIM text parts — everything at/before its last tool
 * call, i.e. text the user never received (only the final text is delivered; see
 * extractFinalText) — as bracketed private-working-note lines for history replay. Without
 * this the model re-reads its own undelivered narration as ordinary assistant text and
 * believes it already told the user (the 2026-07-18 CVV-landmine confession that never
 * left an interim part). Skips `fallback_text` turns: there the recovery backstop composed
 * the delivered reply FROM the narration, so "not sent" would be the opposite lie.
 * READ-time only (the translator/envelope pattern) — rows persist unchanged.
 */
export function renderInterimNoteParts(
  msg: Omit<UIMessage, 'id'>,
  subject: string,
): Omit<UIMessage, 'id'> {
  if (msg.role !== 'assistant') return msg;
  const delivered = (msg.metadata as { delivered?: string } | undefined)?.delivered;
  if (delivered === 'fallback_text') return msg;
  const boundary = lastToolIndex(msg.parts);
  if (boundary < 0) return msg;
  let changed = false;
  const parts = msg.parts.map((p, i) => {
    if (i > boundary || p.type !== 'text') return p;
    const text = (p as { text: string }).text;
    if (!text.trim()) return p;
    changed = true;
    return {
      type: 'text',
      text: `[private working note — not sent to ${subject}: ${JSON.stringify(text)}]`,
    } as UIMessage['parts'][number];
  });
  return changed ? { ...msg, parts } : msg;
}

/**
 * Drop `reasoning` (extended-thinking) parts from a stored message before it is replayed
 * as history. The durable agent's `collectUIMessages` persists thinking blocks; re-sending
 * them in a later turn's prompt is REJECTED by Anthropic ("`thinking`/`redacted_thinking`
 * blocks in the latest assistant message cannot be modified"). Thinking is private (D-MG8)
 * and only meaningful within its own generation, so history carries none — the live turn
 * manages its current-turn thinking itself. Also drops `step-start` UI markers (model-irrelevant).
 */
function stripReasoning(msg: Omit<UIMessage, 'id'>): Omit<UIMessage, 'id'> {
  if (!msg.parts.some((p) => p.type === 'reasoning' || p.type === 'step-start')) return msg;
  return {
    ...msg,
    parts: msg.parts.filter((p) => p.type !== 'reasoning' && p.type !== 'step-start'),
  };
}

/**
 * Resolve a message's persisted media refs to model content (D-MM3). On user
 * messages each `data-attachment` part becomes, best-effort: an inlined file part
 * for an ingestible image/PDF, or a text note (`[attachment: …, saved at …]`) for
 * anything the model can't ingest, an over-cap/over-size item, or one that failed
 * to save — nothing is silently dropped. Non-user messages keep no media parts
 * (outbound media is recorded in the send tool's output, not re-fed to the model).
 */
function resolveMedia(
  msg: Omit<UIMessage, 'id'>,
  opts: MediaResolveOptions,
): Omit<UIMessage, 'id'> {
  const hasAttachment = msg.parts.some((p) => p.type === 'data-attachment');
  if (!hasAttachment) return msg;
  if (msg.role !== 'user') {
    return { ...msg, parts: msg.parts.filter((p) => p.type !== 'data-attachment') };
  }
  return { ...msg, parts: resolveInboundMediaParts(msg.parts, opts) };
}

export function resolveInboundMediaParts(
  parts: UIMessage['parts'],
  opts: MediaResolveOptions = {},
): UIMessage['parts'] {
  const read = opts.readFile ?? ((p: string) => readFileSync(p));
  const prepare = opts.prepareImage ?? prepareImageForModel;
  const maxCount = opts.maxInlineCount ?? MEDIA.maxInlineCount;
  const maxBytes = opts.maxInlineBytes ?? MEDIA.maxInlineBytes;
  let inlined = 0;
  const out: UIMessage['parts'] = [];
  for (const part of parts) {
    if (part.type !== 'data-attachment') {
      out.push(part);
      continue;
    }
    const ref = (part as { data?: AttachmentRef }).data;
    if (!ref) continue;
    const fileName = opts.fileName ?? ((p: string) => p);
    const atCap = inlined >= maxCount;
    const shown = attachmentToPart(ref, { read, prepare, maxBytes, atCap, fileName });
    if (shown.type === 'file') {
      inlined++;
      // Without host paths, its name is the only way to send it on or copy it (`photo_copy`).
      const name = ref.path && fileName(ref.path);
      if (name?.startsWith('media:')) out.push(note(`[${name}:]`));
    }
    out.push(shown);
    if (shown.type !== 'file' && ref.kind === 'video' && ref.path && inlined < maxCount) {
      // A video itself stays a note; its contact sheet, when the channel made one, is viewable.
      try {
        const sheet = filePart('image/jpeg', `${ref.name} frames`, read(videoSheetPath(ref.path)));
        out.push(note(`[up to nine frames sampled evenly from ${ref.name}, in order:]`), sheet);
        inlined++;
      } catch {
        // no sheet: the note alone is the honest rendering
      }
    }
  }
  return out;
}

function note(text: string): UIMessage['parts'][number] {
  return { type: 'text', text } as UIMessage['parts'][number];
}

function filePart(mediaType: string, name: string, bytes: Buffer): UIMessage['parts'][number] {
  return {
    type: 'file',
    mediaType,
    filename: name,
    url: dataUrl(bytes, mediaType),
  } as UIMessage['parts'][number];
}

function attachmentToPart(
  ref: AttachmentRef,
  ctx: {
    read: (p: string) => Buffer;
    prepare: (bytes: Buffer, mediaType: string) => PreparedImage | null;
    maxBytes: number;
    atCap: boolean;
    fileName: (path: string) => string;
  },
): UIMessage['parts'][number] {
  const at = ref.path ? `, saved at ${ctx.fileName(ref.path)}` : '';
  const head = `[attachment: ${ref.name} (${ref.mediaType})`;
  if (ref.error || !ref.path)
    return note(`${head} — could not be saved: ${ref.error ?? 'no file'}]`);
  if (ctx.atCap) return note(`${head}${at} — not inlined (attachment limit reached)]`);

  // Best-effort by type (D-MM3): images (incl. HEIC) are downscaled + re-encoded;
  // PDFs inline as documents; everything else degrades to a saved-file note.
  const ingest = modelIngestKind(ref.mediaType);
  const image = ingest === 'image' || isHeic(ref.mediaType);
  if (!ingest && !image) return note(`${head}${at}]`);

  let bytes: Buffer;
  try {
    bytes = ctx.read(ref.path);
  } catch {
    return note(`${head}${at} — could not be read]`);
  }

  if (ingest === 'document') {
    // PDF — inline as-is (don't recompress documents).
    if (bytes.length > ctx.maxBytes)
      return note(`${head}${at} — too large to inline (${bytes.length} bytes)]`);
    return filePart(ref.mediaType, ref.name, bytes);
  }

  // Image: downscale + re-encode (transcodes HEIC, shrinks large photos).
  const prepared = ctx.prepare(bytes, ref.mediaType);
  if (!prepared) return note(`${head}${at} — could not convert to a viewable image]`);
  if (prepared.bytes.length > ctx.maxBytes)
    return note(`${head}${at} — too large to inline (${prepared.bytes.length} bytes)]`);
  return filePart(prepared.mediaType, ref.name, prepared.bytes);
}

/** A message someone had Sunny pass on, labelled and quoted. */
function renderRelay(msg: UIMessage): UIMessage {
  if (!msg.parts?.some((p) => p.type === 'data-relay')) return msg;
  return {
    ...msg,
    parts: msg.parts.map((p) =>
      p.type === 'data-relay' ? { type: 'text', text: relayText(p.data as Relay) } : p,
    ),
  };
}

export function rowToUIMessage(row: StoredMessage, isGroup: boolean): Omit<UIMessage, 'id'> {
  const prefix = row.role === 'user' && isGroup ? speakerPrefix(row.senderName) : '';
  if (row.payload && typeof row.payload === 'object') {
    const msg = renderRelay(row.payload as UIMessage);
    if (prefix && msg.role === 'user') return prefixUserMessage(msg, prefix);
    return msg;
  }
  // Legacy row (pre-D-MG9): minimal reconstruction.
  if (row.role === 'user') {
    return { role: 'user', parts: [{ type: 'text', text: prefix + row.text }] };
  }
  return { role: 'assistant', parts: [{ type: 'text', text: row.text }] };
}

/** Prefix the speaker/envelope onto a user message's text part(s) (R1). */
export function prefixUserMessage(msg: UIMessage, prefix: string): UIMessage {
  return {
    ...msg,
    parts: msg.parts.map((p) => (p.type === 'text' ? { ...p, text: prefix + p.text } : p)),
  };
}
