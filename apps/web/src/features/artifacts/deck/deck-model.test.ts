import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { newId } from './deck-ids';
import {
  addSlide,
  deleteElements,
  deleteSlides,
  duplicateElements,
  duplicateSlide,
  elementKind,
  ensureIds,
  group,
  groupElements,
  inlineBox,
  insertElement,
  moveSlide,
  orderSlides,
  parseDeck,
  pasteElements,
  pasteSlides,
  placedMarkup,
  removeElements,
  renameSlide,
  setTitle,
  replaceElement,
  reorder,
  reorderElements,
  serializeDeck,
  setBox,
  setBoxes,
  setElementAttrs,
  setElementClass,
  setElementHtml,
  setElementStyle,
  setElementsStyle,
  applyLayout,
  isSafeCssValue,
  ensureFontLink,
  setSlideStyle,
  setNotes,
  setSkip,
  setTheme,
  setThumbnail,
  ungroup,
  ungroupElements,
} from './deck-model';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', {
    value: win.DOMParser,
    configurable: true,
    writable: true,
  });
});

const THEME = `<style id="deck-theme">
:root{--bg:#fff;--ink:#14161f;--muted:#5b6070;--accent:#3b5bfd;--font-display:"Inter",sans-serif;--font-body:"Inter",sans-serif}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 140px;display:flex;flex-direction:column;gap:32px}
.ts-eyebrow{font:500 24px/1.2 var(--font-body);letter-spacing:.08em;text-transform:uppercase;color:var(--accent)}
.ts-title{font:600 96px/1.05 var(--font-display);letter-spacing:-.02em}
.ts-big-number{font:600 160px/1 var(--font-display)}
.l-title{justify-content:center}
.l-two-col{display:grid}
</style>`;

const MINIMAL = `<!doctype html>
<html data-kortix-deck="1" lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=1920">
<title>Minimal</title>
${THEME}
</head>
<body>
<section class="slide l-title" data-slide="s1a2b3c" data-name="Cover">
  <p class="ts-eyebrow" data-el="e1aaaaa">Q3 review</p>
  <h1 class="ts-title" data-el="e2aaaaa">Title</h1>
  <aside class="notes">Speaker notes.
Second line.</aside>
</section>
<section class="slide" data-slide="s2b3c4d" data-skip="">
  <p data-el="e3aaaaa">Body</p>
</section>
<section class="slide l-two-col" data-slide="s3c4d5e">
  <p data-el="e4aaaaa">Third</p>
</section>
</body></html>`;

const RICH = `<!doctype html>
<html data-kortix-deck="1" lang="en" data-thumbnail="r2b3c4d"><head>
<meta charset="utf-8"><meta name="viewport" content="width=1920">
<title>Rich &amp; full</title>
${THEME}
</head>
<body>
<section class="slide" data-slide="r1a2b3c">
  <svg data-el="ch1aaaa" data-kind="chart" viewBox="0 0 100 50"><rect x="0" y="10" width="20" height="40"></rect></svg>
  <svg data-el="sv1aaaa" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg>
  <div data-el="sh1aaaa" data-kind="shape" data-shape="ellipse" style="position:absolute;left:100px;top:200px;width:300px;height:150px;transform:rotate(15deg);background:var(--accent)"></div>
  <table data-el="tb1aaaa"><tbody><tr><td>1</td><td>2</td></tr></tbody></table>
  <img data-el="im1aaaa" src="assets/photo.png" alt="Photo" style="position:absolute;left:10px;top:20px;width:400px;height:300px">
  <div class="bg-flourish" data-el="bg1aaaa"></div>
</section>
<section class="slide" data-slide="r2b3c4d">
  <div data-el="gr1aaaa"><p data-el="gp1aaaa">One</p><p data-el="gp2aaaa">Two</p></div>
  <video data-el="vd1aaaa" src="assets/clip.mp4"></video>
  <ul data-el="ul1aaaa"><li>a</li><li>b</li></ul>
  <span data-el="sp1aaaa">inline</span>
  <div data-el="dv1aaaa">Some <b>bold</b> text</div>
</section>
</body></html>`;

const FREEFORM = `<!doctype html>
<html lang="en"><head><title>Agent deck</title></head>
<body>
<section class="slide">
  <h1>Hello</h1>
  <div class="cols"><p>Left</p><img src="assets/x.png"><span>inline <em>here</em></span></div>
  <aside class="notes">n</aside>
</section>
<section class="slide"><p>Two</p><table><tbody><tr><td>x</td></tr></tbody></table></section>
</body></html>`;

const el = (html: string, id: string) => parseDeck(html).doc.querySelector(`[data-el="${id}"]`);
const slideEl = (html: string, id: string) =>
  parseDeck(html).doc.querySelector(`[data-slide="${id}"]`);
const slideIds = (html: string) =>
  parseDeck(html)
    .slides()
    .map((s) => s.id);

describe('newId', () => {
  test('returns 7 base36 chars and does not repeat', () => {
    const ids = new Set(Array.from({ length: 500 }, () => newId()));
    expect(ids.size).toBe(500);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]{7}$/);
  });
});

describe('parse and serialize', () => {
  test('a minimal deck with all ids round-trips byte for byte', () => {
    expect(serializeDeck(parseDeck(MINIMAL))).toBe(MINIMAL);
  });

  test('a rich deck (svg, table, img, absolute elements) round-trips byte for byte', () => {
    expect(serializeDeck(parseDeck(RICH))).toBe(RICH);
  });

  test('a free-form deck gains ids once, then round-trips stably', () => {
    const first = serializeDeck(parseDeck(FREEFORM));
    expect(first).not.toBe(FREEFORM);
    expect(serializeDeck(parseDeck(first))).toBe(first);
  });

  test('the doctype is normalized to lower case', () => {
    expect(serializeDeck(parseDeck(MINIMAL.replace('<!doctype html>', '<!DOCTYPE HTML>')))).toBe(
      MINIMAL,
    );
  });

  test('slides() reports id, name, skip, notes, index and layout', () => {
    expect(parseDeck(MINIMAL).slides()).toEqual([
      {
        id: 's1a2b3c',
        name: 'Cover',
        skip: false,
        notes: 'Speaker notes.\nSecond line.',
        index: 0,
        layout: 'title',
      },
      { id: 's2b3c4d', name: null, skip: true, notes: '', index: 1, layout: null },
      { id: 's3c4d5e', name: null, skip: false, notes: '', index: 2, layout: 'two-col' },
    ]);
  });

  test('theme() lists text styles, layouts and root vars', () => {
    const theme = parseDeck(MINIMAL).theme();
    expect(theme.textStyles).toEqual([
      {
        name: 'eyebrow',
        label: 'Eyebrow',
        css: 'font:500 24px/1.2 var(--font-body);letter-spacing:.08em;text-transform:uppercase;color:var(--accent)',
      },
      {
        name: 'title',
        label: 'Title',
        css: 'font:600 96px/1.05 var(--font-display);letter-spacing:-.02em',
      },
      { name: 'big-number', label: 'Big Number', css: 'font:600 160px/1 var(--font-display)' },
    ]);
    expect(theme.layouts).toEqual(['title', 'two-col']);
    expect(theme.vars['--accent']).toBe('#3b5bfd');
    expect(theme.vars['--font-display']).toBe('"Inter",sans-serif');
  });

  test('title and thumbnailId come from <title> and data-thumbnail', () => {
    const deck = parseDeck(RICH);
    expect(deck.title).toBe('Rich & full');
    expect(deck.thumbnailId).toBe('r2b3c4d');
    expect(parseDeck(MINIMAL).thumbnailId).toBeNull();
  });
});

