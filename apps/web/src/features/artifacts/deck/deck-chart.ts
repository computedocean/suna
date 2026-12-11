/**
 * Charts on a slide: an inline `<svg data-kind="chart">` whose `data-chart` attribute holds the
 * data (`ChartSpec` as JSON) and whose content is drawn from it by `renderChart`. The drawing is
 * static SVG (no script), so it shows in the stage, in thumbnails, in Present and in the raw
 * file. Colors and fonts are theme custom properties, so a theme change restyles every chart.
 * Framework-free.
 */
import { parseDeck, replaceElement, type Deck, type DeckOpResult, type DeckSource } from './deck-model';

export const CHART_TYPES = ['bar', 'column', 'line', 'pie', 'donut'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export interface ChartSeries {
  name: string;
  values: number[];
}

export interface ChartSpec {
  type: ChartType;
  labels: string[];
  series: ChartSeries[];
}

/** How a chart reads the deck theme. Every value is CSS (custom properties by default). */
export interface ChartTheme {
  font: string;
  /** Axis and legend text. */
  text: string;
  /** Gridlines and the zero line. */
  grid: string;
  /** Series (or slice) `i`'s fill. */
  palette(i: number): string;
}

/**
 * Series colors: `--chart-<n>` when the theme sets it, else the accent first, then tints and
 * the theme's ink and muted colors.
 */
const PALETTE = [
  'var(--chart-1, var(--accent))',
  'var(--chart-2, color-mix(in srgb, var(--accent) 45%, var(--bg)))',
  'var(--chart-3, var(--ink))',
  'var(--chart-4, var(--muted))',
  'var(--chart-5, color-mix(in srgb, var(--accent) 60%, var(--ink)))',
  'var(--chart-6, color-mix(in srgb, var(--muted) 45%, var(--bg)))',
];

export const chartPalette = (i: number): string => PALETTE[((i % PALETTE.length) + PALETTE.length) % PALETTE.length];

export const DEFAULT_CHART_THEME: ChartTheme = {
  font: 'var(--font-body)',
  text: 'var(--muted)',
  grid: 'color-mix(in srgb, var(--ink) 14%, transparent)',
  palette: chartPalette,
};

/** The chart's own coordinate space; the element's box scales it (aspect kept). */
export const CHART_W = 1200;
export const CHART_H = 675;
const FONT = 24;

// ---------------------------------------------------------------------------
// Data

/** Sample data for a new chart: 4 categories; 2 series for bars and lines, 1 for pie and donut. */
export function sampleChart(
  type: ChartType,
  names: { series?: (n: number) => string; labels?: string[] } = {},
): ChartSpec {
  const series = names.series ?? ((n: number) => `Series ${n}`);
  const labels = names.labels?.slice(0, 4) ?? ['Q1', 'Q2', 'Q3', 'Q4'];
  if (type === 'pie' || type === 'donut')
    return { type, labels, series: [{ name: series(1), values: [42, 28, 18, 12] }] };
  return {
    type,
    labels,
    series: [
      { name: series(1), values: [12, 19, 15, 24] },
      { name: series(2), values: [16, 22, 21, 30] },
    ],
  };
}

/** Limits of a chart read from a deck: what a slide can show, and numbers the axis can draw. */
export const CHART_MAX_LABELS = 50;
export const CHART_MAX_SERIES = 12;
const CHART_MAX_VALUE = 1e15;

const finite = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? Math.max(-CHART_MAX_VALUE, Math.min(CHART_MAX_VALUE, n)) : 0;
};

/** A `data-chart` value as a spec: validated, every label a string and every value a number. */
export function parseChartSpec(text: string | null): ChartSpec | null {
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const r = raw as { type?: unknown; labels?: unknown; series?: unknown };
  if (!r || typeof r !== 'object' || !CHART_TYPES.includes(r.type as ChartType)) return null;
  const labels = Array.isArray(r.labels) ? r.labels.slice(0, CHART_MAX_LABELS).map((l) => String(l)) : [];
  const series = Array.isArray(r.series)
    ? r.series
        .filter((s): s is { name?: unknown; values?: unknown } => !!s && typeof s === 'object')
        .slice(0, CHART_MAX_SERIES)
        .map((s) => ({
          name: String(s.name ?? ''),
          values: Array.isArray(s.values) ? s.values.slice(0, CHART_MAX_LABELS).map(finite) : [],
        }))
    : [];
  return { type: r.type as ChartType, labels, series };
}

