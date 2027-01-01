/**
 * Web page → readable text, for the model. Small on purpose: pages it cannot make sense of fall
 * back to a service that renders them (`tools/web.ts`).
 *
 * The input is hostile and this runs on the process that serves everyone, so it is ONE forward
 * pass. Nothing here may rescan what it has already passed: no regex that can backtrack across
 * the page, and an unclosed tag ends the page instead of retrying from the next character.
 */

export interface PageText {
  title: string;
  /** The page's own summary, often present even when the page is drawn by JavaScript. */
  description: string;
  text: string;
}

/** Contents are not markup; skip straight to the closing tag. */
const RAW = new Set(['script', 'style', 'title', 'textarea', 'iframe', 'noscript', 'template']);
/** Site chrome and controls. `header` joins them outside the main content. */
const CHROME = new Set(['nav', 'footer', 'aside', 'svg', 'select', 'button', 'dialog']);
const MAIN = new Set(['main', 'article']);
const BLOCK = new Set(
  (
    'address article blockquote dd details div dl dt fieldset figcaption figure footer form ' +
    'header hr main ol p pre section summary table tr ul'
  ).split(' '),
);
/** Below this the main content was probably not where we looked. */
const THIN = 200;
/** Attributes are only read from tags of a sane length. */
const MAX_TAG = 4096;

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  deg: '°',
  times: '×',
  euro: '€',
  pound: '£',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (!name.startsWith('#')) return ENTITIES[name] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : '';
  });
}

const collapse = (s: string) => decodeEntities(s).replace(/\s+/g, ' ');

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (tag.length > MAX_TAG) return out;
  // The lookbehind keeps one long word from being tried again from each of its letters.
  for (const m of tag.matchAll(
    /(?<![a-z:-])([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi,
  )) {
    out[m[1]!.toLowerCase()] ??= decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

/** Index of the `>` that ends the tag starting at `from`, ignoring any inside quotes. */
function tagEnd(html: string, from: number): number {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const c = html[i]!;
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '>') return i;
    else if ((c === '"' || c === "'") && html[i - 1] === '=') quote = c;
  }
  return -1;
}

function linkTarget(href: string | undefined, base: string): string | null {
  if (!href || href.startsWith('#')) return null;
  try {
    const url = new URL(href, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** `html` was served from `url`, which relative links are resolved against. */
export function htmlToText(html: string, url: string): PageText {
  // Same length as `html`, so positions carry over (`toLowerCase` can change the length).
  const lower = html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  const everything: string[] = [];
  const content: string[] = []; // without site chrome
  const main: string[] = []; // inside <main> or <article>
  let title = '';
  let description = '';
  let mainDepth = 0;
  let pre = 0;
  /** The chrome element being skipped, and how many of the same name are open inside it. */
  let skip: { name: string; depth: number } | null = null;
  let link: { target: string; hasText: boolean } | null = null;

  const write = (s: string) => {
    everything.push(s);
    if (skip) return;
    content.push(s);
    if (mainDepth > 0) main.push(s);
  };
  const closeLink = () => {
    if (link?.hasText) write(`](${link.target})`);
    link = null;
  };
  const text = (s: string) => {
    if (!s) return;
    const readable = pre > 0 ? decodeEntities(s) : collapse(s);
    if (link && !link.hasText && readable.trim()) {
      link.hasText = true;
      write('[');
    }
    write(readable);
  };

  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf('<', pos);
    if (open === -1) {
      text(html.slice(pos));
      break;
    }
    text(html.slice(pos, open));
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    const closing = html[open + 1] === '/';
    const nameStart = open + (closing ? 2 : 1);
    const name = /^[a-z][a-z0-9-]{0,40}/.exec(lower.slice(nameStart, nameStart + 41))?.[0];
    if (!name && !closing && !/[!?]/.test(html[nameStart] ?? '')) {
      text('<'); // a bare "<" in prose
      pos = open + 1;
      continue;
    }
    const end = tagEnd(html, nameStart);
    if (end === -1) break;
    pos = end + 1;
    if (!name) continue;

    if (!closing && RAW.has(name)) {
      const close = lower.indexOf(`</${name}`, pos);
      if (name === 'title' && !title) {
        title = collapse(html.slice(pos, close === -1 ? pos : close)).trim();
      }
      if (close === -1) break;
      pos = close;
      continue;
    }
    if (!closing && name === 'meta' && !description) {
      const a = attributes(html.slice(nameStart, end));
      if (a.name === 'description' || a.property === 'og:description') {
        description = collapse(a.content ?? '').trim();
      }
      continue;
    }

    if (skip) {
      if (name === skip.name) skip.depth += closing ? -1 : 1;
      if (skip.depth === 0) skip = null;
    } else if (!closing && (CHROME.has(name) || (name === 'header' && mainDepth === 0))) {
      closeLink();
      skip = { name, depth: 1 };
    }
    if (MAIN.has(name) && !skip) mainDepth = Math.max(0, mainDepth + (closing ? -1 : 1));

    if (name === 'a') {
      closeLink();
      const target = closing ? null : linkTarget(attributes(html.slice(nameStart, end)).href, url);
      if (target) link = { target, hasText: false };
    } else if (name === 'br') write('\n');
    else if (name === 'li') write(closing ? '' : '\n- ');
    else if (name === 'td' || name === 'th') write(closing ? ' | ' : '');
    else if (/^h[1-6]$/.test(name)) write(closing ? '\n\n' : `\n\n${'#'.repeat(Number(name[1]))} `);
    else if (BLOCK.has(name)) write(name === 'tr' ? '\n' : '\n\n');
    if (name === 'pre') pre = Math.max(0, pre + (closing ? -1 : 1));
  }

  const candidates = [main, content, everything].map(tidy);
  const best = candidates.find((t) => t.length >= THIN) ?? candidates[2]!;
  return { title, description, text: best };
}

function tidy(parts: string[]): string {
  return parts
    .join('')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
