import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { logger } from '../logger.js';

const log = logger('transcribe');
/** A memo takes about 1/25 of its length; this is for a stuck process, not a long memo. */
const TIMEOUT_MS = 15 * 60_000;

let worker: ChildProcess | null = null;
let count = 0;
const waiting = new Map<string, { resolve: (text: string) => void; reject: (e: Error) => void }>();

/** scripts/transcriber.mjs, which stays loaded between memos and exits when unused for a while. */
function running(runtimeDir: string): ChildProcess {
  if (worker) return worker;
  const child = spawn(
    process.execPath,
    [
      join(process.cwd(), 'scripts/transcriber.mjs'),
      join(runtimeDir, 'models/parakeet-tdt-0.6b-v3-int8'),
    ],
    // It reads files from phones, so it gets none of Sunny's secrets.
    { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } },
  );
  worker = child;
  let errors = '';
  child.stderr.on('data', (d: Buffer) => (errors = (errors + d.toString()).slice(-1000)));
  child.stdin.on('error', () => {}); // 'close' below says what happened
  createInterface({ input: child.stdout }).on('line', (line) => {
    const answer = JSON.parse(line) as { id: string; text?: string; error?: string };
    const asked = waiting.get(answer.id);
    if (answer.text === undefined) asked?.reject(new Error(answer.error));
    else asked?.resolve(answer.text);
  });
  const gone = (why: string) => {
    if (worker !== child) return;
    worker = null;
    if (waiting.size > 0) log.error('transcriber stopped', { why, errors });
    for (const w of waiting.values()) w.reject(new Error(`transcriber stopped: ${why}`));
  };
  child.on('error', (err) => gone(String(err)));
  child.on('close', (code, signal) => gone(String(signal ?? code)));
  return child;
}

/** What is said in an audio file ('' = nothing). Rejects if it can't be worked out. */
export async function transcribe(runtimeDir: string, path: string): Promise<string> {
  const child = running(runtimeDir);
  const id = String(++count);
  const started = Date.now();
  const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
  try {
    const text = await new Promise<string>((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      child.stdin!.write(JSON.stringify({ id, path }) + '\n');
    });
    log.info('transcribed', { ms: Date.now() - started, chars: text.length });
    return text;
  } finally {
    clearTimeout(timer);
    waiting.delete(id);
  }
}
