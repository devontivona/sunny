/**
 * What the shell and file tools say back, apart from where they ran: the host (`bash.ts`) and a
 * member's sandbox (`src/boxes/workshop.ts`) share these, so both read the same to the model.
 */

export const MAX_OUTPUT_CHARS = 30_000;
export const MAX_BUFFER_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_FILE_BYTES = 100_000;
const DEFAULT_READ_LIMIT = 2_000;
const MAX_LINE_CHARS = 2_000;

function clip(s: string, max = MAX_OUTPUT_CHARS): string {
  return s.length <= max ? s : `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]`;
}

export function formatResult(stdout: string, stderr: string, exit: number | string): string {
  const parts = [`exit: ${exit}`];
  if (stdout.trim()) parts.push(`stdout:\n${clip(stdout)}`);
  if (stderr.trim()) parts.push(`stderr:\n${clip(stderr)}`);
  if (!stdout.trim() && !stderr.trim()) parts.push('(no output)');
  return parts.join('\n');
}

export const overflowText = (): string =>
  `Command output exceeded ${MAX_BUFFER_BYTES} bytes and was aborted — narrow it (e.g. head/grep/tail).`;

export const timeoutText = (timeoutMs: number, stdout: string, stderr: string): string =>
  `Command timed out after ${timeoutMs}ms (killed).\n${formatResult(stdout, stderr, 'timeout')}`;

export const errorText = (err: unknown): string =>
  `ERROR: ${err instanceof Error ? err.message : String(err)}`;

export const directoryText = (path: string): string =>
  `ERROR: "${path}" is a directory, not a file`;

/** The binary guard matters beyond usability: NUL/invalid code points poison the durable turn's
 *  Postgres write. */
export function decodeText(path: string, buf: Buffer): { text: string } | { error: string } {
  if (buf.includes(0)) {
    return {
      error:
        `ERROR: "${path}" looks like a binary file (${buf.length} bytes), not text — not read. ` +
        `If it's an image, open it with view_image to actually see it. If it's a PDF/image the ` +
        `user sent, it's already available as an attachment; refer to that.`,
    };
  }
  return { text: buf.toString('utf8') };
}

export interface FileReadOpts {
  /** 1-based first line of the window (default 1). */
  offset?: number;
  /** Max lines returned (default 2000). */
  limit?: number;
  /** Backstop cap on returned bytes (default 100000). */
  maxBytes?: number;
}

/** A line-numbered window (cat -n style). A cut-short one names the offset to continue from. */
export function numberedWindow(path: string, text: string, opts: FileReadOpts = {}): string {
  const lines = text.split('\n');
  // A trailing newline yields a phantom empty last element — drop it so counts are honest.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();

  const offset = opts.offset ?? 1;
  const limit = opts.limit ?? DEFAULT_READ_LIMIT;
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  if (offset > lines.length) {
    return `ERROR: offset ${offset} is past the end of "${path}" (${lines.length} lines)`;
  }

  const out: string[] = [];
  let bytes = 0;
  let lastLine = offset - 1; // last line number actually emitted
  for (let i = offset - 1; i < Math.min(lines.length, offset - 1 + limit); i++) {
    const raw = lines[i] ?? '';
    const clipped =
      raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)}…[line truncated]` : raw;
    const numbered = `${String(i + 1).padStart(6)}\t${clipped}`;
    bytes += numbered.length + 1;
    if (bytes > maxBytes && out.length > 0) break; // keep at least one line
    out.push(numbered);
    lastLine = i + 1;
  }

  if (lastLine < lines.length) {
    out.push(
      `…[showing lines ${offset}–${lastLine} of ${lines.length}; continue with offset: ${lastLine + 1}]`,
    );
  }
  return out.join('\n');
}

export function wroteText(path: string, content: string, existed: boolean): string {
  const lineCount = content === '' ? 0 : content.split('\n').length;
  return `${existed ? 'Overwrote' : 'Wrote'} "${path}" (${Buffer.byteLength(content, 'utf8')} bytes, ${lineCount} lines).`;
}

/** Why an edit is refused before the file is even read, or null. */
export function refuseEdit(oldString: string, newString: string): string | null {
  if (oldString === '') return 'ERROR: old_string is empty — provide the exact text to replace.';
  if (oldString === newString) {
    return 'ERROR: old_string and new_string are identical — nothing to change.';
  }
  return null;
}

/** An exact-string edit: the new contents and what to say once they are saved, or the refusal. */
export function applyEdit(
  path: string,
  text: string,
  oldString: string,
  newString: string,
  replaceAll = false,
): { edited: string; done: string } | { error: string } {
  const count = text.split(oldString).length - 1;
  if (count === 0) {
    const preview = oldString.length > 120 ? `${oldString.slice(0, 120)}…` : oldString;
    return {
      error:
        `ERROR: old_string not found in "${path}". Nothing was changed. Re-read the file and ` +
        `copy the exact text — whitespace matters, and file_read line-number prefixes must be ` +
        `stripped. Looked for: ${JSON.stringify(preview)}`,
    };
  }
  if (count > 1 && !replaceAll) {
    return {
      error:
        `ERROR: old_string matches ${count} places in "${path}". Nothing was changed. Widen ` +
        `old_string with surrounding lines until it is unique, or pass replace_all to replace ` +
        `every occurrence.`,
    };
  }
  const line = text.slice(0, text.indexOf(oldString)).split('\n').length;
  return {
    edited: text.split(oldString).join(newString),
    done:
      count === 1
        ? `Edited "${path}": replaced 1 occurrence at line ${line}.`
        : `Edited "${path}": replaced ${count} occurrences (first at line ${line}).`,
  };
}
