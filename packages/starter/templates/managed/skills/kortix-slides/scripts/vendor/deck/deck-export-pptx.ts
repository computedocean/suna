/**
 * A measured deck (`deck-measure.ts`) as a PowerPoint file. Framework-free: no React and no DOM,
 * so the same mapping can run wherever the measurements come from (the editor in a browser tab,
 * or a headless browser driven by the `kortix-slides` deck tool).
 *
 * Units: the slide is 1920 × 1080 px and the pptx is 16:9 at 13.333 × 7.5 in, so 1 px is
 * 1/144 in, and 1 px of type is 72/144 = 0.5 pt (a 96px title is 48pt).
 *
 * `deckToPptxPlan` makes a plain plan (tested without pptxgenjs); `writePptx` hands the plan to
 * pptxgenjs, passed in by the caller so this module never loads it.
 */
import type PptxGenJS from 'pptxgenjs';

import type { ElementBox } from './deck-model';

export const SLIDE_W_PX = 1920;
export const SLIDE_H_PX = 1080;
/** 1920 px across 13.333 in. */
export const PX_PER_IN = 144;

const round = (v: number, digits = 4) => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};
export const pxToIn = (px: number): number => round(px / PX_PER_IN);
export const pxToPt = (px: number): number => round((px * 72) / PX_PER_IN, 2);

// ---------------------------------------------------------------------------
// Measured deck: what deck-measure.ts returns. Lengths are slide px; colors are computed CSS.

export interface MeasuredRun {
  text: string;
  /** The computed `font-family` stack. */
  font: string;
  /** px */
  size: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  /** Computed color: `rgb()` / `rgba()` (never `var()`). */
  color: string;
  link?: string;
  /** px */
  letterSpacing: number;
}

export interface MeasuredParagraph {
  runs: MeasuredRun[];
  align: 'left' | 'center' | 'right' | 'justify';
  /** px; null = the font's normal line height. */
  lineHeight: number | null;
  spaceBefore: number;
  spaceAfter: number;
  bullet?: 'bullet' | 'number';
  /** A list item's indent per level, px: the text starts this far in, the bullet one step left of it. */
  indent?: number;
  level: number;
}

export interface Sides {
  t: number;
  r: number;
  b: number;
  l: number;
}

export interface MeasuredBorder {
  width: number;
  color: string;
}

interface MeasuredBase {
  id: string;
  /** Unrotated box about its on-screen center, in slide px; `rotate` in degrees. */
  box: ElementBox;
  /** Stacking: higher paints later. Ties keep document `order`. */
  z: number;
  order: number;
  /** The element's opacity times its ancestors'. */
  opacity: number;
}

export interface MeasuredText extends MeasuredBase {
  kind: 'text';
  paragraphs: MeasuredParagraph[];
  /** Inset of the text inside the box (padding, plus the offset of centered content). */
  padding: Sides;
  valign: 'top' | 'middle' | 'bottom';
  /** The text drew on one line: PowerPoint must not wrap it either. */
  singleLine: boolean;
  fill?: string;
  border?: MeasuredBorder;
  /** px */
  radius?: number;
}

export interface MeasuredCell {
  paragraphs: MeasuredParagraph[];
  colspan: number;
  rowspan: number;
  padding: Sides;
  valign: 'top' | 'middle' | 'bottom';
  fill?: string;
  /** top, right, bottom, left */
  borders: readonly [MeasuredBorder | null, MeasuredBorder | null, MeasuredBorder | null, MeasuredBorder | null];
}

export interface MeasuredTable extends MeasuredBase {
  kind: 'table';
  /** px */
  colWidths: number[];
  rows: { height: number; cells: MeasuredCell[] }[];
}

export interface MeasuredImage extends MeasuredBase {
  kind: 'image';
  /** A data URL (png, jpeg or gif). */
  src: string;
  natural: { w: number; h: number };
  fit: 'fill' | 'contain' | 'cover';
  alt?: string;
}

export type ShapeGeometry = 'rect' | 'ellipse' | 'triangle' | 'star' | 'line' | 'arrow';

export interface MeasuredShape extends MeasuredBase {
  kind: 'shape';
  shape: ShapeGeometry;
  fill?: string;
  stroke?: MeasuredBorder;
  /** Corner radius of a rect, px. */
  radius?: number;
}

