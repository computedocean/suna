/**
 * The properties panel's value model: reads inline and computed CSS into field values and
 * formats field values back into CSS (numbers and units, box sides, corner radii, shadow lists,
 * blur filters, colors). Pure and framework-free.
 */

import { isSafeCssValue } from './deck-model';

/** A field over a multi-selection whose elements disagree. */
/** The properties panel's width in px. */
export const PANEL_W = 280;

export const MIXED = '\u0000mixed';

// ---------------------------------------------------------------------------
// Numbers

export interface Modifiers {
  shift?: boolean;
  alt?: boolean;
}

export interface Range {
  min?: number;
  max?: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, { min = -Infinity, max = Infinity }: Range = {}) => Math.min(max, Math.max(min, n));

/** `12px` → `{ n: 12, unit: 'px' }`; null for a keyword or an empty value. */
export function parseNumber(value: string): { n: number; unit: string } | null {
  const m = value.trim().match(/^(-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?)([a-z%]*)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? { n, unit: m[2].toLowerCase() } : null;
}

/** The number in px (or unitless), else null. */
export const pxOf = (value: string): number | null => {
  const p = parseNumber(value);
  return p && (p.unit === 'px' || p.unit === '') ? p.n : null;
};

/** Two decimals at most, no trailing zeros, no `-0`. */
export function formatNumber(n: number): string {
  const r = round2(n);
  return String(Object.is(r, -0) ? 0 : r);
}

/** The step of the modifiers: ×10 with ⇧, ×0.1 with ⌥. */
const factor = ({ shift, alt }: Modifiers) => (shift ? 10 : alt ? 0.1 : 1);

/** An arrow key on a numeric field: ±1, ⇧ ±10, ⌥ ±0.1. */
export function stepValue(n: number, dir: 1 | -1, mods: Modifiers, range?: Range): number {
  return clamp(round2(n + dir * factor(mods)), range);
}

/** A drag on a field's label: 1 per px, ⇧ ×10, ⌥ ×0.1, from the value at the press. */
export function scrubValue(start: number, dx: number, mods: Modifiers, range?: Range): number {
  return clamp(round2(start + dx * factor(mods)), range);
}

/** One change to a numeric field: a typed value, an arrow step, or a drag on its label. */
export type FieldChange =
  | { kind: 'set'; n: number }
  | { kind: 'step'; dir: 1 | -1; mods: Modifiers }
  | { kind: 'scrub'; dx: number; mods: Modifiers };

/**
 * The value of each selected element after a change. A step or a scrub moves each element from
 * its own start (`anchors`), so ↑ on mixed sizes adds 1 to each; a typed value sets them all.
 */
export function nextValues(anchors: readonly number[], change: FieldChange, range?: Range): number[] {
  return anchors.map((start) =>
    change.kind === 'set'
      ? clamp(change.n, range)
      : change.kind === 'step'
        ? stepValue(start, change.dir, change.mods, range)
        : scrubValue(start, change.dx, change.mods, range),
  );
}

/** A typed field value in the field's unit (or unitless); another unit is not this field's. */
export function fieldNumber(text: string, unit: string | undefined): number | null {
  const p = parseNumber(text);
  if (!p) return null;
  if (p.unit && p.unit !== (unit ?? '').toLowerCase()) return null;
  return p.n;
}

/**
 * The style patch for a fill color. A `background` shorthand that is a plain color is cleared (it
 * would paint over the new color); one with a gradient or an image stays, under the color.
 */
export function fillPatch(background: string, color: string | null): Record<string, string | null> {
  const plain = background.trim() && !/(gradient|url|image)\s*\(/i.test(background);
  return plain ? { background: null, 'background-color': color } : { 'background-color': color };
}

/**
 * The inline opacity for a field percentage. 100% removes it, unless the element's classes give
 * it another opacity (`base`, measured without the inline value): then it writes 1.
 */
export function opacityPatch(percent: number, base: number): string | null {
  if (percent >= 100) return base < 1 ? '1' : null;
  return formatNumber(Math.max(0, percent) / 100);
}

// ---------------------------------------------------------------------------
// Box sides and corners

export type Four = [string, string, string, string];

/** Split on spaces outside parentheses. */
function tokens(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of value.trim()) {
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(c) && depth === 0) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** `padding`/`margin` shorthand → top, right, bottom, left. */
export function parseSides(value: string): Four {
  const t = tokens(value);
  if (!t.length) return ['0px', '0px', '0px', '0px'];
  const [a, b = a, c = a, d = b] = t;
  return [a, b, c, d];
}

const zero = (v: string) => (/^-?0(\.0+)?[a-z%]*$/i.test(v.trim()) ? '0px' : v.trim());

/** The shortest shorthand for four sides (or corners). */
export function formatSides(four: Four): string {
  const [a, b, c, d] = four.map(zero);
  if (b === d) {
    if (a === c) return a === b ? a : `${a} ${b}`;
    return `${a} ${b} ${c}`;
  }
  return `${a} ${b} ${c} ${d}`;
}

/** `border-radius` → top-left, top-right, bottom-right, bottom-left (horizontal radii). */
export function parseCorners(value: string): Four {
  return parseSides(value.split('/')[0]);
}

export const formatCorners = formatSides;

// ---------------------------------------------------------------------------
// Shadows

export interface Shadow {
  inset: boolean;
  x: number;
  y: number;
  blur: number;
  spread: number;
  color: string;
}

/** Split on commas outside parentheses. */
function commaList(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of value) {
    if (c === '(') depth++;
    if (c === ')') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** A `box-shadow` list. `none` and blanks give an empty list. */
export function parseShadows(value: string): Shadow[] {
  const v = value.trim();
  if (!v || v === 'none') return [];
  return commaList(v).map((part) => {
    let inset = false;
    const lengths: number[] = [];
    const color: string[] = [];
    for (const tok of tokens(part)) {
      if (tok === 'inset') inset = true;
      else {
        const n = parseNumber(tok);
        if (n && (n.unit === 'px' || n.n === 0)) lengths.push(n.n);
        else color.push(tok);
      }
    }
    const [x = 0, y = 0, blur = 0, spread = 0] = lengths;
    return { inset, x, y, blur, spread, color: color.join(' ') || 'currentcolor' };
  });
}

/** The shadows "Add effect" writes into the deck: slide content, not interface color. */
export const NEW_DROP_SHADOW: Shadow = { inset: false, x: 0, y: 8, blur: 24, spread: 0, color: 'rgba(0,0,0,.2)' };
export const NEW_INNER_SHADOW: Shadow = { inset: true, x: 0, y: 2, blur: 6, spread: 0, color: 'rgba(0,0,0,.25)' };

export function formatShadows(list: readonly Shadow[]): string {
  return list
    .map((s) =>
      `${s.inset ? 'inset ' : ''}${formatNumber(s.x)}px ${formatNumber(s.y)}px ${formatNumber(
        Math.max(0, s.blur),
      )}px ${formatNumber(s.spread)}px ${s.color}`.trim(),
    )
    .join(', ');
}

// ---------------------------------------------------------------------------
// Filters

const BLUR = /blur\(\s*(-?[\d.]+)px\s*\)/i;

/** The `blur()` radius of a `filter` / `backdrop-filter` value, or null. */
export function blurOf(value: string): number | null {
  const m = value.match(BLUR);
  return m ? Number(m[1]) : null;
}

/** Set (or remove, null) `blur()` in a filter list; the other functions stay. */
export function withBlur(value: string, px: number | null): string {
  const base = value.trim() === 'none' ? '' : value.trim();
  if (px === null) return base.replace(BLUR, '').replace(/\s+/g, ' ').trim();
  const fn = `blur(${formatNumber(Math.max(0, px))}px)`;
  return BLUR.test(base) ? base.replace(BLUR, fn) : `${base} ${fn}`.trim();
}

// ---------------------------------------------------------------------------
// Colors

const hex2 = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0');

/** `rgb()`/`rgba()`/`#rgb`/`#rrggbb(aa)` → lowercase `#rrggbb` or `#rrggbbaa`; null for anything else. */
export function toHex(color: string): string | null {
  const c = color.trim().toLowerCase();
  const short = c.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  if (/^#([0-9a-f]{6}|[0-9a-f]{8})$/.test(c)) return c;
  const m = c.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/);
  if (!m) return null;
  let a = m[4] === undefined ? 1 : m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
  a = Math.min(1, Math.max(0, a));
  const rgb = `#${hex2(Number(m[1]))}${hex2(Number(m[2]))}${hex2(Number(m[3]))}`;
  return a >= 1 ? rgb : `${rgb}${hex2(a * 255)}`;
}

/**
 * What a color field shows: the inline value when it is a theme variable or a keyword the
 * computed style cannot name back; else the computed color as hex (`transparent` for alpha 0).
 */
export function colorField(inline: string, computed: string): string {
  const v = inline.trim();
  if (v && (v.startsWith('var(') || !toHex(v))) return v;
  const source = v || computed;
  const hex = toHex(source);
  if (!hex) return source;
  return hex.length === 9 && hex.endsWith('00') ? 'transparent' : hex;
}

const COLOR_WORD = /^[a-z]+$/i;

/**
 * A color typed in a field as CSS: hex with or without `#`, `--name` or `var(--name)`, `rgb()`,
 * `hsl()`, `oklch()`, a color name. Null when it is not one safe color value.
 */
export function normalizeColorInput(text: string): string | null {
  const v = text.trim();
  if (!v || !isSafeCssValue(v)) return null;
  if (/^#?([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return `#${v.replace(/^#/, '').toLowerCase()}`;
  if (/^--[\w-]+$/.test(v)) return `var(${v})`;
  if (/^var\(--[\w-]+\)$/.test(v)) return v;
  if (/^(rgba?|hsla?|oklch|oklab|lab|lch|color-mix)\([^;{}<]*\)$/i.test(v)) return v;
  if (COLOR_WORD.test(v) && !/^(url|expression|inherit|initial|unset)$/i.test(v)) {
    if (typeof CSS !== 'undefined' && CSS.supports && !CSS.supports('color', v)) return null;
    return v.toLowerCase();
  }
  return null;
}

export const isColorInput = (text: string) => {
  const v = normalizeColorInput(text);
  if (!v) return false;
  // A bare word must be a color name the browser knows (no CSS outside a browser: hex only).
  if (COLOR_WORD.test(v)) return typeof CSS !== 'undefined' && !!CSS.supports && CSS.supports('color', v);
  return true;
};

// ---------------------------------------------------------------------------
// Fields

/** The value all selected elements share, or MIXED; '' for no elements. */
export function merge(values: readonly string[]): string {
  if (!values.length) return '';
  return values.every((v) => v === values[0]) ? values[0] : MIXED;
}

/** Line height as a multiple of the font size (what the field shows and writes, unitless). */
export function lineHeightRatio(lineHeight: string, fontSize: number): number {
  if (lineHeight === 'normal') return 1.2;
  const p = parseNumber(lineHeight);
  if (!p) return 1.2;
  if (p.unit === '') return round2(p.n);
  if (p.unit === 'px' && fontSize > 0) return round2(p.n / fontSize);
  if (p.unit === '%') return round2(p.n / 100);
  return round2(p.n);
}

export type ResizeMode = 'fixed' | 'auto' | 'shrink';

/** A text box: shrink to fit, a fixed height, or a height that follows the text. */
export function resizeMode({ fit, height }: { fit: boolean; height: string }): ResizeMode {
  if (fit) return 'shrink';
  return pxOf(height) !== null ? 'fixed' : 'auto';
}

/** What a resize choice writes: the inline height (`h` px, the measured box) and `data-fit`. */
export function resizePatch(mode: ResizeMode, h: number): { style: { height: string | null }; fit: boolean } {
  if (mode === 'auto') return { style: { height: null }, fit: false };
  return { style: { height: `${formatNumber(h)}px` }, fit: mode === 'shrink' };
}

export type ImageFit = 'fill' | 'fit' | 'crop';

export function fitFromCss(objectFit: string): ImageFit {
  return objectFit === 'contain' || objectFit === 'scale-down' ? 'fit' : objectFit === 'cover' ? 'crop' : 'fill';
}

export function fitToCss(fit: ImageFit): 'fill' | 'contain' | 'cover' {
  return fit === 'fit' ? 'contain' : fit === 'crop' ? 'cover' : 'fill';
}

// ---------------------------------------------------------------------------
// Fonts

export interface FontChoice {
  family: string;
  /** The `font-family` value written. */
  stack: string;
  /** Loaded from Google Fonts (a `<link>` in the deck head). */
  google?: boolean;
}

/** Families every system has (no download). */
export const SYSTEM_FONTS: readonly FontChoice[] = [
  { family: 'System UI', stack: 'system-ui,sans-serif' },
  { family: 'Helvetica', stack: '"Helvetica Neue",Helvetica,Arial,sans-serif' },
  { family: 'Arial', stack: 'Arial,sans-serif' },
  { family: 'Georgia', stack: 'Georgia,serif' },
  { family: 'Times New Roman', stack: '"Times New Roman",Times,serif' },
  { family: 'Courier New', stack: '"Courier New",monospace' },
];

/** Web fonts from fonts.googleapis.com, one of the hosts `isFontStylesheet` allows. */
export const GOOGLE_FONTS: readonly FontChoice[] = [
  { family: 'Inter', stack: '"Inter",sans-serif', google: true },
  { family: 'DM Sans', stack: '"DM Sans",sans-serif', google: true },
  { family: 'Space Grotesk', stack: '"Space Grotesk",sans-serif', google: true },
  { family: 'IBM Plex Sans', stack: '"IBM Plex Sans",sans-serif', google: true },
  { family: 'Montserrat', stack: '"Montserrat",sans-serif', google: true },
  { family: 'Playfair Display', stack: '"Playfair Display",serif', google: true },
  { family: 'Lora', stack: '"Lora",serif', google: true },
  { family: 'Source Serif 4', stack: '"Source Serif 4",serif', google: true },
  { family: 'JetBrains Mono', stack: '"JetBrains Mono",monospace', google: true },
];

/** The stylesheet that loads a Google font in the weights the text styles use. */
export function googleFontHref(family: string): string {
  return `https://fonts.googleapis.com/css2?family=${family.trim().replace(/\s+/g, '+')}:wght@400;500;600;700&display=swap`;
}

/** The first family of a `font-family` value, unquoted. */
export function familyOf(value: string): string {
  const first = commaList(value)[0] ?? '';
  return first.replace(/^["']|["']$/g, '').trim();
}

/** The choice a `font-family` value names (by its first family), or null. */
export function fontChoice(value: string): FontChoice | null {
  const fam = familyOf(value).toLowerCase();
  if (!fam) return null;
  return (
    [...SYSTEM_FONTS, ...GOOGLE_FONTS].find(
      (f) => f.family.toLowerCase() === fam || familyOf(f.stack).toLowerCase() === fam,
    ) ?? null
  );
}
