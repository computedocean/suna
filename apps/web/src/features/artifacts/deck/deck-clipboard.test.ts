import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  CLIPBOARD_ATTR,
  decodeElements,
  decodeSlides,
  ELEMENTS_ATTR,
  encodeElements,
  encodeSlides,
  slideTitle,
} from './deck-clipboard';
import { parseDeck, pasteSlides } from './deck-model';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const A = `<section class="slide l-title" data-slide="s1a2b3c" data-name="Cover"><h1 class="ts-title" data-el="e1aaaaa">Q3 &amp; "Q4"</h1><aside class="notes">Say hi</aside></section>`;
const B = `<section class="slide l-bullets" data-slide="s2b3c4d"><h2 class="ts-heading" data-el="e2aaaaa">Plan</h2><ul data-el="e3aaaaa"><li>One</li></ul></section>`;

const doc = (html: string) => new DOMParser().parseFromString(html, 'text/html');

describe('slideTitle', () => {
  test('the slide name first, then the first heading, then the first text', () => {
    expect(slideTitle(doc(A).querySelector('section')!)).toBe('Cover');
    expect(slideTitle(doc(B).querySelector('section')!)).toBe('Plan');
    expect(slideTitle(doc('<section class="slide"><p>  Only   text </p></section>').querySelector('section')!)).toBe(
      'Only text',
    );
    expect(slideTitle(doc('<section class="slide"></section>').querySelector('section')!)).toBe('');
  });
});

describe('encodeSlides', () => {
  const out = encodeSlides([
    { html: A, title: 'Cover' },
    { html: B, title: 'Plan <b>' },
  ]);

  test('text/plain is the titles, one per line', () => {
    expect(out.text).toBe('Cover\nPlan <b>');
  });

  test('text/html shows the titles and carries the slides in the marker attribute', () => {
    const root = doc(out.html).querySelector(`[${CLIPBOARD_ATTR}]`)!;
    expect(root).not.toBeNull();
    expect([...root.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['Cover', 'Plan <b>']);
    // No slide markup is visible to a rich-text target: only the titles are elements.
    expect(root.querySelector('section')).toBeNull();
    expect(root.querySelector('b')).toBeNull();
  });
});

describe('decodeSlides', () => {
  test('round-trips the slide markup with fresh ids', () => {
    const { html } = encodeSlides([
      { html: A, title: 'Cover' },
      { html: B, title: 'Plan' },
    ]);
    const slides = decodeSlides(html)!;
    expect(slides).toHaveLength(2);
    const first = doc(slides[0]).querySelector('section')!;
    expect(first.hasAttribute('data-slide')).toBe(false);
    expect(first.getAttribute('data-name')).toBe('Cover');
    expect(first.querySelector('h1')!.textContent).toBe('Q3 & "Q4"');
    expect(first.querySelector('aside.notes')!.textContent).toBe('Say hi');
    const el = first.querySelector('[data-el]')!.getAttribute('data-el')!;
    expect(el).not.toBe('e1aaaaa');
    expect(el).toMatch(/^[a-z0-9]{7}$/);
    expect(doc(slides[1]).querySelector('ul')!.getAttribute('data-el')).not.toBe('e3aaaaa');
  });

  test('survives the wrapper a browser adds on copy', () => {
    const { html } = encodeSlides([{ html: B, title: 'Plan' }]);
    const wrapped = `<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`;
    expect(decodeSlides(wrapped)).toHaveLength(1);
  });

  test('null for HTML without the marker, a broken payload, or no slides', () => {
    expect(decodeSlides('<p>Plain</p>')).toBeNull();
    expect(decodeSlides(`<div ${CLIPBOARD_ATTR}="not json"></div>`)).toBeNull();
    expect(decodeSlides(`<div ${CLIPBOARD_ATTR}='{"v":1,"slides":["<p>x</p>"]}'></div>`)).toBeNull();
    expect(decodeSlides(`<div ${CLIPBOARD_ATTR}='{"v":2,"slides":[]}'></div>`)).toBeNull();
  });

  test('drops <style> and <link> inside a pasted slide', () => {
    const css = `<section class="slide"><style>body{display:none}</style><link rel="stylesheet" href="https://x.test/a.css"><h1 data-el="e9aaaaa">Hi</h1></section>`;
    const out = decodeSlides(encodeSlides([{ html: css, title: 'Hi' }]).html)!;
    expect(out[0]).not.toContain('<style');
    expect(out[0]).not.toContain('<link');
    expect(out[0]).toContain('>Hi</h1>');
  });

  test('pasting the decoded slides into the source deck gives every slide and element a new id', () => {
    const deck = `<!doctype html><html data-kortix-deck="1"><head><style id="deck-theme">.slide{}</style></head><body>${A}${B}</body></html>`;
    const slides = decodeSlides(encodeSlides([{ html: A, title: 'Cover' }]).html)!;
    const r = pasteSlides(deck, slides, 's2b3c4d');
    const ids = parseDeck(r.html).slides().map((s) => s.id);
    expect(ids).toHaveLength(3);
    expect(ids[2]).not.toBe('s1a2b3c');
    expect(r.slides).toEqual([ids[2]]);
  });

  test('scripts in a payload do not survive the paste', () => {
    const evil = `<section class="slide"><p data-el="eaaaaaa" onclick="x()">Hi</p><script>alert(1)</script></section>`;
    const slides = decodeSlides(encodeSlides([{ html: evil, title: 'Hi' }]).html)!;
    const deck = `<!doctype html><html><head></head><body>${B}</body></html>`;
    const out = pasteSlides(deck, slides, null).html;
    expect(out).not.toContain('<script');
    expect(out).not.toContain('onclick');
  });
});

describe('element clipboard', () => {
  const P = '<p data-el="e1aaaaa" style="position:absolute;left:10px;top:20px;width:100px;height:40px">Hello &amp; bye</p>';
  const IMG = '<img data-el="e2aaaaa" src="assets/a.png" alt="A">';

  test('encodes the elements under its own marker, with their text as plain text', () => {
    const data = encodeElements([P, IMG], 's1a2b3c');
    expect(data.html).toContain(ELEMENTS_ATTR);
    expect(data.html).not.toContain(CLIPBOARD_ATTR);
    expect(data.text).toBe('Hello & bye');
    expect(decodeSlides(data.html)).toBeNull();
  });

  test('decodes to the element markup and the source slide; slides are not elements', () => {
    const decoded = decodeElements(encodeElements([P, IMG], 's1a2b3c').html);
    expect(decoded?.slide).toBe('s1a2b3c');
    expect(decoded?.elements).toHaveLength(2);
    expect(decoded?.elements[0]).toContain('Hello');
    expect(decodeElements(encodeSlides([{ html: A, title: 'Cover' }]).html)).toBeNull();
    expect(decodeElements('<p>plain</p>')).toBeNull();
  });

  test('decode drops style sheets, scripts and handlers inside the elements', () => {
    const bad = '<div data-el="e3aaaaa" onclick="x()"><style>body{}</style><script>bad()</script><p>ok</p></div>';
    const decoded = decodeElements(encodeElements([bad], null).html)!;
    expect(decoded.elements[0]).not.toContain('<style');
    expect(decoded.elements[0]).not.toContain('<script');
    expect(decoded.elements[0]).not.toContain('onclick');
  });
});