describe('ensureIds', () => {
  test('a nested image frame without data-kind gets one id; its img gets none', () => {
    const doc = new DOMParser().parseFromString(
      '<html><body><section class="slide" data-slide="s1a2b3c">' +
        '<div class="cols"><div class="media" data-el="m1aaaaa"><img src="a.png" alt=""></div><div class="media"><img src="b.png" alt=""></div></div>' +
        '<div class="cols" data-el="c1aaaaa"><div class="col"><div class="media"><img src="c.png" alt=""></div></div></div>' +
        '</section></body></html>',
      'text/html',
    );
    ensureIds(doc);
    const frames = [...doc.querySelectorAll('.media')];
    expect(frames).toHaveLength(3);
    expect(frames[0].getAttribute('data-el')).toBe('m1aaaaa');
    for (const f of frames) expect(f.getAttribute('data-el')).toMatch(/^[a-z0-9]{7}$/);
    expect(doc.querySelectorAll('img[data-el]')).toHaveLength(0);
  });
  test('an image wrapper without data-kind gets one id; its img gets none', () => {
    const doc = new DOMParser().parseFromString(
      '<html><body><section class="slide" data-slide="s1a2b3c"><div class="media" data-el="m1aaaaa"><img src="x.png" alt=""></div><div class="media"><img src="y.png" alt=""></div></section></body></html>',
      'text/html',
    );
    ensureIds(doc);
    const [a, b] = [...doc.querySelectorAll('.media')];
    expect(a.getAttribute('data-el')).toBe('m1aaaaa');
    expect(b.getAttribute('data-el')).toMatch(/^[a-z0-9]{7}$/);
    expect(doc.querySelectorAll('img[data-el]')).toHaveLength(0);
  });
  test('ids slides and element-like nodes, but not inline children or notes', () => {
    const doc = parseDeck(FREEFORM).doc;
    const slides = [...doc.querySelectorAll('section.slide')];
    for (const s of slides) expect(s.getAttribute('data-slide')).toMatch(/^[a-z0-9]{7}$/);
    for (const sel of [
      'h1',
      'div.cols',
      'div.cols > p',
      'div.cols > img',
      'div.cols > span',
      'table',
    ]) {
      expect(doc.querySelector(sel)?.getAttribute('data-el')).toMatch(/^[a-z0-9]{7}$/);
    }
    expect(doc.querySelector('em')?.hasAttribute('data-el')).toBe(false);
    expect(doc.querySelector('td')?.hasAttribute('data-el')).toBe(false);
    expect(doc.querySelector('aside.notes')?.hasAttribute('data-el')).toBe(false);
  });

  test('never rewrites an existing id', () => {
    const doc = parseDeck(MINIMAL).doc;
    ensureIds(doc);
    expect(doc.querySelector('h1')?.getAttribute('data-el')).toBe('e2aaaaa');
    expect(doc.querySelector('section')?.getAttribute('data-slide')).toBe('s1a2b3c');
  });
});

describe('ops sanitize', () => {
  test('ops sanitize inserted html', () => {
    const r = setElementHtml(
      MINIMAL,
      'e1aaaaa',
      'new <img src=x onerror="evil()"><script>evil()</script>',
    );
    expect(el(r.html, 'e1aaaaa')!.innerHTML).toBe('new <img src="x">');
    const r2 = insertElement(
      MINIMAL,
      's1a2b3c',
      '<p onclick="evil()">x</p><script>evil()</script>',
    );
    expect(r2.html).not.toContain('evil');
  });
});

describe('elementKind', () => {
  const kind = (id: string) => elementKind(el(RICH, id)!);
  test('infers each kind', () => {
    expect(kind('ch1aaaa')).toBe('chart');
    expect(kind('sv1aaaa')).toBe('shape');
    expect(kind('sh1aaaa')).toBe('shape');
    expect(kind('tb1aaaa')).toBe('table');
    expect(kind('im1aaaa')).toBe('image');
    expect(kind('gr1aaaa')).toBe('group');
    expect(kind('vd1aaaa')).toBe('video');
    expect(kind('ul1aaaa')).toBe('text');
    expect(kind('sp1aaaa')).toBe('text');
    expect(kind('dv1aaaa')).toBe('text');
    expect(kind('gp1aaaa')).toBe('text');
  });
  test('an explicit data-kind wins', () => {
    const doc = parseDeck('<p data-kind="image">x</p>').doc;
    expect(elementKind(doc.querySelector('p')!)).toBe('image');
  });
  test('a wrapper whose only element child is an img is an image', () => {
    const doc = new DOMParser().parseFromString(
      '<body><div id="a" class="media"> <img src="x.png" alt=""> </div><div id="b"><img src="x.png" alt=""><p>c</p></div><div id="c" data-kind="image"></div></body>',
      'text/html',
    );
    expect(elementKind(doc.getElementById('a')!)).toBe('image');
    expect(elementKind(doc.getElementById('b')!)).not.toBe('image');
    expect(elementKind(doc.getElementById('c')!)).toBe('image');
  });
});

