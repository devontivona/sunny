import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fetchPublic } from '../net/publicFetch.js';
import {
  contentTypeForName,
  extForMediaType,
  isHttpUrl,
  kindForMediaType,
  mediaRoot,
  sniffMediaType,
  videoSheetPath,
  waitForStableFile,
  type AttachmentRef,
} from '../gateway/media.js';

const run = promisify(execFile);

/**
 * Photos, videos and voice memos for the Sunny app. Every file (either direction) lives under `media/app/` as
 * `<32-hex>.<ext>`, with a JPEG `<id>.poster.jpg` beside it unless it is audio. The file name IS the media id, so the
 * authenticated media route needs no lookup table, and a strict pattern rules out traversal.
 */
export interface AppMedia {
  id: string;
  kind: 'image' | 'video' | 'audio';
  mediaType: string;
  name: string;
  width: number;
  height: number;
  /** Seconds (video and audio). */
  duration?: number;
  /** Audio: how loud it is over time, 0 to 1, for drawing it. */
  levels?: number[];
  /** Audio: what is said in it ('' = no words). Missing until it has been worked out. */
  transcript?: string;
  /** Audio: working that out failed. Sending the message again retries. */
  untranscribed?: true;
}

/** Cloudflare rejects bodies over 100 MB; stop just short with a readable error. */
export const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;

const ID = /^[a-f0-9]{32}\.[a-z0-9]{1,8}$/;
const SUPPORTED =
  /^(image\/(jpeg|png|gif|webp|heic|heif)|video\/(mp4|quicktime|x-m4v)|audio\/(mp4|x-m4a))$/;

export class UnsupportedMediaError extends Error {}

export function appMediaDir(runtimeDir: string): string {
  const dir = join(mediaRoot(runtimeDir), 'app');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A stored file's path, or null for an unknown or malformed id. */
export function appMediaPath(runtimeDir: string, id: string): string | null {
  if (!ID.test(id)) return null;
  const path = join(appMediaDir(runtimeDir), id);
  return existsSync(path) ? path : null;
}

export function posterPath(path: string): string {
  return path.replace(/\.[a-z0-9]+$/, '.poster.jpg');
}

/** Parse a single `Range: bytes=` header. Null = serve it all; 'invalid' = answer 416. */
export function parseRange(
  header: string | null | undefined,
  size: number,
): { start: number; end: number } | null | 'invalid' {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end || start >= size ? 'invalid' : { start, end };
}

/** A new empty slot for an upload of this type. */
export function newMediaPath(runtimeDir: string, mediaType: string): string {
  const type = mediaType.toLowerCase().split(';')[0]!.trim();
  if (!SUPPORTED.test(type)) throw new UnsupportedMediaError(`unsupported media type: ${type}`);
  return join(
    appMediaDir(runtimeDir),
    `${randomBytes(16).toString('hex')}.${extForMediaType(type)}`,
  );
}

/** Measure a stored file and write its poster. Deletes the file and throws if it isn't real media. */
export async function finishMedia(stored: string, name: string): Promise<AppMedia> {
  const path = trustContents(stored);
  const mediaType = contentTypeForName(path);
  const kind = kindForMediaType(mediaType) as AppMedia['kind'];
  const id = path.split('/').pop()!;
  const poster = posterPath(path);
  try {
    if (kind === 'audio') {
      const { duration } = await probe(path, 'a');
      return { id, kind, mediaType, name, width: 0, height: 0, duration };
    }
    let duration: number | undefined;
    if (kind === 'video') {
      duration = (await probe(path)).duration;
      await run(
        'ffmpeg',
        ['-v', 'error', '-y', ...SAFE_INPUT, '-i', path, '-frames:v', '1', '-vf', SCALE, poster],
        { timeout: 60_000 },
      );
      await writeSheet(path, duration);
    } else {
      // Explicit input format: never let ImageMagick pick a decoder from the file's contents.
      const input = `${extForMediaType(mediaType)}:${path}[0]`;
      await run(
        'convert',
        [
          input,
          '-auto-orient',
          '-background',
          'white',
          '-flatten',
          '-resize',
          '1280x1280>',
          poster,
        ],
        { timeout: 60_000 },
      );
    }
    const { stdout } = await run('identify', ['-format', '%w %h', `jpg:${poster}`]);
    const [width, height] = stdout.trim().split(' ').map(Number);
    if (!width || !height) throw new Error('no dimensions');
    return {
      id,
      kind,
      mediaType,
      name,
      width,
      height,
      ...(duration ? { duration } : {}),
    };
  } catch (err) {
    removeMedia(path);
    throw new UnsupportedMediaError(`not a readable ${kind}: ${String(err).slice(0, 300)}`);
  }
}

/** Delete a stored file and what was made from it. */
export function removeMedia(path: string): void {
  for (const p of [path, posterPath(path), videoSheetPath(path)]) rmSync(p, { force: true });
}

/** Phones sometimes mislabel photos (HEIC sent as JPEG): rename an image to what its bytes are. */
function trustContents(path: string): string {
  if (!contentTypeForName(path).startsWith('image/')) return path;
  const head = Buffer.alloc(16);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, head, 0, 16, 0);
  } finally {
    closeSync(fd);
  }
  const actual = sniffMediaType(head, '');
  if (!actual.startsWith('image/') || actual === contentTypeForName(path)) return path;
  const renamed = path.replace(/\.[a-z0-9]+$/, `.${extForMediaType(actual)}`);
  renameSync(path, renamed);
  return renamed;
}

