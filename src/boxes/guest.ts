/** Scripts that run inside sandboxes. Nothing here runs on this machine. */

export const MARK = 'SUNNY_RUN';

/** Finds processes by a mark in their environment, which unlike a process group they still carry
 *  after `setsid` or `nohup`. */
export const killMarkedScript = (mark: string): string =>
  `for sig in TERM KILL KILL KILL; do
  found=
  for p in /proc/[0-9]*; do
    if grep -qzx '${MARK}=${mark}' $p/environ 2>/dev/null; then kill -$sig \${p#/proc/} && found=1; fi
  done
  [ -z "$found" ] && break
  sleep 0.3
done`;

export const runMark = (mark: string): Record<string, string> => ({ [MARK]: mark });

export const GUEST_PORTS = [8080, 8081] as const;
export const STATIC_SERVER = '/opt/sunny/static.mjs';
export const RUNNER = '/opt/sunny/run.sh';

/** Serves a folder. Dotfiles (`.env`, `.git`) and links that lead out of the folder are not found. */
export const STATIC_SERVER_SOURCE = String.raw`import { createReadStream, promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, sep } from 'node:path';

const root = await fs.realpath(process.cwd());
const TYPES = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json',
  txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', xml: 'application/xml',
  csv: 'text/csv; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', wasm: 'application/wasm',
  pdf: 'application/pdf', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', zip: 'application/zip',
};

async function find(path) {
  if (path.includes('\0')) return null;
  if (path.split('/').some((p) => p.startsWith('.') && p !== '.well-known')) return null;
  for (const option of [path, path + '.html', join(path, 'index.html')]) {
    const file = await fs.realpath(join(root, option)).catch(() => null);
    if (!file || !(file === root || file.startsWith(root + sep))) continue;
    const stat = await fs.stat(file).catch(() => null);
    if (stat?.isFile()) return { file, stat };
    if (stat?.isDirectory() && option === path && !path.endsWith('/')) {
      if (await fs.stat(join(file, 'index.html')).catch(() => null)) return { folder: true };
    }
  }
  return null;
}

createServer(async (req, res) => {
  const end = (status, headers, body) => res.writeHead(status, headers).end(body);
  if (req.method !== 'GET' && req.method !== 'HEAD') return end(405, { allow: 'GET, HEAD' });
  const [raw, query] = req.url.split('?');
  let path;
  try { path = join('/', decodeURIComponent(raw)); } catch { return end(400, {}); }
  const found = await find(path);
  if (found?.folder) return end(301, { location: encodeURI(path) + '/' + (query ? '?' + query : '') });
  let target = found, status = 200;
  if (!target) { target = await find('/404.html'); status = 404; }
  if (!target?.file) return end(404, { 'content-type': 'text/plain' }, 'Not found');
  const { file, stat } = target;
  const etag = '"' + stat.size.toString(36) + '-' + Math.trunc(stat.mtimeMs).toString(36) + '"';
  const headers = {
    'content-type': TYPES[extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': 'no-cache', etag, 'accept-ranges': 'bytes',
  };
  if (status === 200 && req.headers['if-none-match'] === etag) return end(304, headers);
  let from = 0, to = stat.size - 1;
  const range = status === 200 && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    if (range[1]) { from = +range[1]; if (range[2]) to = Math.min(to, +range[2]); }
    else from = Math.max(0, stat.size - +range[2]);
    if (from > to) return end(416, { 'content-range': 'bytes */' + stat.size });
    headers['content-range'] = 'bytes ' + from + '-' + to + '/' + stat.size;
    status = 206;
  }
  headers['content-length'] = to - from + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || stat.size === 0) return res.end();
  createReadStream(file, { start: from, end: to }).on('error', () => res.destroy()).pipe(res);
}).listen(process.env.PORT, '0.0.0.0');
`;

/** Keeps a server running and its log small. */
export const RUNNER_SOURCE = `#!/bin/bash
cd "$1" || exit 1
log=$2
: > "$log"
( while sleep 30; do [ "$(stat -c %s "$log")" -gt 2000000 ] && : > "$log"; done ) &
quick=0
while true; do
  began=$SECONDS
  bash -c "$SUNNY_START" >> "$log" 2>&1 < /dev/null
  echo "[stopped with exit code $?]" >> "$log"
  [ $((SECONDS - began)) -gt 60 ] && quick=0
  quick=$((quick + 1))
  if [ $quick -gt 5 ]; then sleep 30; else sleep 1; fi
done
`;

export const releaseDir = (release: number): string => `/srv/releases/${release}`;
export const logFile = (release: number): string => `/var/log/app-${release}.log`;
export const appMark = (release: number): string => `release-${release}`;

/** What an app's server finds in its environment. */
export const appEnv = (release: number, start: string | null): Record<string, string> => ({
  ...runMark(appMark(release)),
  SUNNY_START: start ?? `exec node ${STATIC_SERVER}`,
  PORT: String(GUEST_PORTS[release % 2]),
  HOST: '0.0.0.0',
  HOSTNAME: '0.0.0.0',
  DATA_DIR: '/data',
  NODE_ENV: 'production',
  HOME: '/root',
});
