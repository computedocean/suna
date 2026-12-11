import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  appendTableRow,
  cellAt,
  cellOf,
  embedHtml,
  imageHtml,
  nextCell,
  NEUTRAL_POSTER,
  parseVideoUrl,
  SHAPES,
  setImageFit,
  setShapeProps,
  shapeHtml,
  shapeProps,
  TABLE_MAX,
  tableEdit,
  tableHtml,
  tableShape,
  textBoxHtml,
  videoHtml,
} from './deck-insert';
import { duplicateElements, duplicateSlide, elementKind, inlineBox, insertElement, parseDeck } from './deck-model';

let win: Window;
beforeAll(() => {
  win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', {
    value: win.DOMParser,
    configurable: true,
    writable: true,
  });
});

const DECK = `<!doctype html><html data-kortix-deck="1"><head><style id="deck-theme">:root{--accent:#3b5bfd}</style></head><body>
<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1">T</h1><aside class="notes">n</aside></section></body></html>`;

/** Insert markup on the test slide; the new element in the result deck. */
function inserted(markup: string) {
  const r = insertElement(DECK, 's1aaaaa', markup);
  expect(r.elements).toHaveLength(1);
  const deck = parseDeck(r.html);
  return { r, deck, el: deck.element(r.elements![0])! };
}

describe('text box', () => {
  test('a .ts-body box at the slide center, 800 × 120, absolute', () => {
    const { el } = inserted(textBoxHtml('Type here'));
    expect(el.localName).toBe('p');
    expect(el.classList.contains('ts-body')).toBe(true);
    expect(elementKind(el)).toBe('text');
    expect(inlineBox(el)).toEqual({ x: 560, y: 480, w: 800, h: 120, rotate: 0 });
    expect(el.textContent).toBe('Type here');
  });
  test('the text is escaped', () => {
    const { el } = inserted(textBoxHtml('<b>x</b>'));
    expect(el.querySelector('b')).toBeNull();
    expect(el.textContent).toBe('<b>x</b>');
  });
  test('lands before the speaker notes', () => {
    const { deck } = inserted(textBoxHtml('x'));
    expect(deck.slide('s1aaaaa')!.lastElementChild!.localName).toBe('aside');
  });
});

describe('image and video', () => {
  const box = { x: 100, y: 200, w: 640, h: 360, rotate: 0 };
  test('an image element at its box, contained', () => {
    const { el } = inserted(imageHtml({ src: 'assets/ab12cd34-photo.png', box, alt: 'A "photo"' }));
    expect(el.localName).toBe('img');
    expect(elementKind(el)).toBe('image');
    expect(el.getAttribute('src')).toBe('assets/ab12cd34-photo.png');
    expect(el.getAttribute('alt')).toBe('A "photo"');
    expect(inlineBox(el)).toEqual(box);
    expect(el.getAttribute('style')).toContain('object-fit:contain');
  });
  test('an uploaded video: no controls in the deck (Present adds them), poster kept', () => {
    const { el } = inserted(videoHtml({ src: 'assets/v.mp4', poster: 'assets/p.jpg', box }));
    expect(el.localName).toBe('video');
    expect(elementKind(el)).toBe('video');
    expect(el.hasAttribute('controls')).toBe(false);
    expect(el.hasAttribute('autoplay')).toBe(false);
    expect(el.getAttribute('poster')).toBe('assets/p.jpg');
    expect(el.getAttribute('preload')).toBe('metadata');
    expect(inlineBox(el)).toEqual(box);
  });
  test('a video without a poster has no poster attribute', () => {
    const { el } = inserted(videoHtml({ src: 'assets/v.mp4', poster: null, box }));
    expect(el.hasAttribute('poster')).toBe(false);
  });
});

