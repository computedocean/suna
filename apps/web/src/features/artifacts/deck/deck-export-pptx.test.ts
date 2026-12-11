import { describe, expect, test } from 'bun:test';
import JSZip from 'jszip';
import PptxGenJS from 'pptxgenjs';

import {
  PX_PER_IN,
  cssColor,
  deckToPptxPlan,
  fontFace,
  pxToIn,
  pxToPt,
  textRuns,
  writePptx,
  type MeasuredDeck,
  type MeasuredParagraph,
  type MeasuredRun,
  type MeasuredShape,
  type MeasuredText,
  type PlanRun,
  type MeasuredSlide,
} from './deck-export-pptx';

const run = (text: string, over: Partial<MeasuredRun> = {}): MeasuredRun => ({
  text,
  font: '"Inter", sans-serif',
  size: 32,
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  color: 'rgb(20, 22, 31)',
  letterSpacing: 0,
  ...over,
});

const para = (runs: MeasuredRun[], over: Partial<MeasuredParagraph> = {}): MeasuredParagraph => ({
  runs,
  align: 'left',
  lineHeight: 46.4,
  spaceBefore: 0,
  spaceAfter: 0,
  level: 0,
  ...over,
});

const slide = (over: Partial<MeasuredSlide> = {}): MeasuredSlide => ({
  id: 's1aaaaa',
  skip: false,
  notes: '',
  background: { color: 'rgb(255, 255, 255)' },
  elements: [],
  ...over,
});

const box = { x: 144, y: 72, w: 1440, h: 288, rotate: 0 };

describe('units', () => {
  test('a 1920px slide is 13.333 in wide and 1080px is 7.5 in', () => {
    expect(PX_PER_IN).toBe(144);
    expect(pxToIn(1920)).toBeCloseTo(13.3333, 4);
    expect(pxToIn(1080)).toBe(7.5);
  });
  test('1px is 0.5pt: a 96px title is 48pt', () => {
    expect(pxToPt(1)).toBe(0.5);
    expect(pxToPt(96)).toBe(48);
    expect(pxToPt(22)).toBe(11);
  });
});

describe('cssColor', () => {
  test('hex forms', () => {
    expect(cssColor('#3b5bfd')).toEqual({ hex: '3B5BFD', transparency: 0 });
    expect(cssColor('#fff')).toEqual({ hex: 'FFFFFF', transparency: 0 });
    expect(cssColor('#00000080')).toEqual({ hex: '000000', transparency: 50 });
  });
  test('rgb() and rgba(), comma and space syntax', () => {
    expect(cssColor('rgb(20, 22, 31)')).toEqual({ hex: '14161F', transparency: 0 });
    expect(cssColor('rgba(255, 0, 0, 0.25)')).toEqual({ hex: 'FF0000', transparency: 75 });
    expect(cssColor('rgb(0 128 255 / 40%)')).toEqual({ hex: '0080FF', transparency: 60 });
  });
  test('opacity multiplies the alpha', () => {
    expect(cssColor('rgba(0, 0, 0, 0.5)', 0.5)).toEqual({ hex: '000000', transparency: 75 });
  });
  test('transparent and unresolved values give null', () => {
    expect(cssColor('transparent')).toBeNull();
    expect(cssColor('rgba(0, 0, 0, 0)')).toBeNull();
    expect(cssColor('var(--accent)')).toBeNull();
    expect(cssColor('oklch(0.6 0.2 250)')).toBeNull();
    expect(cssColor('')).toBeNull();
  });
});

describe('fontFace', () => {
  test('the first family, unquoted', () => {
    expect(fontFace('"Space Grotesk", "Inter", sans-serif')).toBe('Space Grotesk');
    expect(fontFace("'Fraunces',serif")).toBe('Fraunces');
  });
  test('a generic family maps to an installed face', () => {
    expect(fontFace('sans-serif')).toBe('Arial');
    expect(fontFace('serif')).toBe('Georgia');
    expect(fontFace('ui-monospace, monospace')).toBe('Courier New');
  });
});

