import { logger } from '../logger.js';

/**
 * What keeps Sunny's own pages apart from the apps her members publish at `<name>.snny.ai`. A browser
 * counts those as the SAME SITE as the dashboard, so `SameSite` cookies are sent with their requests.
 * Every request passes through `guard` first (plugins/guard.ts), static files included:
 *
 *  - A Host that belongs to an app is refused. The tunnel sends those elsewhere.
 *  - Anything but a read must come from one of Sunny's own pages, unless its path is in `EXEMPT`. A
 *    new route is therefore covered until someone names it here.
 *  - Sunny's own job queue is answered only on this machine, never through the tunnel.
 *  - No page can be framed, and nothing is readable from another origin.
 *
 * A GET that has an effect checks `isSameOrigin` itself: see README "Sharing the domain with apps".
 */

const log = logger('guard');

const appsDomain = () => (process.env.SNNY_DOMAIN?.trim() || 'snny.ai').toLowerCase();

const QUEUE = '/.well-known/workflow/';

/** Called by something other than our own pages, and safe because none of them goes by a cookie. */
export const EXEMPT: readonly { path: string; why: string }[] = [
  { path: '/webhooks/sendblue', why: 'Sendblue calls it; the signing secret is checked' },
  { path: '/webhooks/slack', why: 'Slack calls it; the request signature is checked' },
  { path: '/mobile/api/', why: 'the app sends no Origin; a bearer token, or a texted code' },
  { path: '/test/inbound', why: 'scripts call it; needs the x-test-secret header' },
  { path: QUEUE, why: 'our own job queue; refused unless it is called on this machine' },
];

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

const isExempt = (path: string) =>
  EXEMPT.some((e) => (e.path.endsWith('/') ? path.startsWith(e.path) : path === e.path));

/** The address the browser used. The server takes the scheme from our tunnel's X-Forwarded-Proto. */
function ownUrl(req: Request): URL | null {
  const url = new URL(req.url);
  const host = req.headers.get('host');
  return host ? URL.parse(`${url.protocol}//${host}`) : url;
}

/** Whether a page of exactly this origin sent the request. Browsers don't let a page fake either header. */
export function isSameOrigin(req: Request): boolean {
  if (req.headers.get('sec-fetch-site') === 'same-origin') return true;
  const origin = req.headers.get('origin');
  return origin !== null && origin === ownUrl(req)?.origin;
}

/** Plain http on this machine, where a browser won't keep a `__Host-` cookie. */
export function isLocalHttp(req: Request): boolean {
  const url = ownUrl(req);
  return (
    url?.protocol === 'http:' &&
    /^(localhost|.+\.localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname)
  );
}

function isAppHost(host: string): boolean {
  const name = host.toLowerCase().replace(/:\d*$/, '').replace(/\.+$/, '');
  const domain = appsDomain();
  return name.endsWith(`.${domain}`) && name !== `www.${domain}`;
}

export async function guard(
  req: Request,
  next: (req: Request) => Response | Promise<Response>,
): Promise<Response> {
  // Both, because a request line can name a different host than the header does.
  const url = new URL(req.url);
  if ([req.headers.get('host') ?? '', url.host].some(isAppHost))
    return locked(new Response('not served here', { status: 421 }));
  // `cf-ray` is on everything Cloudflare sends; the Host check holds for any other proxy.
  if (url.pathname.startsWith(QUEUE) && (!isLocalHttp(req) || req.headers.has('cf-ray')))
    return locked(new Response('not found', { status: 404 }));
  if (!READS.has(req.method) && !isExempt(url.pathname) && !isSameOrigin(req)) {
    log.warn('refused a request from another site', {
      method: req.method,
      path: url.pathname,
      origin: req.headers.get('origin'),
    });
    return locked(Response.json({ error: 'cross-origin request refused' }, { status: 403 }));
  }
  return locked(await next(req));
}

function locked(res: Response): Response {
  try {
    lock(res.headers);
    return res;
  } catch {
    // A response passed on from `fetch` has read-only headers.
    const copy = new Response(res.body, res);
    lock(copy.headers);
    return copy;
  }
}

function lock(headers: Headers): void {
  headers.append('content-security-policy', "frame-ancestors 'none'");
  for (const name of [...headers.keys()])
    if (name.startsWith('access-control-')) headers.delete(name);
}