describe('slide ops', () => {
  test('addSlide inserts after a slide with fresh ids', () => {
    const r = addSlide(
      MINIMAL,
      's1a2b3c',
      '<section class="slide l-title" data-slide="tmplate"><h1 class="ts-title" data-el="tmpl001">Title</h1></section>',
    );
    expect(r.slides).toHaveLength(1);
    const id = r.slides[0];
    expect(slideIds(r.html)).toEqual(['s1a2b3c', id, 's2b3c4d', 's3c4d5e']);
    expect(id).not.toBe('tmplate');
    const h1 = slideEl(r.html, id)!.querySelector('h1')!;
    expect(h1.getAttribute('data-el')).not.toBe('tmpl001');
    expect(h1.getAttribute('data-el')).toMatch(/^[a-z0-9]{7}$/);
  });

  test('addSlide accepts a body without a section, and null appends at the end', () => {
    const r = addSlide(MINIMAL, null, '<p class="ts-body">Text</p>');
    const ids = slideIds(r.html);
    expect(ids.at(-1)).toBe(r.slides[0]);
    const s = slideEl(r.html, r.slides[0])!;
    expect(s.className).toBe('slide');
    expect(s.querySelector('p')!.getAttribute('data-el')).toMatch(/^[a-z0-9]{7}$/);
  });

  test('duplicateSlide copies content with new slide and element ids', () => {
    const r = duplicateSlide(MINIMAL, 's1a2b3c');
    const id = r.slides[0];
    expect(slideIds(r.html)).toEqual(['s1a2b3c', id, 's2b3c4d', 's3c4d5e']);
    const copy = slideEl(r.html, id)!;
    expect(copy.getAttribute('data-name')).toBe('Cover');
    expect(copy.querySelector('h1')!.textContent).toBe('Title');
    expect(copy.querySelector('h1')!.getAttribute('data-el')).not.toBe('e2aaaaa');
    expect(copy.querySelector('aside.notes')!.textContent).toBe('Speaker notes.\nSecond line.');
  });

  test('moveSlide moves to the final index and clamps', () => {
    expect(slideIds(moveSlide(MINIMAL, 's1a2b3c', 2).html)).toEqual([
      's2b3c4d',
      's3c4d5e',
      's1a2b3c',
    ]);
    expect(slideIds(moveSlide(MINIMAL, 's3c4d5e', 0).html)).toEqual([
      's3c4d5e',
      's1a2b3c',
      's2b3c4d',
    ]);
    expect(slideIds(moveSlide(MINIMAL, 's1a2b3c', 99).html)).toEqual([
      's2b3c4d',
      's3c4d5e',
      's1a2b3c',
    ]);
    expect(moveSlide(MINIMAL, 's1a2b3c', 1).slides).toEqual(['s1a2b3c']);
  });

  test('orderSlides puts the slides in the given order in one op', () => {
    const r = orderSlides(MINIMAL, ['s3c4d5e', 's1a2b3c', 's2b3c4d']);
    expect(slideIds(r.html)).toEqual(['s3c4d5e', 's1a2b3c', 's2b3c4d']);
    expect(r.slides).toEqual(['s3c4d5e', 's1a2b3c', 's2b3c4d']);
    // Slides the order leaves out keep their place after the listed ones; unknown ids are ignored.
    expect(slideIds(orderSlides(MINIMAL, ['s2b3c4d', 'nope123']).html)).toEqual([
      's2b3c4d',
      's1a2b3c',
      's3c4d5e',
    ]);
    // The same order changes nothing.
    expect(orderSlides(MINIMAL, ['s1a2b3c', 's2b3c4d', 's3c4d5e']).slides).toEqual([]);
    // Notes and content stay with their slide.
    expect(parseDeck(r.html).slides()[1].notes).toContain('Speaker notes.');
  });

  test('deleteSlides removes slides and clears a deleted thumbnail', () => {
    const r = deleteSlides(RICH, ['r2b3c4d']);
    expect(slideIds(r.html)).toEqual(['r1a2b3c']);
    expect(r.slides).toEqual(['r2b3c4d']);
    expect(parseDeck(r.html).thumbnailId).toBeNull();
  });

  test('setSkip, renameSlide and setThumbnail', () => {
    expect(parseDeck(setSkip(MINIMAL, 's1a2b3c', true).html).slides()[0].skip).toBe(true);
    expect(parseDeck(setSkip(MINIMAL, 's2b3c4d', false).html).slides()[1].skip).toBe(false);
    expect(parseDeck(renameSlide(MINIMAL, 's2b3c4d', 'Agenda').html).slides()[1].name).toBe(
      'Agenda',
    );
    expect(parseDeck(renameSlide(MINIMAL, 's1a2b3c', '').html).slides()[0].name).toBeNull();
    expect(parseDeck(setThumbnail(MINIMAL, 's3c4d5e').html).thumbnailId).toBe('s3c4d5e');
    expect(parseDeck(setThumbnail(RICH, null).html).thumbnailId).toBeNull();
  });

  test('setTitle writes <title> once, creates it when missing, and keeps it on a blank name', () => {
    const r = setTitle(MINIMAL, 'Board <update> & plan');
    expect(parseDeck(r.html).title).toBe('Board <update> & plan');
    expect(r.html.match(/<title>/g)?.length).toBe(1);
    const none = MINIMAL.replace(/<title>[^<]*<\/title>/, '');
    expect(parseDeck(setTitle(none, 'Q3').html).title).toBe('Q3');
    expect(setTitle(MINIMAL, '   ').html).toBe(MINIMAL);
    const same = setTitle(MINIMAL, parseDeck(MINIMAL).title);
    expect(same.html).toBe(MINIMAL);
  });

  test('setNotes writes plain text, creates the aside, and empties it when cleared', () => {
    const r = setNotes(MINIMAL, 's2b3c4d', 'Say <this>\nthen that');
    expect(parseDeck(r.html).slides()[1].notes).toBe('Say <this>\nthen that');
    expect(slideEl(r.html, 's2b3c4d')!.lastElementChild!.matches('aside.notes')).toBe(true);
    const cleared = setNotes(MINIMAL, 's1a2b3c', '');
    expect(slideEl(cleared.html, 's1a2b3c')!.querySelector('aside.notes')!.textContent).toBe('');
  });

  test('pasteSlides inserts copies and re-ids only on collision', () => {
    const own = slideEl(MINIMAL, 's2b3c4d')!.outerHTML;
    const foreign =
      '<section class="slide" data-slide="fz9y8x7"><p data-el="fp1aaaa">Pasted</p></section>';
    const r = pasteSlides(MINIMAL, [own, foreign], 's1a2b3c');
    const ids = slideIds(r.html);
    expect(ids).toHaveLength(5);
    expect(ids.slice(0, 1)).toEqual(['s1a2b3c']);
    expect(ids[2]).toBe('fz9y8x7');
    expect(ids[1]).not.toBe('s2b3c4d');
    expect(r.slides).toEqual([ids[1], 'fz9y8x7']);
    expect(el(r.html, 'fp1aaaa')).not.toBeNull();
    const copy = slideEl(r.html, ids[1])!;
    expect(copy.querySelector('p')!.getAttribute('data-el')).not.toBe('e3aaaaa');
  });

  test('ops on an unknown id leave the deck unchanged', () => {
    const r = duplicateSlide(MINIMAL, 'nothere');
    expect(r.slides).toEqual([]);
    expect(r.html).toBe(MINIMAL);
  });

  test('ops accept a Deck and do not mutate it', () => {
    const deck = parseDeck(MINIMAL);
    const r = deleteSlides(deck, ['s1a2b3c']);
    expect(slideIds(r.html)).toEqual(['s2b3c4d', 's3c4d5e']);
    expect(serializeDeck(deck)).toBe(MINIMAL);
  });
});

