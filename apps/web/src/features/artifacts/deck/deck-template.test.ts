import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { parseDeck, serializeDeck } from './deck-model';
import { BLANK_DECK, DECK_THEME_CSS, isKortixDeck } from './deck-template';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

describe('BLANK_DECK', () => {
  test('is a kortix-deck v1 document with the title and one Title slide', () => {
    const html = BLANK_DECK('Q3 review');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    const deck = parseDeck(html);
    expect(deck.doc.documentElement.getAttribute('data-kortix-deck')).toBe('1');
    expect(deck.doc.documentElement.getAttribute('lang')).toBe('en');
    expect(deck.doc.querySelector('meta[name=viewport]')!.getAttribute('content')).toBe('width=1920');
    expect(deck.title).toBe('Q3 review');
    const slides = deck.slides();
    expect(slides).toHaveLength(1);
    expect(slides[0].layout).toBe('title');
    expect(slides[0].id).toMatch(/^[a-z0-9]{7}$/);
    expect(slides[0].name).toBe('Cover');
    expect(deck.thumbnailId).toBe(slides[0].id);
    const ids = [...deck.slide(slides[0].id)!.querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]{7}$/);
  });

  test('is stable under parse and serialize (ids already present)', () => {
    const html = BLANK_DECK('Deck');
    expect(serializeDeck(parseDeck(html))).toBe(html);
  });

  test('escapes the title', () => {
    const deck = parseDeck(BLANK_DECK('<script>x</script> & "q"'));
    expect(deck.title).toBe('<script>x</script> & "q"');
    expect(deck.doc.querySelector('script')).toBeNull();
  });

  test('a blank title falls back to Untitled deck', () => {
    expect(parseDeck(BLANK_DECK('  ')).title).toBe('Untitled deck');
  });

  test('the cover slide carries only the expected attributes', () => {
    const slide = parseDeck(BLANK_DECK('T')).slideElements()[0];
    expect(slide.getAttributeNames().sort()).toEqual(['class', 'data-name', 'data-slide']);
    expect(slide.className).toBe('slide l-title');
  });

  test('each call has fresh ids', () => {
    expect(parseDeck(BLANK_DECK('A')).slides()[0].id).not.toBe(parseDeck(BLANK_DECK('A')).slides()[0].id);
  });

  test('the theme defines the vars and all eight text styles', () => {
    const theme = parseDeck(BLANK_DECK('T')).theme();
    expect(theme.textStyles.map((s) => s.name).sort()).toEqual(
      ['body', 'caption', 'eyebrow', 'heading', 'quote', 'stat', 'subtitle', 'title'].sort(),
    );
    expect(theme.textStyles.find((s) => s.name === 'stat')!.label).toBe('Stat');
    for (const v of ['--bg', '--ink', '--muted', '--accent', '--font-display', '--font-body']) expect(theme.vars[v]).toBeTruthy();
    expect(theme.vars['--font-body']).toBe('"Inter", ui-sans-serif, system-ui, sans-serif');
    expect(DECK_THEME_CSS).toContain('.slide{position:relative;width:1920px;height:1080px');
    expect(DECK_THEME_CSS).toContain('.slide>.notes{display:none}');
    expect(DECK_THEME_CSS.indexOf('.slide.l-title')).toBeLessThan(DECK_THEME_CSS.indexOf(':root'));
  });
});

describe('isKortixDeck', () => {
  test('true for the marker on <html>', () => {
    expect(isKortixDeck('<!doctype html><html data-kortix-deck="1"><body></body></html>')).toBe(true);
    expect(isKortixDeck(BLANK_DECK('T'))).toBe(true);
  });

  test('true for an unmarked document with a body > section.slide', () => {
    expect(isKortixDeck('<html><body><section class="cover slide"><h1>Hi</h1></section></body></html>')).toBe(true);
  });

  test('false for ordinary HTML, nested slides, and the marker as text', () => {
    expect(isKortixDeck('<html><body><h1>Report</h1></body></html>')).toBe(false);
    expect(isKortixDeck('<html><body><main><section class="slide"></section></main></body></html>')).toBe(false);
    expect(isKortixDeck('<html><body><section class="slides"></section></body></html>')).toBe(false);
    expect(isKortixDeck('<html><body><p>data-kortix-deck</p></body></html>')).toBe(false);
    expect(isKortixDeck('')).toBe(false);
  });
});