describe('parseVideoUrl', () => {
  test('YouTube watch, short, shorts, embed and nocookie links', () => {
    for (const url of [
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s',
      'youtube.com/watch?feature=x&v=dQw4w9WgXcQ',
      'https://youtu.be/dQw4w9WgXcQ?si=abc',
      'https://m.youtube.com/shorts/dQw4w9WgXcQ',
      'https://www.youtube.com/embed/dQw4w9WgXcQ',
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    ])
      expect(parseVideoUrl(url)).toEqual({
        provider: 'youtube',
        id: 'dQw4w9WgXcQ',
        embed: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
        poster: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        page: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
  });
  test('Vimeo page and player links; the poster comes from oEmbed later', () => {
    for (const url of ['https://vimeo.com/76979871', 'https://player.vimeo.com/video/76979871?h=1'])
      expect(parseVideoUrl(url)).toEqual({
        provider: 'vimeo',
        id: '76979871',
        embed: 'https://player.vimeo.com/video/76979871',
        poster: null,
        page: 'https://vimeo.com/76979871',
      });
  });
  test('anything else is refused', () => {
    for (const url of [
      '',
      'not a url',
      'https://example.com/watch?v=dQw4w9WgXcQ',
      'javascript:alert(1)//youtube.com/watch?v=dQw4w9WgXcQ',
      'https://www.youtube.com/watch?v=short',
      'https://vimeo.com/channels/staff',
      'https://evil.com/youtu.be/dQw4w9WgXcQ',
    ])
      expect(parseVideoUrl(url)).toBeNull();
  });
  test('an embed is a poster image with data-kind=video and data-src', () => {
    const embed = parseVideoUrl('https://youtu.be/dQw4w9WgXcQ')!;
    const { el } = inserted(embedHtml(embed, embed.poster!, { x: 0, y: 0, w: 1152, h: 648, rotate: 0 }));
    expect(el.localName).toBe('img');
    expect(elementKind(el)).toBe('video');
    expect(el.getAttribute('data-src')).toBe('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
    expect(el.getAttribute('src')).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
    expect(el.getAttribute('style')).toContain('object-fit:cover');
  });
  test('the neutral poster is an SVG data URL with a play glyph', () => {
    expect(NEUTRAL_POSTER.startsWith('data:image/svg+xml,')).toBe(true);
    expect(decodeURIComponent(NEUTRAL_POSTER)).toContain('<path');
  });
});

describe('table', () => {
  test('a header row of th and body rows of td, styled from the theme', () => {
    const { el } = inserted(tableHtml(3, 4));
    expect(el.localName).toBe('table');
    expect(elementKind(el)).toBe('table');
    expect(el.querySelectorAll('thead tr th')).toHaveLength(4);
    expect(el.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(el.querySelectorAll('tbody td')).toHaveLength(8);
    expect(el.querySelector('th')!.getAttribute('style')).toContain('var(--accent)');
    expect(el.querySelector('td')!.getAttribute('style')).toContain('var(--font-body)');
    const box = inlineBox(el)!;
    expect(box.w).toBe(1200);
    expect(box.x).toBe(360);
  });
  test('sizes are clamped to 1..8', () => {
    const t = (r: number, c: number) => inserted(tableHtml(r, c)).el;
    expect(t(20, 20).querySelectorAll('tr')).toHaveLength(TABLE_MAX);
    expect(t(0, 0).querySelectorAll('th')).toHaveLength(1);
  });
  test('cellOf, cellAt and tableShape', () => {
    const { el } = inserted(tableHtml(3, 2));
    expect(tableShape(el)).toEqual({ rows: 3, cols: 2 });
    const cell = cellAt(el, { row: 2, col: 1 })!;
    expect(cell.localName).toBe('td');
    expect(cellOf(cell)).toEqual({ row: 2, col: 1 });
    expect(cellOf(cell.parentElement!)).toBeNull();
  });
  test('nextCell walks rows, Tab after the last cell adds a row, ⇧Tab stops at the first', () => {
    const shape = { rows: 2, cols: 3 };
    expect(nextCell(shape, { row: 0, col: 0 }, false)).toEqual({ row: 0, col: 1 });
    expect(nextCell(shape, { row: 0, col: 2 }, false)).toEqual({ row: 1, col: 0 });
    expect(nextCell(shape, { row: 1, col: 2 }, false)).toBe('add-row');
    expect(nextCell(shape, { row: 1, col: 0 }, true)).toEqual({ row: 0, col: 2 });
    expect(nextCell(shape, { row: 0, col: 0 }, true)).toBeNull();
  });
  test('appendTableRow adds an empty body row like the last one', () => {
    const { el } = inserted(tableHtml(2, 3));
    el.querySelector('tbody td')!.textContent = 'filled';
    const row = appendTableRow(el);
    expect(el.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(row.children).toHaveLength(3);
    expect(row.textContent).toBe('');
    expect(row.querySelector('td')!.getAttribute('style')).toContain('var(--font-body)');
  });

  const ops = (rows: number, cols: number) => {
    const { r, el } = inserted(tableHtml(rows, cols));
    const id = el.getAttribute('data-el')!;
    const read = (html: string) => parseDeck(html).element(id)!;
    return { html: r.html, id, read };
  };
  test('insert row above and below, column left and right', () => {
    const { html, id, read } = ops(2, 2);
    const marked = tableEdit(html, id, 'rowBelow', { row: 1, col: 0 });
    expect(marked.slides).toEqual(['s1aaaaa']);
    expect(read(marked.html).querySelectorAll('tbody tr')).toHaveLength(2);
    expect(read(tableEdit(html, id, 'rowAbove', { row: 1, col: 0 }).html).querySelectorAll('tbody tr')).toHaveLength(2);
    // Below the header row: a body row, first in the body.
    const belowHead = read(tableEdit(html, id, 'rowBelow', { row: 0, col: 0 }).html);
    expect(belowHead.querySelectorAll('thead tr')).toHaveLength(1);
    expect(belowHead.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(belowHead.querySelector('tbody tr')!.firstElementChild!.localName).toBe('td');
    const right = read(tableEdit(html, id, 'colRight', { row: 1, col: 0 }).html);
    expect(right.querySelectorAll('th')).toHaveLength(3);
    expect(right.querySelectorAll('tbody tr:first-child td')).toHaveLength(3);
    const left = read(tableEdit(html, id, 'colLeft', { row: 0, col: 0 }).html);
    expect(left.querySelectorAll('th')).toHaveLength(3);
  });
  test('new cells are empty; the others keep their text', () => {
    const { html, id, read } = ops(2, 2);
    const filled = html.replace('<td style', '<td data-x="1" style');
    const t = read(tableEdit(filled, id, 'colLeft', { row: 1, col: 0 }).html);
    const cells = [...t.querySelectorAll('tbody td')];
    expect(cells[0].hasAttribute('data-x')).toBe(false);
    expect(cells[1].getAttribute('data-x')).toBe('1');
  });
  test('delete row and column; the last row or column stays', () => {
    const { html, id, read } = ops(3, 3);
    expect(read(tableEdit(html, id, 'deleteRow', { row: 1, col: 0 }).html).querySelectorAll('tr')).toHaveLength(2);
    expect(read(tableEdit(html, id, 'deleteCol', { row: 1, col: 1 }).html).querySelectorAll('th')).toHaveLength(2);
    const one = ops(1, 1);
    expect(tableEdit(one.html, one.id, 'deleteRow', { row: 0, col: 0 }).slides).toEqual([]);
    expect(tableEdit(one.html, one.id, 'deleteCol', { row: 0, col: 0 }).slides).toEqual([]);
  });
  test('an unknown id or a cell outside the table changes nothing', () => {
    const { html, id } = ops(2, 2);
    expect(tableEdit(html, 'nope', 'rowBelow', { row: 0, col: 0 }).slides).toEqual([]);
    expect(tableEdit(html, id, 'rowBelow', { row: 9, col: 0 }).slides).toEqual([]);
  });
});

describe('shapes', () => {
  test('every shape is an inline svg with data-kind=shape and a data-shape', () => {
    for (const kind of SHAPES) {
      const { el } = inserted(shapeHtml(kind));
      expect(el.localName).toBe('svg');
      expect(elementKind(el)).toBe('shape');
      expect(el.getAttribute('data-shape')).toBe(kind === 'rounded' ? 'rect' : kind);
      expect(inlineBox(el)).not.toBeNull();
    }
  });
  test('rect and ellipse stretch (viewBox, preserveAspectRatio none) and fill with the accent, no stroke', () => {
    for (const kind of ['rect', 'ellipse'] as const) {
      const { el } = inserted(shapeHtml(kind));
      expect(el.getAttribute('viewBox')).toBeTruthy();
      expect(el.getAttribute('preserveAspectRatio')).toBe('none');
      const body = el.firstElementChild!;
      expect(body.getAttribute('style')).toContain('fill:var(--accent)');
      expect(body.getAttribute('style')).toContain('stroke:none');
    }
  });
  test('a rounded rectangle keeps round corners at any size', () => {
    const { el } = inserted(shapeHtml('rounded'));
    const rect = el.querySelector('rect')!;
    expect(rect.getAttribute('width')).toBe('100%');
    expect(Number(rect.getAttribute('rx'))).toBeGreaterThan(0);
    expect(el.getAttribute('data-radius')).toBe(rect.getAttribute('rx'));
  });
  test('line and arrow: a 4px accent stroke that does not scale', () => {
    for (const kind of ['line', 'arrow'] as const) {
      const { el } = inserted(shapeHtml(kind));
      const line = el.querySelector('line')!;
      expect(line.getAttribute('style')).toContain('stroke:var(--accent)');
      expect(line.getAttribute('style')).toContain('stroke-width:4px');
    }
    const arrow = inserted(shapeHtml('arrow')).el;
    expect(arrow.querySelector('marker')).toBeTruthy();
    const ref = arrow.querySelector('line')!.getAttribute('marker-end')!;
    expect(ref).toBe(`url(#${arrow.querySelector('marker')!.getAttribute('id')})`);
  });
  test('two arrows get different marker ids', () => {
    const a = shapeHtml('arrow');
    const b = shapeHtml('arrow');
    const id = (s: string) => s.match(/<marker id="([^"]+)"/)![1];
    expect(id(a)).not.toBe(id(b));
  });
});

describe('fix round 1', () => {
  test('header cells name their column (scope="col")', () => {
    const { el } = inserted(tableHtml(2, 3));
    for (const th of el.querySelectorAll('th')) expect(th.getAttribute('scope')).toBe('col');
  });
  test('the box grows and shrinks with the rows, so the selection follows the table', () => {
    const { r, el } = inserted(tableHtml(2, 2));
    const id = el.getAttribute('data-el')!;
    const h0 = inlineBox(el)!.h;
    const grown = tableEdit(r.html, id, 'rowBelow', { row: 1, col: 0 });
    expect(inlineBox(parseDeck(grown.html).element(id)!)!.h).toBe(Math.round((h0 * 3) / 2));
    const shrunk = tableEdit(grown.html, id, 'deleteRow', { row: 2, col: 0 });
    expect(inlineBox(parseDeck(shrunk.html).element(id)!)!.h).toBe(h0);
  });
  test('appendTableRow grows the box by one row', () => {
    const { el } = inserted(tableHtml(2, 2));
    const h0 = inlineBox(el)!.h;
    appendTableRow(el);
    expect(inlineBox(el)!.h).toBe(Math.round((h0 * 3) / 2));
  });
  test('a duplicated arrow, or a slide with one, has its own marker id', () => {
    const { r, el } = inserted(shapeHtml('arrow'));
    const id = el.getAttribute('data-el')!;
    const markerOf = (e: Element) => e.querySelector('marker')!.id;
    const refOf = (e: Element) => e.querySelector('line')!.getAttribute('marker-end');
    const dup = duplicateElements(r.html, [id], 20);
    const copy = parseDeck(dup.html).element(dup.elements![0])!;
    expect(markerOf(copy)).not.toBe(markerOf(el));
    expect(refOf(copy)).toBe(`url(#${markerOf(copy)})`);
    const ds = duplicateSlide(r.html, 's1aaaaa');
    const ids = [...parseDeck(ds.html).doc.querySelectorAll('marker')].map((m) => m.id);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('shape properties', () => {
  test('setShapeProps writes fill, stroke and width on the drawn part, not the wrapper', () => {
    const { r, el } = inserted(shapeHtml('rect'));
    const id = el.getAttribute('data-el')!;
    const next = setShapeProps(r.html, id, { fill: '#ff0000', stroke: 'var(--ink)', strokeWidth: 6 });
    const svg = parseDeck(next.html).element(id)!;
    const rect = svg.querySelector('rect')!;
    expect(rect.getAttribute('style')).toContain('fill:#ff0000');
    expect(rect.getAttribute('style')).toContain('stroke:var(--ink)');
    expect(rect.getAttribute('style')).toContain('stroke-width:6px');
    expect(rect.getAttribute('style')).toContain('vector-effect:non-scaling-stroke');
    expect(svg.getAttribute('style')).toBe(el.getAttribute('style'));
    expect(shapeProps(svg)).toEqual({ fill: '#ff0000', stroke: 'var(--ink)', strokeWidth: 6, radius: null });
  });

  test('fill none, and a rounded rectangle radius in rx and data-radius', () => {
    const { r, el } = inserted(shapeHtml('rounded'));
    const id = el.getAttribute('data-el')!;
    const next = setShapeProps(r.html, id, { fill: 'none', radius: 12 });
    const svg = parseDeck(next.html).element(id)!;
    expect(svg.querySelector('rect')!.getAttribute('rx')).toBe('12');
    expect(svg.getAttribute('data-radius')).toBe('12');
    expect(shapeProps(svg)!.fill).toBe('none');
    expect(shapeProps(svg)!.radius).toBe(12);
  });

  test('a line or arrow stroke color also colors the arrowhead', () => {
    const { r, el } = inserted(shapeHtml('arrow'));
    const id = el.getAttribute('data-el')!;
    const svg = parseDeck(setShapeProps(r.html, id, { stroke: '#00ff00' }).html).element(id)!;
    expect(svg.querySelector('line')!.getAttribute('style')).toContain('stroke:#00ff00');
    expect(svg.querySelector('marker path')!.getAttribute('style')).toBe('fill:#00ff00');
  });

  test('refuses a value that could leave the declaration', () => {
    const { r, el } = inserted(shapeHtml('rect'));
    expect(setShapeProps(r.html, el.getAttribute('data-el')!, { fill: 'red;x:y' }).slides).toEqual([]);
  });
});

describe('image fit', () => {
  test('object-fit on an img element', () => {
    const { r, el } = inserted(imageHtml({ src: 'assets/a.png', box: { x: 0, y: 0, w: 10, h: 10, rotate: 0 }, alt: '' }));
    const id = el.getAttribute('data-el')!;
    const next = parseDeck(setImageFit(r.html, id, 'contain').html).element(id)!;
    expect(next.getAttribute('style')).toContain('object-fit:contain');
  });

  test('object-fit on the img inside a frame', () => {
    const r = insertElement(DECK, 's1aaaaa', '<div class="media" data-kind="image"><img src="assets/a.png" alt=""></div>');
    const id = r.elements![0];
    const frame = parseDeck(setImageFit(r.html, id, 'fill').html).element(id)!;
    expect(frame.querySelector('img')!.getAttribute('style')).toBe('object-fit:fill');
    expect(frame.hasAttribute('style')).toBe(false);
  });
});
