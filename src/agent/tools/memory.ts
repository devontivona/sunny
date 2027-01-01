import { accountsOf } from '../../accounts/directory.js';
import type { Scope } from '../../accounts/scope.js';
import { mediaName } from '../../app-channel/ownership.js';
import type { SunnyConfig } from '../../config/index.js';
import type { ConversationStore, StoredMessage } from '../../gateway/store.js';
import { isGroupThreadId } from '../../gateway/threadId.js';
import { attachmentRefsOf } from '../../gateway/media.js';
import {
  applyFamilyWrite,
  applyMemoryWrite,
  isFamilyFile,
  MemoryOverflowError,
  memoryPaths,
  readFamilyTopic,
  readTopic,
  type MemoryWriteInput,
} from '../../memory/index.js';
import { inline, relayOf, relayText, type Relay } from '../../untrusted.js';
import { stripBinaryRuns, stringifyToolValue } from '../delivery.js';

/** Apply a memory write, returning a result/error string (never throws). */
export async function execMemoryWrite(
  config: SunnyConfig,
  scope: Scope,
  input: MemoryWriteInput,
  /** The person is in this conversation. Only then can something be shared with a family. */
  attended = false,
): Promise<string> {
  try {
    if (isFamilyFile(input.file)) {
      if (!attended)
        return (
          'ERROR: only the person can share something with their family, and nobody is here to ' +
          'ask. Put it in their own memory.'
        );
      return await applyFamilyWrite(config, scope, input);
    }
    return await applyMemoryWrite(config, scope, input);
  } catch (err) {
    if (err instanceof MemoryOverflowError) return `ERROR (overflow): ${err.message}`;
    return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Read a topic doc by name, or a not-found message. */
export function execReadTopic(config: SunnyConfig, scope: Scope, name: string): string {
  try {
    if (isFamilyFile(name)) return readFamilyTopic(config, scope, name);
    return readTopic(memoryPaths(config, scope), name) ?? `(no topic doc named "${name}")`;
  } catch (err) {
    return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Keyword-recall older messages across the conversations this run may see (every one of its
 * account's own), formatted for the model to summarize. Each hit is attributed with WHO said it and
 * WHICH conversation it was in.
 *
 * Recall v2 (context-lifecycle): each hit is a match SNIPPET (never the whole stored row —
 * the projection now carries tool-result extracts), tagged with the message id for
 * `recall_expand`, plus each attachment's name and saved disk path so an old file can be
 * re-read instead of re-requested.
 */
export async function execRecall(
  store: ConversationStore,
  config: SunnyConfig,
  scope: Scope,
  query: string,
  limit?: number,
): Promise<string> {
  const hits = await store.recall(scope, query, limit ?? 10);
  if (hits.length === 0) return `(no past messages match "${query}")`;
  return hits
    .map((m) => {
      const where = labelForThread(m.threadId);
      const match = m.snippet.replace(/\s+/g, ' ').trim() || m.text.slice(0, 200);
      const snippet = relayOf(m.payload) ? inline(match, 1000) : match;
      const head = `[${m.timestamp.toISOString().slice(0, 10)}] ${speakerOf(m)} (in ${where}) [id:${m.messageId}]: ${snippet}`;
      return [head, ...attachmentLines(m, pathNamer(config, scope))].join('\n');
    })
    .join('\n');
}

/** Who said a stored message. One someone had Sunny pass on is theirs, and neither Sunny's nor this
 *  person's. */
function speakerOf(m: StoredMessage): string {
  if (m.role === 'assistant') return 'Sunny';
  const relay = relayOf(m.payload);
  return relay
    ? `A message you passed on from ${inline(relay.from.name)}`
    : (m.senderName ?? m.senderId);
}

/** How a run is told where a file is: owners get the path, everyone else a name for it. */
export function pathNamer(config: SunnyConfig, scope: Scope): (path: string) => string {
  const owners =
    scope.kind === 'group' || accountsOf(config).byId(scope.account.id)?.role === 'owner';
  return owners ? (path) => path : mediaName;
}

/** Rendered attachment lines for a stored row (name + saved disk path — files persist
 *  forever, so a hit's attachment is always one file_read away). */
function attachmentLines(m: StoredMessage, at: (path: string) => string): string[] {
  return attachmentRefsOf(m.payload).map((ref) =>
    ref.path && !ref.error
      ? `    attachment: ${ref.name} (${ref.mediaType}) — saved at ${at(ref.path)}`
      : `    attachment: ${ref.name} (${ref.mediaType}) — not saved${ref.error ? ` (${ref.error})` : ''}`,
  );
}

/** Cap for one expanded row (context-lifecycle recall v2 — fetch deeply, but bounded). */
const RECALL_EXPAND_MAX_CHARS = 20_000;

/**
 * Deep-fetch ONE stored message in full by the id a recall snippet showed
 * (context-lifecycle recall v2): the spoken/narration text, this turn's tool calls with
 * their (binary-stripped) outputs, and each attachment's name + saved path. Length-capped.
 */
export async function execRecallExpand(
  store: ConversationStore,
  config: SunnyConfig,
  scope: Scope,
  messageId: string,
): Promise<string> {
  const m = await store.messageById(scope, messageId);
  if (!m) return `(no stored message with id "${messageId}" — use the id shown by recall_history)`;
  const where = labelForThread(m.threadId);
  const header = `[${m.timestamp.toISOString()}] ${speakerOf(m)} (in ${where}) [id:${m.messageId}]`;
  const body = renderFullRow(m, pathNamer(config, scope));
  const out = `${header}\n${body}`;
  return out.length > RECALL_EXPAND_MAX_CHARS
    ? `${out.slice(0, RECALL_EXPAND_MAX_CHARS)}\n…(truncated at ${RECALL_EXPAND_MAX_CHARS} chars)`
    : out;
}

/** Render a stored row in full from its rich payload (falls back to the flat text
 *  projection for legacy rows with no payload). */
function renderFullRow(m: StoredMessage, at: (path: string) => string): string {
  const parts = (m.payload as { parts?: Array<Record<string, unknown>> } | null)?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return m.text;
  const lines: string[] = [];
  for (const p of parts) {
    const type = typeof p.type === 'string' ? p.type : '';
    if (type === 'text' && typeof p.text === 'string' && p.text.trim()) {
      lines.push(p.text.trim());
    } else if (type === 'data-relay') {
      lines.push(relayText(p.data as Relay));
    } else if (type === 'data-attachment') {
      const ref = p.data as { name?: string; mediaType?: string; path?: string | null } | undefined;
      if (ref) {
        lines.push(
          ref.path
            ? `attachment: ${ref.name} (${ref.mediaType}) — saved at ${at(ref.path)}`
            : `attachment: ${ref.name} (${ref.mediaType}) — not saved`,
        );
      }
    } else if (type === 'data-translator') {
      const d = p.data as { text?: string } | undefined;
      if (d?.text) lines.push(`[progress update relayed: "${d.text}"]`);
    } else if (type === 'data-delivery-failure') {
      const d = p.data as { note?: string } | undefined;
      if (d?.note) lines.push(`[DELIVERY FAILURE: ${d.note}]`);
    } else if (type.startsWith('tool-')) {
      const name = type.slice('tool-'.length);
      const input = stripBinaryRuns(stringifyToolValue(p.input)).slice(0, 500);
      const output = stripBinaryRuns(stringifyToolValue(p.output)).slice(0, 4000);
      lines.push(`[tool ${name}] input: ${input}${output ? `\n  output: ${output}` : ''}`);
    }
  }
  return lines.join('\n') || m.text;
}

/** Which of this account's conversations a hit is from. */
function labelForThread(threadId: string): string {
  if (isGroupThreadId(threadId)) return 'a group chat';
  const channel = threadId.split(':')[0];
  return channel === 'sendblue' ? 'iMessage' : channel === 'slack' ? 'Slack' : 'the Sunny app';
}
