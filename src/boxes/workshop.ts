import {
  DEFAULT_TIMEOUT_MS,
  MAX_BUFFER_BYTES,
  applyEdit,
  decodeText,
  directoryText,
  formatResult,
  numberedWindow,
  overflowText,
  refuseEdit,
  timeoutText,
  wroteText,
  type FileReadOpts,
} from '../agent/tools/toolText.js';
import { BoxesError } from './api.js';
import { sniffMediaType } from '../gateway/media.js';
import type { Vm } from './vm.js';

/** The shell and file tools, as they work inside a member's workshop. They answer with the same text
 *  as the host's (`agent/tools/bash.ts`), and every path is resolved inside. */

export const HOME = '/root';

const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_TEXT_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export function insidePath(path: string): string {
  if (path === '~') return HOME;
  if (path.startsWith('~/')) return `${HOME}/${path.slice(2)}`;
  return path.startsWith('/') ? path : `${HOME}/${path}`;
}

export async function exec(
  vm: Vm,
  input: { command: string; cwd?: string; timeoutMs?: number },
  signal?: AbortSignal,
): Promise<string> {
  const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const cwd = insidePath(input.cwd ?? HOME);
  if (input.cwd && (await vm.stat(cwd))?.kind !== 'directory') {
    return formatResult('', `cwd "${input.cwd}" is not a directory`, 1);
  }
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  let bytes = 0;
  const tooMuch = new AbortController();
  const result = await vm.run(['/bin/bash', '-c', input.command], {
    cwd,
    env: { HOME, LANG: 'C.UTF-8' },
    timeoutMs,
    signal: signal ? AbortSignal.any([signal, tooMuch.signal]) : tooMuch.signal,
    onOutput: (chunk, from) => {
      bytes += chunk.length;
      if (bytes > MAX_BUFFER_BYTES) tooMuch.abort();
      else output[from].push(chunk);
    },
  });
  if (tooMuch.signal.aborted) return overflowText();
  const stdout = Buffer.concat(output.stdout).toString('utf8');
  const stderr = Buffer.concat(output.stderr).toString('utf8');
  if (result.timedOut) return timeoutText(timeoutMs, stdout, stderr);
  return formatResult(stdout, stderr, result.code ?? 1);
}

async function loadText(vm: Vm, path: string): Promise<{ text: string } | { error: string }> {
  const full = insidePath(path);
  const found = await vm.stat(full);
  if (!found) return { error: `ERROR: "${path}" does not exist` };
  if (found.kind === 'directory') return { error: directoryText(path) };
  if (found.kind !== 'file') return { error: `ERROR: "${path}" is not a regular file` };
  if (found.size > MAX_TEXT_BYTES) {
    return { error: `ERROR: "${path}" is too big to open (${found.size} bytes); use bash on it` };
  }
  return decodeText(path, await vm.readFile(full, MAX_TEXT_BYTES));
}

export async function readFile(vm: Vm, path: string, opts: FileReadOpts): Promise<string> {
  const loaded = await loadText(vm, path);
  return 'error' in loaded ? loaded.error : numberedWindow(path, loaded.text, opts);
}

/** Save it, making any missing folders. Answers with why not, or whether it replaced a file. */
async function save(
  vm: Vm,
  path: string,
  data: string | Buffer,
): Promise<{ error: string } | { replaced: boolean }> {
  const full = insidePath(path);
  const found = await vm.stat(full);
  if (found?.kind === 'directory') return { error: directoryText(path) };
  if (found?.kind === 'other') return { error: `ERROR: "${path}" is not a regular file` };
  if (!found) {
    const made = await vm.run(['/bin/sh', '-c', 'mkdir -p -- "$(dirname -- "$1")"', 'sh', full], {
      timeoutMs: 10_000,
    });
    if (made.code !== 0) return { error: `ERROR: could not create the folder for "${path}"` };
  }
  await vm.writeFile(full, data);
  return { replaced: found !== null };
}

export async function writeFile(vm: Vm, path: string, content: string): Promise<string> {
  const saved = await save(vm, path, content);
  return 'error' in saved ? saved.error : wroteText(path, content, saved.replaced);
}

export async function putFile(vm: Vm, path: string, data: Buffer): Promise<{ path: string }> {
  const saved = await save(vm, path, data);
  if ('error' in saved) throw new BoxesError('refused', saved.error.replace(/^ERROR: /, ''));
  return { path: insidePath(path) };
}

export async function editFile(
  vm: Vm,
  path: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): Promise<string> {
  const pointless = refuseEdit(oldString, newString);
  if (pointless) return pointless;
  const loaded = await loadText(vm, path);
  if ('error' in loaded) return loaded.error;
  const edit = applyEdit(path, loaded.text, oldString, newString, replaceAll);
  if ('error' in edit) return edit.error;
  await vm.writeFile(insidePath(path), edit.edited);
  return edit.done;
}

export async function readImage(
  vm: Vm,
  path: string,
): Promise<{ path: string; mediaType: string; base64: string }> {
  const full = insidePath(path);
  const found = await vm.stat(full);
  if (found?.kind !== 'file') throw new BoxesError('refused', `There is no file at "${path}".`);
  if (found.size > MAX_IMAGE_BYTES) {
    throw new BoxesError('refused', `"${path}" is over the 20 MB limit for an image.`);
  }
  const bytes = await vm.readFile(full, MAX_IMAGE_BYTES);
  const mediaType = sniffMediaType(bytes); // from the bytes, never the file's name
  if (!mediaType.startsWith('image/')) {
    throw new BoxesError(
      'refused',
      `"${path}" is not an image I can open (PNG, JPEG, GIF, WebP or HEIC).`,
    );
  }
  return { path: full, mediaType, base64: bytes.toString('base64') };
}