describe('textRuns', () => {
  test('mixed runs keep their own size, weight, color and link', () => {
    const runs = textRuns([
      para([
        run('Revenue grew '),
        run('42%', { bold: true, color: 'rgb(59, 91, 253)', size: 40 }),
        run(' in Q3', { italic: true, underline: true, link: 'https://example.com/q3' }),
      ]),
    ]);
    expect(runs.map((r) => r.text)).toEqual(['Revenue grew ', '42%', ' in Q3']);
    expect(runs[0].options).toMatchObject({ fontSize: 16, bold: false, color: '14161F', fontFace: 'Inter' });
    expect(runs[1].options).toMatchObject({ fontSize: 20, bold: true, color: '3B5BFD' });
    expect(runs[2].options).toMatchObject({
      italic: true,
      underline: { style: 'sng' },
      hyperlink: { url: 'https://example.com/q3' },
    });
  });
  test('adjacent runs with the same style merge; empty runs drop', () => {
    const runs = textRuns([para([run('Hello'), run(''), run(', world')])]);
    expect(runs.map((r) => r.text)).toEqual(['Hello, world']);
  });
  test('paragraphs end with breakLine except the last, and carry paragraph props', () => {
    const runs = textRuns([
      para([run('One')], { align: 'center', lineHeight: 60, spaceAfter: 20 }),
      para([run('Two'), run(' more', { bold: true })], { bullet: 'bullet', level: 1 }),
      para([run('Three')], { bullet: 'number' }),
    ]);
    expect(runs.map((r) => [r.text, !!r.options.breakLine])).toEqual([
      ['One', true],
      ['Two', false],
      [' more', true],
      ['Three', false],
    ]);
    expect(runs[0].options).toMatchObject({ align: 'center', lineSpacing: 30, paraSpaceAfter: 10 });
    expect(runs[1].options).toMatchObject({ bullet: true, indentLevel: 1 });
    expect(runs[3].options).toMatchObject({ bullet: { type: 'number' } });
  });
  test('a list keeps its indent: the bullet hangs one indent left of the text', () => {
    const runs = textRuns([
      para([run('One')], { bullet: 'bullet', indent: 40 }),
      para([run('Two')], { bullet: 'number', indent: 40, level: 1 }),
    ]);
    expect(runs[0].options.bullet).toEqual({ indent: 20 });
    expect(runs[1].options.bullet).toEqual({ type: 'number', indent: 20 });
    expect(runs[1].options.indentLevel).toBe(1);
  });
  test('an unsafe link is dropped; letter spacing is in points', () => {
    const [r] = textRuns([para([run('x', { link: 'javascript:alert(1)', letterSpacing: 4 })])]);
    expect(r.options.hyperlink).toBeUndefined();
    expect(r.options.charSpacing).toBe(2);
  });
  test('a run color that did not resolve is left out, never written as var()', () => {
    const [r] = textRuns([para([run('x', { color: 'var(--ink)' })])]);
    expect(r.options.color).toBeUndefined();
  });
});