/** Anything else (a chart, an svg, CSS PowerPoint has no word for): a PNG of the element. */
export interface MeasuredSnapshot extends MeasuredBase {
  kind: 'snapshot';
  src: string;
}

export type MeasuredElement = MeasuredText | MeasuredTable | MeasuredImage | MeasuredShape | MeasuredSnapshot;

export interface MeasuredSlide {
  id: string;
  skip: boolean;
  notes: string;
  /** `image`: the slide drawn without its elements (a gradient, a photo, unknown content). */
  background: { color?: string; image?: string };
  elements: MeasuredElement[];
  /** Parts that could not be drawn (a snapshot the browser refused) and were left out. */
  missing?: number;
}

export interface MeasuredDeck {
  title: string;
  slides: MeasuredSlide[];
}

/** How many parts of the deck could not be drawn, over every slide. */
export const missingParts = (deck: MeasuredDeck) => deck.slides.reduce((n, s) => n + (s.missing ?? 0), 0);

// ---------------------------------------------------------------------------
// Colors and fonts

export interface PptxColor {
  hex: string;
  /** 0–100 */
  transparency: number;
}

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
const channel = (s: string) => (s.trim().endsWith('%') ? (parseFloat(s) * 255) / 100 : parseFloat(s));
const alphaOf = (s: string | undefined) =>
  s === undefined ? 1 : s.trim().endsWith('%') ? parseFloat(s) / 100 : parseFloat(s);

/**
 * A computed CSS color as pptx hex plus transparency. Only resolved forms are read (`#hex`,
 * `rgb()`, `rgba()`); `var()`, `oklch()` and the like give null, so the caller leaves the color
 * out instead of writing something PowerPoint cannot read. Fully transparent gives null.
 */
export function cssColor(value: string | undefined | null, opacity = 1): PptxColor | null {
  const v = (value ?? '').trim().toLowerCase();
  if (!v || v === 'transparent' || v === 'none') return null;
  let r: number, g: number, b: number, a: number;
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  const rgb = /^rgba?\(([^)]+)\)$/.exec(v);
  if (hex) {
    let h = hex[1];
    if (h.length <= 4) h = [...h].map((c) => c + c).join('');
    r = parseInt(h.slice(0, 2), 16);
    g = parseInt(h.slice(2, 4), 16);
    b = parseInt(h.slice(4, 6), 16);
    a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  } else if (rgb) {
    const [colors, slashAlpha] = rgb[1].split('/');
    const parts = colors.includes(',') ? colors.split(',') : colors.trim().split(/\s+/);
    if (parts.length < 3) return null;
    [r, g, b] = parts.slice(0, 3).map(channel);
    a = alphaOf(slashAlpha ?? parts[3]);
  } else return null;
  if (![r, g, b, a].every(Number.isFinite)) return null;
  const alpha = Math.max(0, Math.min(1, a * opacity));
  if (alpha <= 0) return null;
  return { hex: `${hex2(r)}${hex2(g)}${hex2(b)}`.toUpperCase(), transparency: Math.round((1 - alpha) * 100) };
}

const GENERIC: Record<string, string> = {
  'sans-serif': 'Arial',
  'system-ui': 'Arial',
  'ui-sans-serif': 'Arial',
  serif: 'Georgia',
  'ui-serif': 'Georgia',
  monospace: 'Courier New',
  'ui-monospace': 'Courier New',
  cursive: 'Comic Sans MS',
  fantasy: 'Impact',
};