/** Real containers only: a playlist would make ffmpeg open whatever file or address it names. */
const SAFE_INPUT = [
  '-format_whitelist',
  'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,flv,ogg,asf',
  '-protocol_whitelist',
  'file',
];

const SCALE = "scale='min(1280,iw)':-2";

async function probe(
  path: string,
  stream: 'v' | 'a' = 'v',
): Promise<{ duration: number; codec: string; format: string }> {
  const { stdout } = await run(
    'ffprobe',
    [
      '-v',
      'error',
      ...SAFE_INPUT,
      '-select_streams',
      `${stream}:0`,
      '-show_entries',
      'stream=codec_name:format=duration,format_name',
      '-of',
      'json',
      path,
    ],
    { timeout: 30_000 },
  );
  const out = JSON.parse(stdout) as {
    streams?: { codec_name?: string }[];
    format?: { duration?: string; format_name?: string };
  };
  const codec = out.streams?.[0]?.codec_name;
  if (!codec) throw new Error(`no ${stream} stream`);
  return {
    codec,
    duration: Number(out.format?.duration) || 0,
    format: out.format?.format_name ?? '',
  };
}

/** Nine evenly spaced frames in one image: how the model sees a video (see turn.ts). */
async function writeSheet(path: string, duration: number): Promise<void> {
  const fps = duration > 0 ? 9 / duration : 1;
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-y',
      ...SAFE_INPUT,
      '-i',
      path,
      '-frames:v',
      '1',
      '-vf',
      `fps=${fps},scale=480:480:force_original_aspect_ratio=decrease,tile=3x3`,
      videoSheetPath(path),
    ],
    { timeout: 120_000 },
  );
}

/** Store a file Sunny is sending (local path or URL), converted if an iPhone couldn't play it. */
export async function importOutbound(runtimeDir: string, pathOrUrl: string): Promise<AppMedia> {
  let bytes: Buffer;
  const name = pathOrUrl.split(/[?#]/)[0]!.split('/').pop() || 'media';
  if (isHttpUrl(pathOrUrl)) {
    const res = await fetchPublic(pathOrUrl, { maxBytes: MAX_UPLOAD_BYTES, timeoutMs: 60_000 });
    if (res.status < 200 || res.status > 299)
      throw new Error(`could not download ${pathOrUrl} (HTTP ${res.status})`);
    bytes = res.body;
  } else {
    bytes = await waitForStableFile(pathOrUrl);
  }
  if (bytes.length > MAX_UPLOAD_BYTES) throw new Error('file too big to send (95 MB limit)');

  // What it is comes from the bytes. A file name or a server can claim anything.
  const image = sniffMediaType(bytes, '');
  if (image.startsWith('image/')) {
    const path = newMediaPath(runtimeDir, image);
    writeFileSync(path, bytes);
    return finishMedia(path, name);
  }
  const path = newMediaPath(runtimeDir, 'video/mp4');
  const source = `${path}.src`;
  try {
    writeFileSync(source, bytes);
    const { codec, format } = await probe(source).catch(() => {
      throw new UnsupportedMediaError('not an image or video');
    });
    const playable = format.includes('mp4') && ['h264', 'hevc'].includes(codec);
    if (playable) renameSync(source, path);
    else
      await run(
        'ffmpeg',
        [
          '-v',
          'error',
          '-y',
          ...SAFE_INPUT,
          '-i',
          source,
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:a',
          'aac',
          '-movflags',
          '+faststart',
          path,
        ],
        { timeout: 300_000 },
      );
  } finally {
    rmSync(source, { force: true });
  }
  return finishMedia(path, name);
}

/** The transcript's reference to an uploaded file: same shape as every inbound attachment. */
export function attachmentRef(runtimeDir: string, m: AppMedia): AttachmentRef {
  const path = join(appMediaDir(runtimeDir), m.id);
  return {
    path,
    mediaType: m.mediaType,
    kind: m.kind,
    name: m.name,
    size: statSync(path).size,
    direction: 'inbound',
  };
}

/**
 * A copy of a photo fit for a web page anyone may open: upright, at most 2000 pixels, in a format every
 * browser shows, and without where, when or on what it was taken. Null if that can't be done; the
 * original is never handed over instead.
 */
export async function photoForWeb(path: string): Promise<{ bytes: Buffer; ext: string } | null> {
  const type = sniffMediaType(readFileSync(path), '');
  const ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[type] ?? 'jpg';
  if (!type.startsWith('image/')) return null;
  const dir = mkdtempSync(join(tmpdir(), 'sunny-web-'));
  try {
    const out = join(dir, `out.${ext}`);
    // The colour profile stays, or photos from phones look washed out.
    const size = ext === 'gif' ? [] : ['-auto-orient', '-resize', '2000x2000>', '-quality', '85'];
    const clean = [
      ...['+profile', '!icc,*', '+set', 'comment'],
      // PNG keeps notes of its own: only what the picture needs goes in.
      ...['-define', 'png:exclude-chunks=all'],
      ...['-define', 'png:include-chunks=iCCP,sRGB,gAMA,cHRM,tRNS'],
    ];
    await run('convert', [path, ...size, ...clean, out], { timeout: 60_000 });
    return { bytes: readFileSync(out), ext };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