describe('deckToPptxPlan', () => {
  test('an in-deck link points at the slide it names, counted without skipped slides; a link to a skipped slide drops', () => {
    const text = (link: string): MeasuredText => ({
      kind: 'text', id: 'e1aaaaa', box, z: 0, order: 0, opacity: 1,
      paragraphs: [para([run('go', { link })])], padding: { t: 0, r: 0, b: 0, l: 0 }, valign: 'top', singleLine: true,
    });
    const plan = deckToPptxPlan({
      title: 'T',
      slides: [
        slide({ id: 's1aaaaa', elements: [text('#slide-s3aaaaa'), { ...text('#slide-s2aaaaa'), order: 1 }, { ...text('https://example.com/a'), order: 2 }] }),
        slide({ id: 's2aaaaa', skip: true }),
        slide({ id: 's3aaaaa' }),
      ],
    });
    const links = plan.slides[0].items.map((i) => (i as { runs: PlanRun[] }).runs[0].options.hyperlink);
    expect(links).toEqual([{ slide: 2 }, undefined, { url: 'https://example.com/a' }]);
  });

  const deck = (slides: MeasuredSlide[]): MeasuredDeck => ({ title: 'Q3 review', slides });

  test('skipped slides are left out; the title is kept', () => {
    const plan = deckToPptxPlan(deck([slide({ id: 'a' }), slide({ id: 'b', skip: true }), slide({ id: 'c' })]));
    expect(plan.title).toBe('Q3 review');
    expect(plan.slides.map((s) => s.id)).toEqual(['a', 'c']);
  });

  test('notes go on every slide that has them', () => {
    const plan = deckToPptxPlan(deck([slide({ notes: 'First\nsecond line' }), slide({ id: 'b', notes: '' })]));
    expect(plan.slides[0].notes).toBe('First\nsecond line');
    expect(plan.slides[1].notes).toBe('');
  });

  test('background: a color, or an image', () => {
    const plan = deckToPptxPlan(
      deck([
        slide({ background: { color: 'rgb(16, 18, 26)' } }),
        slide({ id: 'b', background: { color: 'rgb(255, 255, 255)', image: 'data:image/png;base64,AAAA' } }),
      ]),
    );
    expect(plan.slides[0].background).toEqual({ color: '10121A' });
    expect(plan.slides[1].background).toEqual({ data: 'data:image/png;base64,AAAA' });
  });

  test('a text box: inches, rotation, margins in points as [left, right, bottom, top]', () => {
    const plan = deckToPptxPlan(
      deck([
        slide({
          elements: [
            {
              kind: 'text',
              id: 'e1',
              box: { ...box, rotate: 12 },
              z: 0,
              order: 0,
              opacity: 1,
              paragraphs: [para([run('Title', { size: 96 })])],
              padding: { t: 10, r: 20, b: 30, l: 40 },
              valign: 'top',
              singleLine: true,
              fill: 'rgba(59, 91, 253, 0.5)',
            },
          ],
        }),
      ]),
    );
    const [item] = plan.slides[0].items;
    expect(item.type).toBe('text');
    if (item.type !== 'text') throw new Error();
    expect(item.options).toMatchObject({
      x: 1,
      y: 0.5,
      w: 10,
      h: 2,
      rotate: 12,
      margin: [20, 10, 15, 5],
      valign: 'top',
      wrap: false,
      fill: { color: '3B5BFD', transparency: 50 },
    });
    expect(item.runs[0].options.fontSize).toBe(48);
  });

  test('z-order: items are added by z, then document order', () => {
    const img = (id: string, z: number, order: number) => ({
      kind: 'image' as const,
      id,
      box,
      z,
      order,
      opacity: 1,
      src: 'data:image/png;base64,AAAA',
      natural: { w: 100, h: 100 },
      fit: 'fill' as const,
    });
    const plan = deckToPptxPlan(deck([slide({ elements: [img('a', 0, 0), img('b', 5, 1), img('c', 0, 2), img('d', -1, 3)] })]));
    expect(plan.slides[0].items.map((i) => i.id)).toEqual(['d', 'a', 'c', 'b']);
  });

  test('images: native pictures, cover crops, contain fits inside the box, opacity is transparency', () => {
    const base = { kind: 'image' as const, z: 0, order: 0, src: 'data:image/jpeg;base64,AAAA', natural: { w: 400, h: 200 } };
    const plan = deckToPptxPlan(
      deck([
        slide({
          elements: [
            { ...base, id: 'cover', box: { x: 0, y: 0, w: 288, h: 288, rotate: 0 }, opacity: 0.6, fit: 'cover' },
            { ...base, id: 'contain', box: { x: 0, y: 0, w: 288, h: 288, rotate: 30 }, opacity: 1, fit: 'contain', order: 1 },
          ],
        }),
      ]),
    );
    const [cover, contain] = plan.slides[0].items;
    if (cover.type !== 'image' || contain.type !== 'image') throw new Error();
    expect(cover.options).toMatchObject({ x: 0, y: 0, w: 2, h: 1, sizing: { type: 'cover', w: 2, h: 2 }, transparency: 40 });
    expect(contain.options).toMatchObject({ x: 0, y: 0.5, w: 2, h: 1, rotate: 30 });
    expect(contain.options.sizing).toBeUndefined();
  });

  test('shapes: native rect, rounded rect, ellipse, line with an arrow head', () => {
    const shape = (id: string, over: Pick<MeasuredShape, 'shape'> & Partial<MeasuredShape>): MeasuredShape => ({
      kind: 'shape' as const,
      id,
      box,
      z: 0,
      order: 0,
      opacity: 1,
      fill: 'rgb(59, 91, 253)',
      ...over,
    });
    const plan = deckToPptxPlan(
      deck([
        slide({
          elements: [
            shape('r', { shape: 'rect' }),
            shape('rr', { shape: 'rect', radius: 36 }),
            shape('o', { shape: 'ellipse', stroke: { color: 'rgb(0, 0, 0)', width: 4 } }),
            shape('l', { shape: 'arrow', fill: undefined, stroke: { color: 'rgb(59, 91, 253)', width: 4 } }),
          ],
        }),
      ]),
    );
    const items = plan.slides[0].items;
    if (items.some((i) => i.type !== 'shape')) throw new Error();
    const [r, rr, o, l] = items as Extract<(typeof items)[number], { type: 'shape' }>[];
    expect(r.shape).toBe('rect');
    expect(r.options.fill).toEqual({ color: '3B5BFD', transparency: 0 });
    expect(rr.shape).toBe('roundRect');
    expect(rr.options.rectRadius).toBe(0.25);
    expect(o.shape).toBe('ellipse');
    expect(o.options.line).toEqual({ color: '000000', width: 2, transparency: 0 });
    expect(l.shape).toBe('line');
    // A line runs through the middle of its box.
    expect(l.options).toMatchObject({ x: 1, y: 1.5, w: 10, h: 0, line: { color: '3B5BFD', width: 2, endArrowType: 'triangle' } });
  });

  test('tables: native cells with runs, fills, borders, column widths and spans', () => {
    const cell = (text: string, over: object = {}) => ({
      paragraphs: [para([run(text, { size: 24 })])],
      colspan: 1,
      rowspan: 1,
      padding: { t: 12, r: 16, b: 12, l: 16 },
      valign: 'middle' as const,
      borders: [
        { width: 2, color: 'rgb(0, 0, 0)' },
        null,
        { width: 2, color: 'rgb(0, 0, 0)' },
        null,
      ] as const,
      ...over,
    });
    const plan = deckToPptxPlan(
      deck([
        slide({
          elements: [
            {
              kind: 'table',
              id: 't',
              box,
              z: 0,
              order: 0,
              opacity: 1,
              colWidths: [720, 720],
              rows: [
                { height: 72, cells: [cell('Head', { fill: 'rgb(59, 91, 253)', colspan: 2 })] },
                { height: 72, cells: [cell('A'), cell('B')] },
              ],
            },
          ],
        }),
      ]),
    );
    const [t] = plan.slides[0].items;
    if (t.type !== 'table') throw new Error();
    expect(t.options).toMatchObject({ x: 1, y: 0.5, w: 10, colW: [5, 5], rowH: [0.5, 0.5] });
    expect(t.rows[0][0].options).toMatchObject({
      colspan: 2,
      fill: { color: '3B5BFD' },
      valign: 'middle',
      margin: [0.0833, 0.1111, 0.0833, 0.1111],
      border: [
        { type: 'solid', pt: 1, color: '000000' },
        { type: 'none' },
        { type: 'solid', pt: 1, color: '000000' },
        { type: 'none' },
      ],
    });
    expect(t.rows[0][0].text).toEqual([expect.objectContaining({ text: 'Head', options: expect.objectContaining({ fontSize: 12 }) })]);
    expect(t.rows[1].map((c) => c.text[0].text)).toEqual(['A', 'B']);
  });

  test('a snapshot is a picture in the element box', () => {
    const plan = deckToPptxPlan(
      deck([slide({ elements: [{ kind: 'snapshot', id: 'c', box: { ...box, rotate: -5 }, z: 0, order: 0, opacity: 1, src: 'data:image/png;base64,AAAA' }] })]),
    );
    expect(plan.slides[0].items[0]).toMatchObject({ type: 'image', options: { x: 1, y: 0.5, w: 10, h: 2, rotate: -5 } });
  });
});