// ---------------------------------------------------------------------------
// Scale

const round = (v: number) => Number(v.toFixed(10));

/** Round axis ticks (1, 2 or 5 × 10ⁿ) covering [min, max], with about 6 steps. */
export function niceScale(min: number, max: number): { min: number; max: number; step: number } {
  let lo = Math.min(min, max);
  let hi = Math.max(min, max);
  if (hi === lo) {
    if (hi === 0) hi = 1;
    else if (hi > 0) lo = 0;
    else hi = 0;
  }
  const rough = (hi - lo) / 6;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  let step = round((norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag);
  // Rounding cannot leave a step of 0 (or NaN) for any finite range; this guards the axis loop.
  if (!(step > 0) || !Number.isFinite(step)) step = Math.max(Math.abs(hi - lo), 1) / 6;
  return {
    min: round(Math.floor(lo / step + 1e-9) * step),
    max: round(Math.ceil(hi / step - 1e-9) * step),
    step,
  };
}

// ---------------------------------------------------------------------------
// Drawing

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n2 = (v: number) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : 0);
const fmt = (v: number) =>
  Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : String(round(Number(v.toFixed(2))));

function text(x: number, y: number, body: string, anchor = 'middle', extra = ''): string {
  return `<text x="${n2(x)}" y="${n2(y)}" text-anchor="${anchor}"${extra}>${esc(body)}</text>`;
}

