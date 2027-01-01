import { describe, expect, it } from 'vitest';
import { htmlToText } from './html.js';

const URL_ = 'https://example.com/docs/page';
const filler = 'This sentence is here to make the article long enough to be kept. '.repeat(4);

describe('htmlToText', () => {
  it('keeps the article and drops scripts, styles and site chrome', () => {
    const page = htmlToText(
      `<!DOCTYPE html><HTML><head><title>A &amp; B</title>
       <meta name="description" content="About &quot;A&quot;">
       <style>p > a { color: red }</style></head><body>
       <header>Logo</header><nav><ul><li>Home</li></ul><nav>Deep</nav>Menu</nav>
       <main><header><h1>Heading</h1></header><p>First&nbsp;one.<br>Next</p>
       <script>if (a < b) document.write("<p>evil</p>")</script><!-- <p>comment</p> -->
       <ul><li>One</li><li>Two</li></ul><p>${filler}</p></main>
       <footer>Legal</footer></body></HTML>`,
      URL_,
    );
    expect(page.title).toBe('A & B');
    expect(page.description).toBe('About "A"');
    expect(page.text).toContain('# Heading');
    expect(page.text).toContain('First one.\nNext');
    expect(page.text).toContain('- One\n- Two');
    expect(page.text).not.toMatch(/Logo|Home|Deep|Menu|Legal|evil|comment|color/);
  });

  it('keeps links, resolved against the page, and only web ones', () => {
    const { text } = htmlToText(
      `<p><a class=x href="../a?b=1&amp;c=2">Up</a> <a href='#top'>Top</a>
       <a href="javascript:alert(1)">Bad</a> <a href="/img"><img src=x></a></p>`,
      URL_,
    );
    expect(text).toContain('[Up](https://example.com/a?b=1&c=2)');
    expect(text).toContain('Top');
    expect(text).not.toMatch(/javascript|\[Top|\/img/);
  });

  it('falls back to the whole page when the main content is thin', () => {
    const { text } = htmlToText(`<main></main><div>${filler}</div>`, URL_);
    expect(text).toContain('This sentence');
    // A <nav> that is never closed must not swallow the page.
    expect(htmlToText(`<nav><p>${filler}</p>`, URL_).text).toContain('This sentence');
  });

  it('keeps code formatting, bare "<" and unknown entities', () => {
    const { text } = htmlToText('<p>1 < 2 &unknown; &#x41;&#0;&#xD800;</p><pre>a\n  b</pre>', URL_);
    expect(text).toContain('1 < 2 &unknown; A');
    expect(text).toContain('a\n  b');
  });

  it.each([
    ['unclosed tags', '<a href="'],
    ['bare brackets', '<'],
    ['open tags', '<div>'],
    ['open comments', '<!--'],
    ['open scripts', '<script>'],
    ['titles', '<title>'],
    ['spaces', ' '],
    ['preformatted spaces', '<pre>' + ' '.repeat(50)],
    ['ampersands', '&'],
    ['letters in a tag', '<a aaaaaaaaaa'],
    ['long tags', `<a ${'a'.repeat(4000)}>`],
  ])('stays fast on 2 MB of %s', (_name, unit) => {
    const html = unit.repeat(Math.ceil(2_000_000 / unit.length));
    const started = performance.now();
    htmlToText(html, URL_);
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