describe('element ops', () => {
  test('setElementHtml replaces inner html and reports the slide', () => {
    const r = setElementHtml(MINIMAL, 'e2aaaaa', 'New <b>title</b>');
    expect(el(r.html, 'e2aaaaa')!.innerHTML).toBe('New <b>title</b>');
    expect(r.slides).toEqual(['s1a2b3c']);
  });

  test('setElementStyle patches and removes properties and keeps the rest', () => {
    const r = setElementStyle(RICH, 'sh1aaaa', {
      background: 'red',
      'border-radius': '8px',
      transform: null,
    });
    expect(el(r.html, 'sh1aaaa')!.getAttribute('style')).toBe(
      'position:absolute;left:100px;top:200px;width:300px;height:150px;background:red;border-radius:8px',
    );
    const r2 = setElementStyle(MINIMAL, 'e1aaaaa', { color: 'var(--accent)' });
    expect(el(r2.html, 'e1aaaaa')!.getAttribute('style')).toBe('color:var(--accent)');
    const r3 = setElementStyle(r2.html, 'e1aaaaa', { color: null });
    expect(el(r3.html, 'e1aaaaa')!.hasAttribute('style')).toBe(false);
  });

  test('setElementStyle keeps semicolons inside quotes and url()', () => {
    const html = setElementStyle(MINIMAL, 'e1aaaaa', {
      'background-image': 'url("a;b.png")',
      'font-family': '"A;B",serif',
    }).html;
    const r = setElementStyle(html, 'e1aaaaa', { color: 'red' });
    expect(el(r.html, 'e1aaaaa')!.getAttribute('style')).toBe(
      'background-image:url("a;b.png");font-family:"A;B",serif;color:red',
    );
  });

  test('setElementClass adds and removes classes', () => {
    const r = setElementClass(MINIMAL, 'e1aaaaa', ['ts-title', 'big'], ['ts-eyebrow']);
    expect(el(r.html, 'e1aaaaa')!.className).toBe('ts-title big');
  });

  test('setBox detaches an in-flow element to absolute', () => {
    const r = setBox(MINIMAL, 'e2aaaaa', { x: 140, y: 300.456, w: 800, h: 120, rotate: 0 });
    expect(el(r.html, 'e2aaaaa')!.getAttribute('style')).toBe(
      'position:absolute;left:140px;top:300.46px;width:800px;height:120px',
    );
    expect(r.slides).toEqual(['s1a2b3c']);
  });

  test('setBox keeps other inline styles and writes or drops rotation', () => {
    const r = setBox(RICH, 'sh1aaaa', { x: 1, y: 2, w: 3, h: 4, rotate: -30 });
    expect(el(r.html, 'sh1aaaa')!.getAttribute('style')).toBe(
      'position:absolute;left:1px;top:2px;width:3px;height:4px;transform:rotate(-30deg);background:var(--accent)',
    );
    const r2 = setBox(r.html, 'sh1aaaa', { x: 1, y: 2, w: 3, h: 4, rotate: 0 });
    expect(el(r2.html, 'sh1aaaa')!.getAttribute('style')).toBe(
      'position:absolute;left:1px;top:2px;width:3px;height:4px;background:var(--accent)',
    );
  });

  test('setBox and setBoxes refuse a box that is not a number (no NaNpx in the file)', () => {
    expect(setBox(MINIMAL, 'e2aaaaa', { x: Number.NaN, y: 0, w: 10, h: 10, rotate: 0 }).slides).toEqual([]);
    expect(setBox(MINIMAL, 'e2aaaaa', { x: 0, y: 0, w: Infinity, h: 10, rotate: 0 }).html).toBe(MINIMAL);
    const r = setBoxes(MINIMAL, [{ id: 'e2aaaaa', box: { x: 0, y: 0, w: 10, h: 10, rotate: Number.NaN } }]);
    expect(r.slides).toEqual([]);
    expect(r.html).not.toContain('NaN');
  });

  test('inlineBox reads the box back', () => {
    expect(inlineBox(el(RICH, 'sh1aaaa')!)).toEqual({ x: 100, y: 200, w: 300, h: 150, rotate: 15 });
    expect(inlineBox(el(MINIMAL, 'e1aaaaa')!)).toBeNull();
  });

  test('insertElement appends before the notes with fresh ids', () => {
    const r = insertElement(
      MINIMAL,
      's1a2b3c',
      '<div data-kind="shape" data-shape="rect"></div><p>Caption</p>',
    );
    expect(r.slides).toEqual(['s1a2b3c']);
    expect(r.elements).toHaveLength(2);
    const slide = slideEl(r.html, 's1a2b3c')!;
    const kids = [...slide.children].map(
      (c) => c.getAttribute('data-el') ?? c.tagName.toLowerCase(),
    );
    expect(kids).toEqual(['e1aaaaa', 'e2aaaaa', ...r.elements!, 'aside']);
  });

  test('insertElement re-ids a pasted element whose id already exists', () => {
    const r = insertElement(MINIMAL, 's2b3c4d', '<p data-el="e1aaaaa">dup</p>');
    expect(r.elements![0]).not.toBe('e1aaaaa');
    expect(el(r.html, 'e1aaaaa')!.textContent).toBe('Q3 review');
  });

  test('deleteElements removes elements across slides', () => {
    const r = deleteElements(MINIMAL, ['e1aaaaa', 'e3aaaaa']);
    expect(el(r.html, 'e1aaaaa')).toBeNull();
    expect(el(r.html, 'e3aaaaa')).toBeNull();
    expect(r.slides.sort()).toEqual(['s1a2b3c', 's2b3c4d']);
  });

  test('duplicateElements offsets absolute copies and inserts in-flow copies after the source', () => {
    const r = duplicateElements(RICH, ['sh1aaaa', 'tb1aaaa'], 20);
    expect(r.elements).toHaveLength(2);
    const [shapeCopy, tableCopy] = r.elements!.map((id) => el(r.html, id)!);
    expect(inlineBox(shapeCopy)).toEqual({ x: 120, y: 220, w: 300, h: 150, rotate: 15 });
    expect(tableCopy.previousElementSibling!.getAttribute('data-el')).toBe('tb1aaaa');
    expect(tableCopy.textContent).toBe('12');
  });

  test('reorder moves an element in stacking order and keeps notes last', () => {
    const order = (html: string, slide: string) =>
      [...slideEl(html, slide)!.children].map(
        (c) => c.getAttribute('data-el') ?? c.tagName.toLowerCase(),
      );
    expect(order(reorder(RICH, 'ch1aaaa', 'forward').html, 'r1a2b3c').slice(0, 2)).toEqual([
      'sv1aaaa',
      'ch1aaaa',
    ]);
    expect(order(reorder(RICH, 'sv1aaaa', 'backward').html, 'r1a2b3c').slice(0, 2)).toEqual([
      'sv1aaaa',
      'ch1aaaa',
    ]);
    expect(order(reorder(RICH, 'tb1aaaa', 'back').html, 'r1a2b3c')[0]).toBe('tb1aaaa');
    expect(order(reorder(MINIMAL, 'e1aaaaa', 'front').html, 's1a2b3c')).toEqual([
      'e2aaaaa',
      'e1aaaaa',
      'aside',
    ]);
    expect(order(reorder(MINIMAL, 'e2aaaaa', 'forward').html, 's1a2b3c')).toEqual([
      'e1aaaaa',
      'e2aaaaa',
      'aside',
    ]);
  });

  test('group wraps siblings in a group element; ungroup unwraps it', () => {
    const r = group(MINIMAL, ['e2aaaaa', 'e1aaaaa']);
    expect(r.elements).toHaveLength(1);
    const g = el(r.html, r.elements![0])!;
    expect(g.getAttribute('data-kind')).toBe('group');
    expect([...g.children].map((c) => c.getAttribute('data-el'))).toEqual(['e1aaaaa', 'e2aaaaa']);
    expect(elementKind(g)).toBe('group');
    const u = ungroup(r.html, r.elements![0]);
    expect(u.elements).toEqual(['e1aaaaa', 'e2aaaaa']);
    const kids = [...slideEl(u.html, 's1a2b3c')!.children].map(
      (c) => c.getAttribute('data-el') ?? c.tagName.toLowerCase(),
    );
    expect(kids).toEqual(['e1aaaaa', 'e2aaaaa', 'aside']);
  });

  test('group refuses elements with different parents', () => {
    const r = group(MINIMAL, ['e1aaaaa', 'e3aaaaa']);
    expect(r.slides).toEqual([]);
    expect(r.html).toBe(MINIMAL);
  });
});