describe('writePptx', () => {
  test('writes a pptx whose XML holds native text, table, picture, shape and notes', async () => {
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const plan = deckToPptxPlan({
      title: 'Synthetic deck',
      slides: [
        slide({
          notes: 'Say hello',
          elements: [
            {
              kind: 'text',
              id: 't',
              box,
              z: 0,
              order: 0,
              opacity: 1,
              paragraphs: [para([run('Hello '), run('bold', { bold: true, color: 'rgb(59, 91, 253)' })])],
              padding: { t: 0, r: 0, b: 0, l: 0 },
              valign: 'top',
              singleLine: false,
            },
            { kind: 'image', id: 'i', box, z: 0, order: 1, opacity: 1, src: png, natural: { w: 1, h: 1 }, fit: 'fill' },
            { kind: 'shape', id: 's', box, z: 0, order: 2, opacity: 1, shape: 'ellipse', fill: 'rgb(255, 0, 0)' },
            {
              kind: 'table',
              id: 'tb',
              box,
              z: 0,
              order: 3,
              opacity: 1,
              colWidths: [1440],
              rows: [{ height: 72, cells: [{ paragraphs: [para([run('Cell')])], colspan: 1, rowspan: 1, padding: { t: 0, r: 0, b: 0, l: 0 }, valign: 'top', borders: [null, null, null, null] }] }],
            },
          ],
        }),
        slide({ id: 'skipped', skip: true, notes: 'hidden' }),
        slide({ id: 'bg', background: { image: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAA' } }),
      ],
    });
    const pres = writePptx(plan, PptxGenJS);
    const bytes = (await pres.write({ outputType: 'uint8array' })) as Uint8Array;
    const zip = await JSZip.loadAsync(bytes);
    const slides = Object.keys(zip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f));
    expect(slides).toHaveLength(2);
    // A JPEG background is stored as .jpeg, so its part type matches its bytes.
    expect(Object.keys(zip.files).filter((f) => f.startsWith('ppt/media/'))).toContainEqual(expect.stringMatching(/slide-2-image-1\.jpeg$/i));
    const xml = await zip.file('ppt/slides/slide1.xml')!.async('string');
    expect(xml).toContain('<a:t>Hello </a:t>');
    expect(xml).toContain('b="1"');
    expect(xml).toContain('3B5BFD');
    expect(xml).toContain('sz="1600"');
    expect(xml).toContain('<a:tbl>');
    expect(xml).toContain('<p:pic>');
    expect(xml).toContain('prst="ellipse"');
    expect(xml).not.toContain('var(');
    const notes = await zip.file('ppt/notesSlides/notesSlide1.xml')!.async('string');
    expect(notes).toContain('Say hello');
    const core = await zip.file('docProps/core.xml')!.async('string');
    expect(core).toContain('Synthetic deck');
  });
});