/** The run's font face: the first named family of the stack; a generic family maps to a common face. */
export function fontFace(stack: string): string {
  const families = stack.split(',').map((f) => f.trim().replace(/^["']|["']$/g, '').trim()).filter(Boolean);
  const named = families.find((f) => !GENERIC[f.toLowerCase()]);
  if (named) return named;
  return GENERIC[families[0]?.toLowerCase() ?? ''] ?? 'Arial';
}

const SAFE_LINK = /^(https?:|mailto:)/i;

// ---------------------------------------------------------------------------
// Text runs

export interface PlanRun {
  text: string;
  options: PptxGenJS.TextPropsOptions;
}

const sameStyle = (a: MeasuredRun, b: MeasuredRun) =>
  a.font === b.font &&
  a.size === b.size &&
  a.bold === b.bold &&
  a.italic === b.italic &&
  a.underline === b.underline &&
  a.strike === b.strike &&
  a.color === b.color &&
  a.link === b.link &&
  a.letterSpacing === b.letterSpacing;

function mergeRuns(runs: MeasuredRun[]): MeasuredRun[] {
  const out: MeasuredRun[] = [];
  for (const r of runs) {
    if (!r.text) continue;
    const last = out.at(-1);
    if (last && sameStyle(last, r)) out[out.length - 1] = { ...last, text: last.text + r.text };
    else out.push(r);
  }
  return out;
}

/** The slide number (1-based, in the file) of a shown slide id: in-deck `#slide-<id>` links. */
export type SlideNumbers = ReadonlyMap<string, number>;

function hyperlinkOf(link: string | undefined, slides: SlideNumbers): PptxGenJS.HyperlinkProps | undefined {
  if (!link) return undefined;
  const inDeck = /^#slide-([\w-]+)$/.exec(link);
  if (inDeck) {
    const n = slides.get(inDeck[1]);
    return n ? { slide: n } : undefined;
  }
  return SAFE_LINK.test(link) ? { url: link } : undefined;
}

function runOptions(r: MeasuredRun, opacity: number, slides: SlideNumbers): PptxGenJS.TextPropsOptions {
  const color = cssColor(r.color, opacity);
  const o: PptxGenJS.TextPropsOptions = {
    fontFace: fontFace(r.font),
    fontSize: pxToPt(r.size),
    bold: r.bold,
    italic: r.italic,
  };
  if (color) {
    o.color = color.hex;
    if (color.transparency) o.transparency = color.transparency;
  }
  if (r.underline) o.underline = { style: 'sng' };
  if (r.strike) o.strike = 'sngStrike';
  if (r.letterSpacing) o.charSpacing = pxToPt(r.letterSpacing);
  const hyperlink = hyperlinkOf(r.link, slides);
  if (hyperlink) o.hyperlink = hyperlink;
  return o;
}

function paragraphOptions(p: MeasuredParagraph): PptxGenJS.TextPropsOptions {
  const o: PptxGenJS.TextPropsOptions = { align: p.align };
  if (p.lineHeight) o.lineSpacing = pxToPt(p.lineHeight);
  if (p.spaceBefore) o.paraSpaceBefore = pxToPt(p.spaceBefore);
  if (p.spaceAfter) o.paraSpaceAfter = pxToPt(p.spaceAfter);
  const indent = p.indent ? { indent: pxToPt(p.indent) } : {};
  if (p.bullet === 'bullet') o.bullet = p.indent ? indent : true;
  if (p.bullet === 'number') o.bullet = { type: 'number', ...indent };
  if (p.level) o.indentLevel = p.level;
  return o;
}

/**
 * Paragraphs as pptxgenjs text runs: equal neighbors merge, empty runs drop, every run of a
 * paragraph carries the paragraph's options, and each paragraph but the last ends with `breakLine`.
 */
export function textRuns(paragraphs: MeasuredParagraph[], opacity = 1, slides: SlideNumbers = new Map()): PlanRun[] {
  const kept = paragraphs.map((p) => ({ p, runs: mergeRuns(p.runs) })).filter((x) => x.runs.length);
  const out: PlanRun[] = [];
  kept.forEach(({ p, runs }, i) => {
    const para = paragraphOptions(p);
    runs.forEach((r, j) => {
      const options = { ...para, ...runOptions(r, opacity, slides) };
      if (j === runs.length - 1 && i < kept.length - 1) options.breakLine = true;
      out.push({ text: r.text, options });
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Plan

type Pos = { x: number; y: number; w: number; h: number };
const pos = (b: ElementBox): Pos => ({ x: pxToIn(b.x), y: pxToIn(b.y), w: pxToIn(b.w), h: pxToIn(b.h) });
const withRotate = <T extends object>(o: T, deg: number): T & { rotate?: number } =>
  deg ? { ...o, rotate: round(deg, 2) } : o;

function fillOf(css: string | undefined, opacity: number): PptxGenJS.ShapeFillProps | undefined {
  const c = cssColor(css, opacity);
  return c ? { color: c.hex, transparency: c.transparency } : undefined;
}

function lineOf(border: MeasuredBorder | undefined, opacity: number): PptxGenJS.ShapeLineProps | undefined {
  if (!border || border.width <= 0) return undefined;
  const c = cssColor(border.color, opacity);
  return c ? { color: c.hex, width: pxToPt(border.width), transparency: c.transparency } : undefined;
}

export type PlanShape = 'rect' | 'roundRect' | 'ellipse' | 'triangle' | 'star5' | 'line';

export type PlanItem =
  | { type: 'text'; id: string; runs: PlanRun[]; options: PptxGenJS.TextPropsOptions }
  | { type: 'table'; id: string; rows: { text: PlanRun[]; options: PptxGenJS.TableCellProps }[][]; options: PptxGenJS.TableProps }
  | { type: 'image'; id: string; options: PptxGenJS.ImageProps }
  | { type: 'shape'; id: string; shape: PlanShape; options: PptxGenJS.ShapeProps };

export interface PlanSlide {
  id: string;
  background: { color?: string; data?: string };
  items: PlanItem[];
  notes: string;
}

export interface PptxPlan {
  title: string;
  slides: PlanSlide[];
}

function textItem(el: MeasuredText, slides: SlideNumbers): PlanItem {
  const pad = el.padding;
  const options: PptxGenJS.TextPropsOptions = withRotate(
    {
      ...pos(el.box),
      // pptxgenjs reads a margin array as [left, right, bottom, top], in points.
      margin: [pxToPt(pad.l), pxToPt(pad.r), pxToPt(pad.b), pxToPt(pad.t)],
      valign: el.valign,
      wrap: !el.singleLine,
      fit: 'none',
    },
    el.box.rotate,
  );
  const fill = fillOf(el.fill, el.opacity);
  if (fill) options.fill = fill;
  const line = lineOf(el.border, el.opacity);
  if (line) options.line = line;
  if (el.radius && (fill || line)) {
    options.shape = 'roundRect' as PptxGenJS.ShapeType;
    options.rectRadius = pxToIn(Math.min(el.radius, el.box.w / 2, el.box.h / 2));
  }
  return { type: 'text', id: el.id, runs: textRuns(el.paragraphs, el.opacity, slides), options };
}

function borderOf(b: MeasuredBorder | null, opacity: number): PptxGenJS.BorderProps {
  const c = b && b.width > 0 ? cssColor(b.color, opacity) : null;
  return c ? { type: 'solid', pt: pxToPt(b!.width), color: c.hex } : { type: 'none' };
}

/** pptxgenjs reads a cell margin below 1 as inches, at 1 or more as points: keep it inches. */
const cellIn = (px: number) => Math.min(pxToIn(px), 0.99);

function tableItem(el: MeasuredTable, slides: SlideNumbers): PlanItem {
  const rows = el.rows.map((row) =>
    row.cells.map((cell) => {
      const options: PptxGenJS.TableCellProps = {
        valign: cell.valign,
        margin: [cellIn(cell.padding.t), cellIn(cell.padding.r), cellIn(cell.padding.b), cellIn(cell.padding.l)],
        border: cell.borders.map((b) => borderOf(b, el.opacity)) as PptxGenJS.TableCellProps['border'],
      };
      if (cell.colspan > 1) options.colspan = cell.colspan;
      if (cell.rowspan > 1) options.rowspan = cell.rowspan;
      const fill = fillOf(cell.fill, el.opacity);
      if (fill) options.fill = fill;
      return { text: textRuns(cell.paragraphs, el.opacity, slides), options };
    }),
  );
  const p = pos(el.box);
  return {
    type: 'table',
    id: el.id,
    rows,
    options: { x: p.x, y: p.y, w: p.w, colW: el.colWidths.map(pxToIn), rowH: el.rows.map((r) => pxToIn(r.height)) },
  };
}

function imageItem(el: MeasuredImage): PlanItem {
  const box = el.box;
  const base: PptxGenJS.ImageProps = { data: el.src };
  if (el.alt) base.altText = el.alt;
  const alpha = Math.max(0, Math.min(1, el.opacity));
  if (alpha < 1) base.transparency = Math.round((1 - alpha) * 100);
  const nat = el.natural.w > 0 && el.natural.h > 0 ? el.natural : { w: box.w, h: box.h };
  if (el.fit === 'contain') {
    const scale = Math.min(box.w / nat.w, box.h / nat.h);
    const w = nat.w * scale;
    const h = nat.h * scale;
    const fitted = { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h, rotate: box.rotate };
    return { type: 'image', id: el.id, options: withRotate({ ...base, ...pos(fitted) }, box.rotate) };
  }
  if (el.fit === 'cover') {
    // pptxgenjs crops from the picture's own w/h (its aspect) to the sizing box.
    const p = pos(box);
    const w = p.w;
    const h = round((p.w * nat.h) / nat.w);
    return {
      type: 'image',
      id: el.id,
      options: withRotate({ ...base, x: p.x, y: p.y, w, h, sizing: { type: 'cover', w: p.w, h: p.h } }, box.rotate),
    };
  }
  return { type: 'image', id: el.id, options: withRotate({ ...base, ...pos(box) }, box.rotate) };
}

const GEOMETRY: Record<Exclude<ShapeGeometry, 'arrow' | 'line'>, PlanShape> = {
  rect: 'rect',
  ellipse: 'ellipse',
  triangle: 'triangle',
  star: 'star5',
};

function shapeItem(el: MeasuredShape): PlanItem {
  const line = lineOf(el.stroke, el.opacity);
  if (el.shape === 'line' || el.shape === 'arrow') {
    const b = el.box;
    const options: PptxGenJS.ShapeProps = withRotate(
      { x: pxToIn(b.x), y: pxToIn(b.y + b.h / 2), w: pxToIn(b.w), h: 0, line: { ...(line ?? { color: '000000', width: 1 }) } },
      b.rotate,
    );
    if (el.shape === 'arrow') options.line = { ...options.line, endArrowType: 'triangle' };
    return { type: 'shape', id: el.id, shape: 'line', options };
  }
  const options: PptxGenJS.ShapeProps = withRotate({ ...pos(el.box) }, el.box.rotate);
  const fill = fillOf(el.fill, el.opacity);
  if (fill) options.fill = fill;
  if (line) options.line = line;
  let shape: PlanShape = GEOMETRY[el.shape];
  if (el.shape === 'rect' && el.radius) {
    shape = 'roundRect';
    options.rectRadius = pxToIn(Math.min(el.radius, el.box.w / 2, el.box.h / 2));
  }
  return { type: 'shape', id: el.id, shape, options };
}

function itemOf(el: MeasuredElement, slides: SlideNumbers): PlanItem {
  switch (el.kind) {
    case 'text':
      return textItem(el, slides);
    case 'table':
      return tableItem(el, slides);
    case 'image':
      return imageItem(el);
    case 'shape':
      return shapeItem(el);
    case 'snapshot':
      return { type: 'image', id: el.id, options: withRotate({ data: el.src, ...pos(el.box) }, el.box.rotate) };
  }
}

/** The measured deck as a pptx plan: skipped slides left out, items in paint order. */
export function deckToPptxPlan(deck: MeasuredDeck): PptxPlan {
  const shown = deck.slides.filter((s) => !s.skip);
  const numbers: SlideNumbers = new Map(shown.map((s, i) => [s.id, i + 1]));
  return {
    title: deck.title,
    slides: shown.map((s) => {
        const color = cssColor(s.background.color);
        const background = s.background.image ? { data: s.background.image } : { color: color?.hex ?? 'FFFFFF' };
        const items = [...s.elements].sort((a, b) => a.z - b.z || a.order - b.order).map((el) => itemOf(el, numbers));
        return { id: s.id, background, items, notes: s.notes };
      }),
  };
}

/** The plan as a pptxgenjs presentation (16:9, 13.333 × 7.5 in). The caller writes it out. */
export function writePptx(plan: PptxPlan, Pptx: typeof PptxGenJS): PptxGenJS {
  const pres = new Pptx();
  pres.layout = 'LAYOUT_WIDE';
  pres.title = plan.title;
  for (const s of plan.slides) {
    const slide = pres.addSlide();
    const bg = s.background.data;
    // pptxgenjs names a background part after `path`: a JPEG must not be stored as .png.
    slide.background = bg
      ? { data: bg, path: /^data:image\/jpe?g/i.test(bg) ? 'preencoded.jpg' : 'preencoded.png' }
      : { color: s.background.color ?? 'FFFFFF' };
    for (const item of s.items) {
      if (item.type === 'text') slide.addText(item.runs, item.options);
      else if (item.type === 'table')
        slide.addTable(
          item.rows.map((row) => row.map((cell) => ({ text: cell.text, options: cell.options }))),
          item.options,
        );
      else if (item.type === 'image') slide.addImage(item.options);
      else slide.addShape(item.shape as PptxGenJS.ShapeType, item.options);
    }
    if (s.notes) slide.addNotes(s.notes);
  }
  return pres;
}
