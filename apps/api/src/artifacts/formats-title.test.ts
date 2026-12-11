import { expect, test } from 'bun:test';
import { htmlTitle, withHtmlTitle } from './formats';

test('htmlTitle decodes the five entities a title escapes', () => {
  expect(htmlTitle('<title>R&amp;D &lt;Q3&gt; &quot;plan&quot; &#39;26</title>')).toBe('R&D <Q3> "plan" \'26');
  expect(htmlTitle('<title>  Board update </title>')).toBe('Board update');
  expect(htmlTitle('<html><head></head></html>')).toBeNull();
});

test('withHtmlTitle replaces the title text, escaped, and keeps every other byte', () => {
  const src = '<!doctype html>\n<html><head>\n  <meta charset="utf-8">\n  <title>Old</title>\n  <style>p{}</style>\n</head><body><p>x</p></body></html>\n';
  const out = withHtmlTitle(src, 'R&D <Q3> "plan"');
  expect(out).toBe(src.replace('<title>Old</title>', '<title>R&amp;D &lt;Q3&gt; "plan"</title>'));
  expect(htmlTitle(out!)).toBe('R&D <Q3> "plan"');
});

test('withHtmlTitle adds a title to a head without one, and is null when nothing changes or there is no head', () => {
  expect(withHtmlTitle('<html><head><meta charset="utf-8"></head><body></body></html>', 'Deck')).toBe(
    '<html><head><title>Deck</title><meta charset="utf-8"></head><body></body></html>',
  );
  expect(withHtmlTitle('<html><head><title>Deck</title></head></html>', 'Deck')).toBeNull();
  expect(withHtmlTitle('<html><head><title>R&amp;D</title></head></html>', 'R&D')).toBeNull();
  expect(withHtmlTitle('<p>no head</p>', 'Deck')).toBeNull();
  expect(withHtmlTitle('<html><head><title>Deck</title></head></html>', '   ')).toBeNull();
});

test('quotes stay as typed: the title escapes only & < >, as a browser serializes text', () => {
  const src = '<html><head><title>Old</title></head><body></body></html>';
  expect(withHtmlTitle(src, `Q3 "final" & Jay's`)).toBe(`<html><head><title>Q3 "final" &amp; Jay's</title></head><body></body></html>`);
});

test('only the head title counts: an inline SVG <title> in the body is neither read nor written', () => {
  const svg = '<body><svg><title>Chart</title></svg></body>';
  expect(htmlTitle(`<html><head></head>${svg}</html>`)).toBeNull();
  expect(withHtmlTitle(`<html><head><meta charset="utf-8"></head>${svg}</html>`, 'Deck')).toBe(
    `<html><head><title>Deck</title><meta charset="utf-8"></head>${svg}</html>`,
  );
  expect(withHtmlTitle(`<html><head><title>Old</title></head>${svg}</html>`, 'Deck')).toBe(`<html><head><title>Deck</title></head>${svg}</html>`);
});
