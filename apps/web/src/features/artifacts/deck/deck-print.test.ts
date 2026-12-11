import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { deckAssetPaths, deckPrintHtml, portableDeckHtml, safeFileName } from './deck-print';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const DECK = `<!doctype html><html data-kortix-deck="1"><head><title>T</title>
<style id="deck-theme">.slide{width:1920px;height:1080px;background:url(assets/bg.png)}</style></head><body>
<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">One</h1><img data-el="e2aaaaa" src="assets/a1-photo.jpg" loading="lazy"><aside class="notes">First notes
line two</aside></section>
<section class="slide" data-slide="s2aaaaa" data-skip><h1 data-el="e3aaaaa">Skipped</h1><aside class="notes">Hidden</aside></section>
<section class="slide" data-slide="s3aaaaa" style="background-image:url('assets/c3-bg.webp')"><video data-el="e4aaaaa" src="assets/v.mp4" poster="assets/v-poster.jpg"></video><a data-el="e5aaaaa" href="https://example.com/x">link</a></section>
</body></html>`;

const BASE = 'https://files.example.test/view/abc/index.html?sig=1';

describe('deckPrintHtml', () => {
  test('one page per shown slide at 1920 × 1080, skipped slides left out, notes hidden', () => {
    const out = new DOMParser().parseFromString(deckPrintHtml(DECK, BASE, { notes: false, notesTitle: (n) => `Slide ${n}` }), 'text/html');
    expect(out.querySelector('style#kx-print')?.textContent).toContain('@page{size:1920px 1080px;margin:0}');
    const pages = [...out.body.children].map((c) => c.getAttribute('data-slide') ?? c.className);
    expect(pages).toEqual(['s1aaaaa', 's3aaaaa']);
    expect(out.querySelectorAll('aside.notes')).toHaveLength(0);
    // Assets resolve against the artifact; pictures load at once.
    const img = out.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('https://files.example.test/view/abc/assets/a1-photo.jpg');
    expect(img.hasAttribute('loading')).toBe(false);
  });

  test('with notes: a notes page after each slide, its text kept with its lines', () => {
    const out = new DOMParser().parseFromString(deckPrintHtml(DECK, BASE, { notes: true, notesTitle: (n) => `Slide ${n}` }), 'text/html');
    const pages = [...out.body.children].map((c) => c.getAttribute('data-slide') ?? c.className);
    expect(pages).toEqual(['s1aaaaa', 'kx-print-notes', 's3aaaaa', 'kx-print-notes']);
    const notes = out.querySelectorAll('.kx-print-notes');
    expect(notes[0].querySelector('h2')?.textContent).toBe('Slide 1');
    expect(notes[0].querySelector('p')?.textContent).toBe('First notes\nline two');
    expect(notes[1].querySelector('h2')?.textContent).toBe('Slide 3');
  });
});

describe('deckAssetPaths', () => {
  test('relative files the deck uses: src, poster, inline and sheet url(); never remote links', () => {
    expect(deckAssetPaths(DECK).sort()).toEqual(
      ['assets/a1-photo.jpg', 'assets/bg.png', 'assets/c3-bg.webp', 'assets/v-poster.jpg', 'assets/v.mp4'].sort(),
    );
  });
  test('a deck with no files', () => {
    expect(deckAssetPaths('<html><body><section class="slide"><p>x</p></section></body></html>')).toEqual([]);
  });
  test('a path that leaves the folder is not taken', () => {
    expect(deckAssetPaths('<html><body><img src="../secret.png"><img src="/abs.png"><img src="//cdn.x/y.png"></body></html>')).toEqual([]);
  });
});

describe('safeFileName', () => {
  test('characters a file system refuses become dashes', () => {
    expect(safeFileName('Q3: board / review?')).toBe('Q3- board - review-');
    expect(safeFileName('   ')).toBe('deck');
  });
});

