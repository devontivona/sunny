#!/usr/bin/env node
// Turns voice memos into text with Parakeet, on this machine. A separate process because decoding
// blocks the thread and the model takes ~1.7 GB. Started on demand by src/app-channel/transcribe.ts.
//
// stdin:  one {"id","path"} per line    stdout: one {"id","text"} or {"id","error"} per line
//
// By hand: node scripts/transcriber.mjs <model dir> <audio file>
import { execFile } from 'node:child_process';
import os from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import sherpa from 'sherpa-onnx-node';

const RATE = 16_000;
/** The model slows down and then fails on minutes of audio at once, so it gets short pieces. */
const MIN_PIECE = 15 * RATE;
const MAX_PIECE = 30 * RATE;
const IDLE_MS = 30 * 60_000;

const [dir, file] = process.argv.slice(2);
os.setPriority(10); // never at the expense of Sunny itself
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: RATE, featureDim: 80 },
  modelConfig: {
    transducer: {
      encoder: join(dir, 'encoder.int8.onnx'),
      decoder: join(dir, 'decoder.int8.onnx'),
      joiner: join(dir, 'joiner.int8.onnx'),
    },
    tokens: join(dir, 'tokens.txt'),
    modelType: 'nemo_transducer',
    numThreads: Math.max(1, Math.min(6, os.availableParallelism() - 2)),
    provider: 'cpu',
  },
});

async function samples(path) {
  const { stdout } = await promisify(execFile)(
    'ffmpeg',
    ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'],
    { encoding: 'buffer', maxBuffer: 2 ** 30, timeout: 120_000 },
  );
  return new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length));
}

/** Where to end the piece that starts at `from`: the quietest moment, so no word is cut in two. */
function pieceEnd(audio, from) {
  if (audio.length - from <= MAX_PIECE) return audio.length;
  const step = RATE / 50;
  const width = 10; // steps: 0.2s
  const energy = [];
  for (let at = from + MIN_PIECE; at + step <= from + MAX_PIECE; at += step) {
    let sum = 0;
    for (let i = at; i < at + step; i++) sum += audio[i] ** 2;
    energy.push(sum);
  }
  let best = 0;
  let least = Infinity;
  for (let i = 0; i + width <= energy.length; i++) {
    const sum = energy.slice(i, i + width).reduce((a, b) => a + b);
    if (sum < least) [least, best] = [sum, i];
  }
  return from + MIN_PIECE + (best + width / 2) * step;
}

async function transcribe(path) {
  const audio = await samples(path);
  const said = [];
  for (let from = 0; from < audio.length; ) {
    const end = pieceEnd(audio, from);
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: RATE, samples: audio.slice(from, end) });
    recognizer.decode(stream);
    said.push(recognizer.getResult(stream).text.trim());
    from = end;
  }
  return said.filter(Boolean).join(' ');
}

if (file) console.log(await transcribe(file));
else {
  const idle = setTimeout(() => process.exit(0), IDLE_MS);
  // One at a time. Ends when Sunny does, because that closes stdin.
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, path } = JSON.parse(line);
    const answer = await transcribe(path).then(
      (text) => ({ id, text }),
      (err) => ({ id, error: String(err).slice(0, 500) }),
    );
    process.stdout.write(JSON.stringify(answer) + '\n');
    idle.refresh();
  }
  process.exit(0);
}