interface Plot {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

function legend(names: string[], theme: ChartTheme, x: number, y: number, vertical: boolean): string {
  const items: string[] = [];
  let cx = x;
  let cy = y;
  names.forEach((name, i) => {
    items.push(
      `<rect x="${n2(cx)}" y="${n2(cy - 16)}" width="20" height="20" rx="4" style="fill:${theme.palette(i)}"/>`,
      text(cx + 30, cy, name, 'start'),
    );
    if (vertical) cy += 44;
    else cx += 30 + 20 + Math.min(24, name.length) * FONT * 0.55 + 24;
  });
  return `<g data-part="legend">${items.join('')}</g>`;
}

/** Values of every series, for the scale. */
function allValues(spec: ChartSpec): number[] {
  return spec.series.flatMap((s) => s.values.slice(0, spec.labels.length).map(finite));
}

function valueAxis(spec: ChartSpec) {
  const values = allValues(spec);
  return niceScale(Math.min(0, ...values), Math.max(0, ...values));
}

function ticks(scale: { min: number; max: number; step: number }): number[] {
  const out: number[] = [];
  for (let v = scale.min; v <= scale.max + scale.step / 1e6; v = round(v + scale.step)) out.push(v);
  return out;
}

function bars(spec: ChartSpec, theme: ChartTheme, plot: Plot, horizontal: boolean): string[] {
  const scale = valueAxis(spec);
  const n = Math.max(1, spec.labels.length);
  const k = Math.max(1, spec.series.length);
  const grid: string[] = [];
  const labels: string[] = [];
  const shapes: string[] = [];
  const span = horizontal ? plot.x1 - plot.x0 : plot.y1 - plot.y0;
  const at = (v: number) =>
    horizontal
      ? plot.x0 + ((v - scale.min) / (scale.max - scale.min)) * span
      : plot.y1 - ((v - scale.min) / (scale.max - scale.min)) * span;
  for (const t of ticks(scale)) {
    const p = at(t);
    grid.push(
      horizontal
        ? `<line x1="${n2(p)}" y1="${plot.y0}" x2="${n2(p)}" y2="${plot.y1}"/>`
        : `<line x1="${plot.x0}" y1="${n2(p)}" x2="${plot.x1}" y2="${n2(p)}"/>`,
    );
    labels.push(
      horizontal ? text(p, plot.y1 + 40, fmt(t)) : text(plot.x0 - 16, p + 8, fmt(t), 'end'),
    );
  }
  const band = (horizontal ? plot.y1 - plot.y0 : plot.x1 - plot.x0) / n;
  const inner = band * 0.7;
  const gap = k > 1 ? 6 : 0;
  const thick = Math.max(1, (inner - gap * (k - 1)) / k);
  const zero = at(Math.max(scale.min, Math.min(0, scale.max)));
  spec.labels.forEach((label, i) => {
    const start = (horizontal ? plot.y0 : plot.x0) + band * i + (band - inner) / 2;
    labels.push(
      horizontal
        ? text(plot.x0 - 16, plot.y0 + band * (i + 0.5) + 8, label, 'end')
        : text(plot.x0 + band * (i + 0.5), plot.y1 + 40, label),
    );
    spec.series.forEach((s, j) => {
      const p = at(finite(s.values[i]));
      const lo = Math.min(p, zero);
      const len = Math.abs(p - zero);
      const off = start + j * (thick + gap);
      shapes.push(
        horizontal
          ? `<rect x="${n2(lo)}" y="${n2(off)}" width="${n2(len)}" height="${n2(thick)}" style="fill:${theme.palette(j)}"/>`
          : `<rect x="${n2(off)}" y="${n2(lo)}" width="${n2(thick)}" height="${n2(len)}" style="fill:${theme.palette(j)}"/>`,
      );
    });
  });
  return [
    `<g data-part="grid" style="stroke:${theme.grid};stroke-width:1.5">${grid.join('')}</g>`,
    `<g data-part="bars">${shapes.join('')}</g>`,
    `<g data-part="labels" style="font-family:${theme.font};font-size:${FONT}px;fill:${theme.text}">${labels.join('')}</g>`,
  ];
}

function lines(spec: ChartSpec, theme: ChartTheme, plot: Plot): string[] {
  const scale = valueAxis(spec);
  const n = Math.max(1, spec.labels.length);
  const band = (plot.x1 - plot.x0) / n;
  const y = (v: number) =>
    plot.y1 - ((v - scale.min) / (scale.max - scale.min)) * (plot.y1 - plot.y0);
  const grid: string[] = [];
  const labels: string[] = [];
  for (const t of ticks(scale)) {
    grid.push(`<line x1="${plot.x0}" y1="${n2(y(t))}" x2="${plot.x1}" y2="${n2(y(t))}"/>`);
    labels.push(text(plot.x0 - 16, y(t) + 8, fmt(t), 'end'));
  }
  spec.labels.forEach((label, i) => labels.push(text(plot.x0 + band * (i + 0.5), plot.y1 + 40, label)));
  const paths: string[] = [];
  const dots: string[] = [];
  spec.series.forEach((s, j) => {
    const pts = spec.labels.map((_, i) => [plot.x0 + band * (i + 0.5), y(finite(s.values[i]))]);
    if (!pts.length) return;
    paths.push(
      `<polyline points="${pts.map(([px, py]) => `${n2(px)},${n2(py)}`).join(' ')}" style="fill:none;stroke:${theme.palette(j)};stroke-width:5;stroke-linejoin:round;stroke-linecap:round"/>`,
    );
    for (const [px, py] of pts)
      dots.push(`<circle cx="${n2(px)}" cy="${n2(py)}" r="7" style="fill:${theme.palette(j)}"/>`);
  });
  return [
    `<g data-part="grid" style="stroke:${theme.grid};stroke-width:1.5">${grid.join('')}</g>`,
    `<g data-part="lines">${paths.join('')}</g>`,
    `<g data-part="dots">${dots.join('')}</g>`,
    `<g data-part="labels" style="font-family:${theme.font};font-size:${FONT}px;fill:${theme.text}">${labels.join('')}</g>`,
  ];
}

function slices(spec: ChartSpec, theme: ChartTheme, hole: boolean): string[] {
  const values = spec.labels.map((_, i) => Math.max(0, finite(spec.series[0]?.values[i])));
  const total = values.reduce((a, b) => a + b, 0);
  const cx = 380;
  const cy = CHART_H / 2;
  const r = 270;
  const ri = hole ? r * 0.58 : 0;
  const pt = (rad: number, a: number) => `${n2(cx + rad * Math.cos(a))} ${n2(cy + rad * Math.sin(a))}`;
  const paths: string[] = [];
  let a = -Math.PI / 2;
  values.forEach((v, i) => {
    if (!total || v <= 0) return;
    const sweep = (v / total) * Math.PI * 2;
    const fill = `fill:${theme.palette(i)}`;
    if (sweep >= Math.PI * 2 - 1e-6) {
      // A whole circle: two half arcs (one arc cannot end where it starts).
      const ring = (rad: number) =>
        `M ${n2(cx - rad)} ${n2(cy)} A ${n2(rad)} ${n2(rad)} 0 1 1 ${n2(cx + rad)} ${n2(cy)} A ${n2(rad)} ${n2(rad)} 0 1 1 ${n2(cx - rad)} ${n2(cy)} Z`;
      paths.push(`<path d="${ring(r)}${hole ? ` ${ring(ri)}` : ''}" fill-rule="evenodd" style="${fill}"/>`);
    } else {
      const b = a + sweep;
      const large = sweep > Math.PI ? 1 : 0;
      const d = hole
        ? `M ${pt(r, a)} A ${n2(r)} ${n2(r)} 0 ${large} 1 ${pt(r, b)} L ${pt(ri, b)} A ${n2(ri)} ${n2(ri)} 0 ${large} 0 ${pt(ri, a)} Z`
        : `M ${n2(cx)} ${n2(cy)} L ${pt(r, a)} A ${n2(r)} ${n2(r)} 0 ${large} 1 ${pt(r, b)} Z`;
      // A thin gap between slices in the slide background color.
      paths.push(`<path d="${d}" style="${fill};stroke:var(--bg);stroke-width:3"/>`);
    }
    a += sweep;
  });
  const names = spec.labels.map((l, i) =>
    total ? `${l}  ${Math.round((values[i] / total) * 100)}%` : l,
  );
  const top = cy - ((names.length - 1) * 44) / 2;
  return [
    `<g data-part="slices">${paths.join('')}</g>`,
    `<g data-part="labels" style="font-family:${theme.font};font-size:${FONT}px;fill:${theme.text}">${legend(names, theme, 760, top + 8, true)}</g>`,
  ];
}

/**
 * The chart as one `<svg>` element: `data-kind="chart"`, the spec in `data-chart`, a
 * `viewBox` of 1200 × 675. `style`: the element's inline style (its box).
 */
export function renderChart(
  spec: ChartSpec,
  { theme = DEFAULT_CHART_THEME, style }: { theme?: ChartTheme; style?: string | null } = {},
): string {
  const multi = spec.series.length > 1 && spec.type !== 'pie' && spec.type !== 'donut';
  const top = multi ? 96 : 40;
  let body: string[];
  if (spec.type === 'pie' || spec.type === 'donut') body = slices(spec, theme, spec.type === 'donut');
  else if (spec.type === 'line') body = lines(spec, theme, { x0: 100, x1: CHART_W - 30, y0: top, y1: CHART_H - 70 });
  else if (spec.type === 'bar')
    body = bars(spec, theme, { x0: 200, x1: CHART_W - 40, y0: top, y1: CHART_H - 70 }, true);
  else body = bars(spec, theme, { x0: 100, x1: CHART_W - 30, y0: top, y1: CHART_H - 70 }, false);
  if (multi)
    body.push(
      `<g style="font-family:${theme.font};font-size:${FONT}px;fill:${theme.text}">${legend(
        spec.series.map((s) => s.name),
        theme,
        spec.type === 'bar' ? 200 : 100,
        44,
        false,
      )}</g>`,
    );
  const attrs = [
    'xmlns="http://www.w3.org/2000/svg"',
    'data-kind="chart"',
    `data-chart="${esc(JSON.stringify(spec))}"`,
    `viewBox="0 0 ${CHART_W} ${CHART_H}"`,
    style ? `style="${esc(style)}"` : '',
  ].filter(Boolean);
  return `<svg ${attrs.join(' ')}>${body.join('')}</svg>`;
}

/** Write a chart's spec and draw it again. Its box, id and other attributes stay. */
export function setChartSpec(src: DeckSource, id: string, spec: ChartSpec): DeckOpResult {
  const deck: Deck = typeof src === 'string' ? parseDeck(src) : src;
  const el = deck.element(id);
  if (!el || el.localName.toLowerCase() !== 'svg') return replaceElement(src, '', '');
  const template = el.ownerDocument.createElement('template');
  template.innerHTML = renderChart(spec, { style: el.getAttribute('style') });
  const next = template.content.firstElementChild!;
  for (const attr of el.attributes)
    if (!next.hasAttribute(attr.name) && attr.name !== 'data-el') next.setAttribute(attr.name, attr.value);
  return replaceElement(src, id, next.outerHTML);
}