describe('the signed view token never leaves in a file', () => {
  const VIEW = 'https://api.example.test/v1/artifacts/s/TOKEN123/index.html';
  const LINKS = `<!doctype html><html><head><title>T</title></head><body>
<section class="slide" data-slide="s1aaaaa"><p data-el="e1aaaaa"><a href="https://example.com/r">out</a> <a href="assets/brief.pdf">file</a> <a href="#slide-s2aaaaa">next</a> <a href="https://api.example.test/v1/artifacts/s/OTHER/index.html">other</a> <a href="mailto:a@example.com">mail</a></p></section>
<section class="slide" data-slide="s2aaaaa"><img data-el="e2aaaaa" src="https://api.example.test/v1/artifacts/s/TOKEN123/assets/a.png"></section>
</body></html>`;

  test('print: links keep only safe targets, never the view host; in-deck links point at the slide', () => {
    const out = new DOMParser().parseFromString(deckPrintHtml(LINKS, VIEW, { notes: false, notesTitle: String }), 'text/html');
    const hrefs = [...out.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://example.com/r', null, '#slide-s2aaaaa', null, 'mailto:a@example.com']);
    expect(out.querySelector('section[data-slide="s2aaaaa"]')?.id).toBe('slide-s2aaaaa');
  });

  test('portableDeckHtml: absolute URLs under the view become relative paths again', () => {
    const html = portableDeckHtml(LINKS, VIEW);
    expect(html).not.toContain('TOKEN123');
    expect(html).toContain('src="assets/a.png"');
    expect(html).toContain('href="https://example.com/r"');
  });
});

describe('no signed URL of any view leaves in a file', () => {
  const VIEW = 'https://api.example.test/v1/artifacts/s/TOKEN123/index.html';
  const OTHER = 'https://cdn.example.test/v1/artifacts/s/OTHER9/assets';
  const DECK2 = `<!doctype html><html><head><title>T</title>
<link rel="stylesheet" href="https://api.example.test/v1/artifacts/s/OLD777/theme.css">
<style>.a{background:url("${OTHER}/bg.png") center/cover}.b{background:url(https://fonts.example.com/f.png)}</style></head><body>
<section class="slide" data-slide="s1aaaaa">
<img data-el="e1aaaaa" src="${OTHER}/p.png" srcset="${OTHER}/p2.png 2x, assets/p3.png 3x">
<video data-el="e2aaaaa" poster="https://api.example.test/v1/other/poster.jpg"></video>
<p data-el="e3aaaaa" style="background-image:url('${OTHER}/s.png')"><a href="${OTHER}/doc.pdf">o</a> <a href="https://example.com/ok">ok</a></p>
<svg data-el="e4aaaaa"><a xlink:href="${OTHER}/x"><text>x</text></a><image href="https://api.example.test/i.png"/></svg>
</section></body></html>`;

  test('portableDeckHtml drops every same-host or signed value: links, pictures, srcset, posters, sheets, CSS urls', () => {
    const html = portableDeckHtml(DECK2, VIEW);
    expect(html).not.toContain('/artifacts/s/');
    expect(html).not.toContain('api.example.test');
    expect(html).toContain('href="https://example.com/ok"');
    expect(html).toContain('assets/p3.png 3x');
    expect(html).toContain('url(https://fonts.example.com/f.png)');
  });

  test('print: an svg xlink:href link goes through the same check', () => {
    const out = deckPrintHtml(DECK2, VIEW, { notes: false, notesTitle: String });
    expect(out).not.toContain('OTHER9/x');
  });
});

describe('deckAssetPaths: paths', () => {
  test('a path that climbs out after decoding is refused; encoded names decode', () => {
    expect(deckAssetPaths('<html><body><img src="%2e%2e/x.png"><img src="a%2F..%2F..%2Fy.png"><img src="assets/%2E%2E/z.png"><img src="assets/my%20photo.png"></body></html>')).toEqual(['assets/my photo.png']);
  });

  test('srcset candidates are files of the deck too', () => {
    expect(deckAssetPaths('<html><body><img src="assets/a.png" srcset="assets/a@2x.png 2x, assets/a@3x.png 3x"><picture><source srcset="assets/b.webp 1x"></picture></body></html>').sort()).toEqual(
      ['assets/a.png', 'assets/a@2x.png', 'assets/a@3x.png', 'assets/b.webp'],
    );
  });
});

describe('review comments and string @import leave nothing behind', () => {
  const WITH_COMMENTS = `<!doctype html><html data-kortix-deck="1"><head><title>T</title><style>@import "https://files.example.test/artifacts/s/tok/theme.css"; @import "fonts.css"; .slide{color:red}</style></head><body>
<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">One</h1></section>
<template data-comments>[{"id":"c1","author_id":"synthetic-user","text":"internal note"}]</template></body></html>`;

  test('the HTML download has no comments template and drops a signed @import, keeping a relative one', () => {
    const out = portableDeckHtml(WITH_COMMENTS, BASE);
    expect(out).not.toContain('data-comments');
    expect(out).not.toContain('internal note');
    expect(out).not.toContain('/artifacts/s/');
    expect(out).toContain('@import "fonts.css"');
  });

  test('the print document has no comments template', () => {
    const out = deckPrintHtml(WITH_COMMENTS, BASE, { notes: false, notesTitle: String });
    expect(out).not.toContain('data-comments');
    expect(out).not.toContain('internal note');
  });
});