describe('fix round 1', () => {
  test('M1 setTheme rejects values that could break out of the rule', () => {
    for (const bad of ['red;} body{display:none', '</style><script>x()</script>', 'a{b', 'x}']) {
      const r = setTheme(MINIMAL, { '--accent': bad });
      expect(r.html).toBe(MINIMAL);
      expect(r.slides).toEqual([]);
    }
  });

  test('M1 setTheme writes values with $ patterns literally', () => {
    const r = setTheme(MINIMAL, { '--font-display': "'$&$1'" });
    expect(parseDeck(r.html).theme().vars['--font-display']).toBe("'$&$1'");
  });

  test('M3 setElementHtml re-ids inserted children that collide', () => {
    const r = setElementHtml(
      MINIMAL,
      'e1aaaaa',
      '<span data-el="e2aaaaa">a</span><span data-el="e2aaaaa">b</span><span data-el="fresh01">c</span>',
    );
    const doc = parseDeck(r.html).doc;
    const ids = [...doc.querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'));
    expect(new Set(ids).size).toBe(ids.length);
    expect(el(r.html, 'e2aaaaa')!.textContent).toBe('Title');
    expect(el(r.html, 'fresh01')!.textContent).toBe('c');
  });

  test('M4 ensureIds gives later duplicates a new id and keeps the first', () => {
    const html = MINIMAL.replace('data-el="e3aaaaa"', 'data-el="e1aaaaa"').replace(
      'data-slide="s3c4d5e"',
      'data-slide="s1a2b3c"',
    );
    const deck = parseDeck(html);
    const slides = deck.slides().map((s) => s.id);
    expect(slides[0]).toBe('s1a2b3c');
    expect(new Set(slides).size).toBe(3);
    const holders = [...deck.doc.querySelectorAll('[data-el]')];
    expect(
      holders.filter((h) => h.getAttribute('data-el') === 'e1aaaaa').map((h) => h.textContent),
    ).toEqual(['Q3 review']);
    expect(
      deck.doc.querySelector('[data-slide="' + slides[1] + '"] p')!.getAttribute('data-el'),
    ).toMatch(/^[a-z0-9]{7}$/);
  });

  test('M5 setElementClass ignores blank tokens and splits spaced ones', () => {
    const r = setElementClass(MINIMAL, 'e1aaaaa', ['', '  ', 'a b'], [' ', '']);
    expect(el(r.html, 'e1aaaaa')!.className).toBe('ts-eyebrow a b');
  });
});

describe('setTheme', () => {
  test('patches root vars and reports every slide', () => {
    const r = setTheme(MINIMAL, {
      '--accent': '#ff0000',
      bg: '#000',
      '--muted': null,
      '--new': '1px',
    });
    const vars = parseDeck(r.html).theme().vars;
    expect(vars['--accent']).toBe('#ff0000');
    expect(vars['--bg']).toBe('#000');
    expect(vars['--muted']).toBeUndefined();
    expect(vars['--new']).toBe('1px');
    expect(r.slides).toEqual(['s1a2b3c', 's2b3c4d', 's3c4d5e']);
    expect(parseDeck(r.html).theme().textStyles).toHaveLength(3);
  });

  test('creates the theme style when the deck has none', () => {
    const r = setTheme(FREEFORM, { '--accent': '#123456' });
    const deck = parseDeck(r.html);
    expect(deck.doc.querySelector('head > style#deck-theme')).not.toBeNull();
    expect(deck.theme().vars).toEqual({ '--accent': '#123456' });
  });
});

describe('selection ops', () => {
  const ABS = `<!doctype html>
<html data-kortix-deck="1" lang="en"><head><title>Abs</title>${THEME}</head>
<body>
<section class="slide" data-slide="a1aaaaa">
  <div data-el="x1aaaaa" style="position:absolute;left:100px;top:100px;width:100px;height:50px;background:red"></div>
  <div data-el="x2aaaaa" style="position:absolute;left:300px;top:200px;width:50px;height:100px"></div>
  <p data-el="x3aaaaa" style="margin:12px;color:blue">Flow</p>
  <p data-el="x4aaaaa">Four</p>
  <aside class="notes">n</aside>
</section>
<section class="slide" data-slide="a2aaaaa">
  <p data-el="y1aaaaa">Other</p>
</section>
</body></html>`;
  const order = (html: string, slide: string) =>
    [...slideEl(html, slide)!.children].map(
      (c) => c.getAttribute('data-el') ?? c.tagName.toLowerCase(),
    );

  test('setBoxes writes several boxes in one op and applies the extra style', () => {
    const r = setBoxes(ABS, [
      { id: 'x1aaaaa', box: { x: 10, y: 20, w: 30, h: 40, rotate: 0 } },
      { id: 'x3aaaaa', box: { x: 500, y: 600, w: 200, h: 80, rotate: 15 }, style: { margin: '0' } },
    ]);
    expect(r.slides).toEqual(['a1aaaaa']);
    expect(inlineBox(el(r.html, 'x1aaaaa')!)).toEqual({ x: 10, y: 20, w: 30, h: 40, rotate: 0 });
    expect(el(r.html, 'x1aaaaa')!.getAttribute('style')).toContain('background:red');
    const flow = el(r.html, 'x3aaaaa')!;
    expect(inlineBox(flow)).toEqual({ x: 500, y: 600, w: 200, h: 80, rotate: 15 });
    expect(flow.getAttribute('style')).toContain('margin:0');
    expect(flow.getAttribute('style')).toContain('color:blue');
  });

  test('setBoxes with unknown ids only: no change', () => {
    const r = setBoxes(ABS, [{ id: 'nope123', box: { x: 0, y: 0, w: 1, h: 1, rotate: 0 } }]);
    expect(r.slides).toEqual([]);
    expect(r.html).toBe(ABS);
  });

  test('groupElements of absolute elements makes a positioned group at their bounds', () => {
    const r = groupElements(ABS, ['x2aaaaa', 'x1aaaaa']);
    const g = el(r.html, r.elements![0])!;
    expect(elementKind(g)).toBe('group');
    expect(inlineBox(g)).toEqual({ x: 100, y: 100, w: 250, h: 200, rotate: 0 });
    expect(inlineBox(el(r.html, 'x1aaaaa')!)).toEqual({ x: 0, y: 0, w: 100, h: 50, rotate: 0 });
    expect(inlineBox(el(r.html, 'x2aaaaa')!)).toEqual({ x: 200, y: 100, w: 50, h: 100, rotate: 0 });
  });

  test('groupElements of in-flow elements wraps them in place', () => {
    const r = groupElements(ABS, ['x3aaaaa', 'x4aaaaa']);
    const g = el(r.html, r.elements![0])!;
    expect(inlineBox(g)).toBeNull();
    expect([...g.children].map((c) => c.getAttribute('data-el'))).toEqual(['x3aaaaa', 'x4aaaaa']);
  });

  test('ungroupElements restores absolute children to slide coordinates', () => {
    const grouped = groupElements(ABS, ['x1aaaaa', 'x2aaaaa']);
    const u = ungroupElements(grouped.html, [grouped.elements![0]]);
    expect(u.elements).toEqual(['x1aaaaa', 'x2aaaaa']);
    expect(inlineBox(el(u.html, 'x2aaaaa')!)).toEqual({ x: 300, y: 200, w: 50, h: 100, rotate: 0 });
    expect(order(u.html, 'a1aaaaa')).toEqual(['x1aaaaa', 'x2aaaaa', 'x3aaaaa', 'x4aaaaa', 'aside']);
  });

  test('ungroupElements ignores elements that are not groups', () => {
    const r = ungroupElements(ABS, ['x1aaaaa']);
    expect(r.slides).toEqual([]);
  });

  /** Stacking order of the slide's elements: by inline z-index, then document order. */
  const stack = (html: string, slide: string) => {
    const kids = [...slideEl(html, slide)!.children].filter((c) => c.hasAttribute('data-el'));
    const z = (c: Element) =>
      Number((c.getAttribute('style') ?? '').match(/z-index:(-?\d+)/)?.[1] ?? 0);
    return kids
      .map((c, i) => ({ id: c.getAttribute('data-el')!, z: z(c), i }))
      .sort((a, b) => a.z - b.z || a.i - b.i)
      .map((x) => x.id);
  };

  test('reorderElements writes z-index and never moves elements in the document', () => {
    const r = reorderElements(ABS, ['x1aaaaa', 'x2aaaaa'], 'front');
    expect(order(r.html, 'a1aaaaa')).toEqual(order(ABS, 'a1aaaaa'));
    // Siblings without data-el (notes, plain markup) stay where they were too.
    const tags = (html: string) =>
      [...slideEl(html, 'a1aaaaa')!.children].map((c) => c.outerHTML.slice(0, 40));
    expect(tags(r.html).filter((t) => !t.includes('data-el'))).toEqual(
      tags(ABS).filter((t) => !t.includes('data-el')),
    );
    expect(slideEl(r.html, 'a1aaaaa')!.children.length).toBe(
      slideEl(ABS, 'a1aaaaa')!.children.length,
    );
    expect(stack(r.html, 'a1aaaaa')).toEqual(['x3aaaaa', 'x4aaaaa', 'x1aaaaa', 'x2aaaaa']);
    // An in-flow element that gets a z-index is positioned relative, so it does not move.
    const flow = el(r.html, 'x3aaaaa')!.getAttribute('style')!;
    expect(flow).toContain('position:relative');
    expect(flow).toContain('margin:12px');
    expect(el(r.html, 'x1aaaaa')!.getAttribute('style')).toContain('position:absolute');
    expect(el(r.html, 'x1aaaaa')!.getAttribute('style')).not.toContain('relative');
  });

  test('reorderElements sends an absolute shape behind in-flow text', () => {
    const r = reorderElements(ABS, ['x2aaaaa'], 'back');
    expect(stack(r.html, 'a1aaaaa')).toEqual(['x2aaaaa', 'x1aaaaa', 'x3aaaaa', 'x4aaaaa']);
  });

  test('reorderElements forward and backward step past the next unselected sibling', () => {
    expect(stack(reorderElements(ABS, ['x1aaaaa', 'x2aaaaa'], 'forward').html, 'a1aaaaa')).toEqual([
      'x3aaaaa',
      'x1aaaaa',
      'x2aaaaa',
      'x4aaaaa',
    ]);
    const back = reorderElements(ABS, ['x3aaaaa', 'x4aaaaa'], 'backward').html;
    expect(stack(back, 'a1aaaaa')).toEqual(['x1aaaaa', 'x3aaaaa', 'x4aaaaa', 'x2aaaaa']);
    // A second step reads the z-indexes the first one wrote.
    expect(
      stack(reorderElements(back, ['x3aaaaa', 'x4aaaaa'], 'backward').html, 'a1aaaaa'),
    ).toEqual(['x3aaaaa', 'x4aaaaa', 'x1aaaaa', 'x2aaaaa']);
    expect(reorderElements(ABS, ['x4aaaaa'], 'forward').slides).toEqual([]);
  });

  test('reorderElements leaves a class-positioned element without an inline position alone when told it is placed', () => {
    const r = reorderElements(ABS, ['x4aaaaa'], 'back', { placed: ['x4aaaaa'] });
    expect(el(r.html, 'x4aaaaa')!.getAttribute('style')).toBe('z-index:1');
  });

  test('reorderElements reads a class z-index the stage measured', () => {
    // x4 stacks at z 5 through a class: bringing x1 to the front must pass it.
    const r = reorderElements(ABS, ['x1aaaaa'], 'front', { z: { x4aaaaa: 5 } });
    expect(stack(r.html, 'a1aaaaa').at(-1)).toBe('x1aaaaa');
    expect(stack(r.html, 'a1aaaaa').at(-2)).toBe('x4aaaaa');
  });

  test('reorderElements inside a group isolates the group, so the order stays inside it', () => {
    const g = groupElements(ABS, ['x1aaaaa', 'x2aaaaa']);
    const gid = g.elements![0];
    const r = reorderElements(g.html, ['x1aaaaa'], 'front');
    expect(el(r.html, gid)!.getAttribute('style')).toContain('isolation:isolate');
    expect(el(r.html, 'x1aaaaa')!.getAttribute('style')).toContain('z-index:2');
  });

  describe('new elements on a level with z-index paint on top', () => {
    const stacked = () => reorderElements(ABS, ['x1aaaaa', 'x2aaaaa'], 'front').html; // z 1..4
    const z = (html: string, id: string) =>
      (el(html, id)!.getAttribute('style') ?? '').match(/z-index:(-?\d+)/)?.[1];

    test('insertElement: max + 1, in flow gets position:relative', () => {
      const r = insertElement(stacked(), 'a1aaaaa', '<p>New</p>');
      const id = r.elements![0];
      expect(z(r.html, id)).toBe('5');
      expect(el(r.html, id)!.getAttribute('style')).toContain('position:relative');
      expect(stack(r.html, 'a1aaaaa').at(-1)).toBe(id);
    });

    test('pasteElements: max + 1', () => {
      const r = pasteElements(
        stacked(),
        'a1aaaaa',
        [
          '<div data-el="pp1aaaa" style="position:absolute;left:0;top:0;width:10px;height:10px;z-index:1"></div>',
        ],
        0,
      );
      expect(z(r.html, r.elements![0])).toBe('5');
    });

    test('duplicateElements: the copy goes on top', () => {
      const r = duplicateElements(stacked(), ['x3aaaaa'], 16);
      expect(z(r.html, r.elements![0])).toBe('5');
    });

    test('a level without z-index is left alone', () => {
      const r = insertElement(ABS, 'a1aaaaa', '<p>New</p>');
      expect(el(r.html, r.elements![0])!.getAttribute('style')).toBeNull();
    });

    test('groupElements gives the group the top z-index of its members', () => {
      const r = groupElements(stacked(), ['x3aaaaa', 'x4aaaaa']); // z 1 and 2
      expect(z(r.html, r.elements![0])).toBe('2');
    });

    test('ungroupElements gives the released children the group z-index', () => {
      const g = groupElements(stacked(), ['x1aaaaa', 'x2aaaaa']); // group z 4
      const u = ungroupElements(g.html, [g.elements![0]]);
      expect(z(u.html, 'x1aaaaa')).toBe('4');
      expect(z(u.html, 'x2aaaaa')).toBe('4');
      expect(stack(u.html, 'a1aaaaa').slice(-2)).toEqual(['x1aaaaa', 'x2aaaaa']);
    });
  });

  test('ungroupElements turns the children of a rotated group with it', () => {
    const rotated = setBoxes(groupElements(ABS, ['x1aaaaa', 'x2aaaaa']).html, []).html;
    const g = groupElements(rotated, ['x1aaaaa', 'x2aaaaa']);
    const gid = g.elements![0];
    // Group box 100,100 250×200 (center 225,200), turned 90deg.
    const turned = setBoxes(g.html, [
      { id: gid, box: { x: 100, y: 100, w: 250, h: 200, rotate: 90 } },
    ]).html;
    const u = ungroupElements(turned, [gid]);
    // x1 local 0,0 100×50 → slide center (150,125) turned 90deg about (225,200) → (300,125).
    expect(inlineBox(el(u.html, 'x1aaaaa')!)).toEqual({
      x: 250,
      y: 100,
      w: 100,
      h: 50,
      rotate: 90,
    });
  });

  test('pasteElements renames ids that prefix each other exactly', () => {
    const svg =
      '<svg data-el="sv8aaaa"><g id="a"></g><g id="a-b"></g><rect fill="url(#a-b)"></rect><use href="#a"></use></svg>';
    const r = pasteElements(ABS, 'a2aaaaa', [svg], 0);
    const root = el(r.html, r.elements![0])!;
    const [a, ab] = [...root.querySelectorAll('g')].map((g) => g.id);
    expect(root.querySelector('rect')!.getAttribute('fill')).toBe(`url(#${ab})`);
    expect(root.querySelector('use')!.getAttribute('href')).toBe(`#${a}`);
  });

  test('pasteElements gives pasted HTML ids new values and rewrites references to them', () => {
    const svg =
      '<svg data-el="sv9aaaa" viewBox="0 0 10 10"><defs><linearGradient id="g1"></linearGradient></defs><rect fill="url(#g1)" width="10" height="10"></rect><use href="#g1"></use></svg>';
    const r = pasteElements(ABS, 'a2aaaaa', [svg, svg], 0);
    const [a, b] = r.elements!.map((id) => el(r.html, id)!);
    const ida = a.querySelector('linearGradient')!.id;
    const idb = b.querySelector('linearGradient')!.id;
    expect(ida).not.toBe('g1');
    expect(ida).not.toBe(idb);
    expect(a.querySelector('rect')!.getAttribute('fill')).toBe(`url(#${ida})`);
    expect(a.querySelector('use')!.getAttribute('href')).toBe(`#${ida}`);
    expect(b.querySelector('rect')!.getAttribute('fill')).toBe(`url(#${idb})`);
  });

  test('removeElements deletes elements and reports their slides', () => {
    const r = removeElements(ABS, ['x1aaaaa', 'y1aaaaa']);
    expect(r.slides.sort()).toEqual(['a1aaaaa', 'a2aaaaa']);
    expect(el(r.html, 'x1aaaaa')).toBeNull();
  });

  test('pasteElements inserts sanitized copies with fresh ids, offset when absolute', () => {
    const src = el(ABS, 'x1aaaaa')!.outerHTML;
    const r = pasteElements(
      ABS,
      'a2aaaaa',
      [src, '<p data-el="x3aaaaa" onclick="x()">Hi<script>bad()</script></p>'],
      16,
    );
    expect(r.slides).toEqual(['a2aaaaa']);
    expect(r.elements).toHaveLength(2);
    expect(r.elements).not.toContain('x1aaaaa');
    expect(r.elements).not.toContain('x3aaaaa');
    const [box, text] = r.elements!.map((id) => el(r.html, id)!);
    expect(inlineBox(box)).toEqual({ x: 116, y: 116, w: 100, h: 50, rotate: 0 });
    expect(text.hasAttribute('onclick')).toBe(false);
    expect(text.querySelector('script')).toBeNull();
    expect(order(r.html, 'a2aaaaa')).toEqual(['y1aaaaa', ...r.elements!]);
  });

  test('placedMarkup returns a copy at a box and leaves the source alone', () => {
    const source = el(ABS, 'x3aaaaa')!;
    const markup = placedMarkup(source, { x: 1, y: 2, w: 3, h: 4, rotate: 0 }, { margin: '0' });
    expect(markup).toContain('position:absolute;left:1px;top:2px;width:3px;height:4px');
    expect(markup).toContain('margin:0');
    expect(source.getAttribute('style')).toBe('margin:12px;color:blue');
  });

  test('pasteElements into an unknown slide: no change', () => {
    expect(pasteElements(ABS, 'zzzzzzz', ['<p>x</p>'], 0).slides).toEqual([]);
  });
});

describe('text element ops', () => {
  test('replaceElement swaps the element, keeps its id and sanitizes', () => {
    const r = replaceElement(
      MINIMAL,
      'e2aaaaa',
      '<ul class="ts-body" data-el="zzzzzzz" onclick="x()"><li>a</li><li><a href="javascript:x()">b</a></li></ul>',
    );
    const list = el(r.html, 'e2aaaaa')!;
    expect(r.slides.length).toBe(1);
    expect(list.localName).toBe('ul');
    expect(list.getAttribute('onclick')).toBeNull();
    expect(list.querySelector('a')!.getAttribute('href')).toBeNull();
    expect(el(r.html, 'zzzzzzz')).toBeNull();
  });

  test('replaceElement refuses markup that is not one element', () => {
    expect(replaceElement(MINIMAL, 'e2aaaaa', 'text only').slides).toEqual([]);
    expect(replaceElement(MINIMAL, 'nope', '<p>x</p>').slides).toEqual([]);
  });

  test('replaceElement refuses a root that sanitizing removes', () => {
    for (const bad of ['<script>alert(1)</script>', '<iframe src="https://x.test"></iframe>']) {
      const r = replaceElement(MINIMAL, 'e2aaaaa', bad);
      expect(r.slides).toEqual([]);
      expect(r.html).not.toContain(bad.slice(0, 7));
      expect(el(r.html, 'e2aaaaa')).not.toBeNull();
    }
  });

  test('setElementAttrs sets and removes data attributes only', () => {
    const r = setElementAttrs(MINIMAL, 'e2aaaaa', { 'data-fit': 'shrink' });
    expect(el(r.html, 'e2aaaaa')!.getAttribute('data-fit')).toBe('shrink');
    const off = setElementAttrs(r.html, 'e2aaaaa', { 'data-fit': null });
    expect(el(off.html, 'e2aaaaa')!.hasAttribute('data-fit')).toBe(false);
    expect(setElementAttrs(MINIMAL, 'e2aaaaa', { onclick: 'x()' }).slides).toEqual([]);
    expect(setElementAttrs(MINIMAL, 'e2aaaaa', { 'data-el': 'x' }).slides).toEqual([]);
  });
});

describe('properties panel ops', () => {
  test('setElementsStyle patches every element in one op and reports their slides', () => {
    const r = setElementsStyle(MINIMAL, ['e1aaaaa', 'e3aaaaa', 'nope'], { opacity: '0.5' });
    expect(el(r.html, 'e1aaaaa')!.getAttribute('style')).toBe('opacity:0.5');
    expect(el(r.html, 'e3aaaaa')!.getAttribute('style')).toBe('opacity:0.5');
    expect(r.slides).toEqual(['s1a2b3c', 's2b3c4d']);
    expect(setElementsStyle(MINIMAL, ['nope'], { opacity: '1' }).slides).toEqual([]);
  });

  test('setElementsStyle refuses a value that could leave the declaration', () => {
    expect(setElementsStyle(MINIMAL, ['e1aaaaa'], { color: 'red;position:fixed' }).slides).toEqual([]);
    expect(setElementsStyle(MINIMAL, ['e1aaaaa'], { color: 'red}' }).slides).toEqual([]);
    expect(setElementsStyle(MINIMAL, ['e1aaaaa'], { 'background-image': 'url("a;b.png")' }).slides).toEqual([
      's1a2b3c',
    ]);
  });

  test('setSlideStyle patches the slide section and removes properties', () => {
    const r = setSlideStyle(MINIMAL, 's1a2b3c', { background: '#101010' });
    expect(slideEl(r.html, 's1a2b3c')!.getAttribute('style')).toBe('background:#101010');
    const r2 = setSlideStyle(r.html, 's1a2b3c', { background: null });
    expect(slideEl(r2.html, 's1a2b3c')!.hasAttribute('style')).toBe(false);
    expect(setSlideStyle(MINIMAL, 'nope', { background: 'red' }).slides).toEqual([]);
  });

  test('applyLayout keeps content where slots match and swaps the layout class', () => {
    const layout = `<section class="slide l-title-body">
  <h2 class="ts-heading" data-el="n1aaaaa">Title</h2>
  <p class="ts-body" data-el="n2aaaaa">Add your point</p>
</section>`;
    const r = applyLayout(MINIMAL, 's1a2b3c', layout);
    const slide = slideEl(r.html, 's1a2b3c')!;
    expect(slide.classList.contains('l-title-body')).toBe(true);
    expect(slide.classList.contains('l-title')).toBe(false);
    // The title fills the title slot (same role), restyled as the layout's heading.
    const title = el(r.html, 'e2aaaaa')!;
    expect(title.textContent).toBe('Title');
    expect(title.classList.contains('ts-heading')).toBe(true);
    // The eyebrow has no slot here: it stays.
    expect(el(r.html, 'e1aaaaa')!.textContent).toBe('Q3 review');
    // The body slot was missing: the layout's placeholder is added.
    const ids = [...slide.querySelectorAll(':scope > [data-el]')].map((e) => e.getAttribute('data-el'));
    expect(ids).toHaveLength(3);
    expect(slide.querySelector('.ts-body')!.textContent).toBe('Add your point');
    // Notes stay last.
    expect(slide.lastElementChild!.localName).toBe('aside');
    expect(slide.getAttribute('data-name')).toBe('Cover');
    expect(r.slides).toEqual(['s1a2b3c']);
  });

  test('applyLayout never deletes user content, and new ids are unique', () => {
    const layout = `<section class="slide l-title"><h1 class="ts-title" data-el="e3aaaaa">Title</h1></section>`;
    const r = applyLayout(MINIMAL, 's2b3c4d', layout);
    const slide = slideEl(r.html, 's2b3c4d')!;
    expect(el(r.html, 'e3aaaaa')!.textContent).toBe('Body');
    expect(slide.querySelectorAll('[data-el]')).toHaveLength(2);
    const all = [...parseDeck(r.html).doc.querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'));
    expect(new Set(all).size).toBe(all.length);
    expect(slide.hasAttribute('data-skip')).toBe(true);
  });

  test('applyLayout to the same layout with every slot filled changes nothing', () => {
    const layout = `<section class="slide l-title"><p class="ts-eyebrow" data-el="x1aaaaa">E</p><h1 class="ts-title" data-el="x2aaaaa">T</h1></section>`;
    expect(applyLayout(MINIMAL, 's1a2b3c', layout).slides).toEqual([]);
  });

  test('ensureFontLink adds a font stylesheet once and refuses other hosts', () => {
    const href = 'https://fonts.googleapis.com/css2?family=Lora:wght@400;600&display=swap';
    const r = ensureFontLink(MINIMAL, href);
    const links = parseDeck(r.html).doc.head.querySelectorAll('link[rel="stylesheet"]');
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute('href')).toBe(href);
    expect(ensureFontLink(r.html, href).slides).toEqual([]);
    expect(ensureFontLink(MINIMAL, 'https://evil.test/a.css').slides).toEqual([]);
  });
});

describe('properties panel fix round 1', () => {
  test('isSafeCssValue refuses comments and backslashes', () => {
    expect(isSafeCssValue('rgb(0 0 0 /*)')).toBe(false);
    expect(isSafeCssValue('red */')).toBe(false);
    expect(isSafeCssValue('red\\')).toBe(false);
    expect(isSafeCssValue('"a\\"b"')).toBe(false);
    expect(isSafeCssValue('rgb(0 0 0 / 50%)')).toBe(true);
  });

  test('setTheme refuses a comment, a trailing backslash and a variable that reads itself', () => {
    expect(setTheme(MINIMAL, { '--accent': 'rgb(0 0 0 /*)' }).slides).toEqual([]);
    expect(setTheme(MINIMAL, { '--accent': '#fff\\' }).slides).toEqual([]);
    expect(setTheme(MINIMAL, { '--accent': 'var(--accent)' }).slides).toEqual([]);
    expect(setTheme(MINIMAL, { '--accent': 'var( --accent , red)' }).slides).toEqual([]);
    expect(setTheme(MINIMAL, { '--accent': 'var(--ink)' }).slides.length).toBeGreaterThan(0);
  });

  const titleBody = `<section class="slide l-title-body">
  <h2 class="ts-heading" data-el="n1aaaaa">Title</h2>
  <p class="ts-body" data-el="n2aaaaa">Add your point</p>
</section>`;
  const titleOnly = `<section class="slide l-title"><p class="ts-eyebrow" data-el="x1aaaaa">E</p><h1 class="ts-title" data-el="x2aaaaa">T</h1></section>`;

  test('applyLayout marks the placeholders it adds and drops them, untouched, when a later layout has no slot', () => {
    const r1 = applyLayout(MINIMAL, 's1a2b3c', titleBody);
    const body = slideEl(r1.html, 's1a2b3c')!.querySelector('.ts-body')!;
    expect(body.hasAttribute('data-placeholder')).toBe(true);
    const r2 = applyLayout(r1.html, 's1a2b3c', titleOnly);
    const slide = slideEl(r2.html, 's1a2b3c')!;
    expect(slide.querySelector('.ts-body')).toBeNull();
    expect(slide.classList.contains('l-title')).toBe(true);
    expect(el(r2.html, 'e1aaaaa')!.textContent).toBe('Q3 review');
  });

  test('applyLayout keeps a placeholder the person edited', () => {
    const r1 = applyLayout(MINIMAL, 's1a2b3c', titleBody);
    const edited = r1.html.replace('>Add your point<', '>My point<');
    const r2 = applyLayout(edited, 's1a2b3c', titleOnly);
    const body = slideEl(r2.html, 's1a2b3c')!.querySelector('.ts-body');
    expect(body?.textContent).toBe('My point');
  });
});
