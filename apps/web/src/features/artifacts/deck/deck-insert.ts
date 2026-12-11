/**
 * Markup for what the insert bar adds to a slide (text box, image, video, video embed, table,
 * shape) and the table edits. Framework-free. Every new element is absolute at a box in slide
 * pixels, in the `kortix-deck` v1 shapes: `deck-model.insertElement` gives it its `data-el`.
 */
import { newId } from './deck-ids';
import {
  isSafeCssValue,
  parseDecls,
  parseDeck,
  replaceElement,
  serializeDeck,
  type DeckOpResult,
  type DeckSource,
  type ElementBox,
} from './deck-model';
import { SLIDE_H, SLIDE_W } from './deck-view';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The inline box declarations `deck-model.inlineBox` reads back. */
export function boxStyle(box: ElementBox): string {
  const r = (v: number) => Math.round(v * 100) / 100;
  const rot = box.rotate ? `;transform:rotate(${r(box.rotate)}deg)` : '';
  return `position:absolute;left:${r(box.x)}px;top:${r(box.y)}px;width:${r(box.w)}px;height:${r(box.h)}px${rot}`;
}

/** A box of `w × h` centered on the slide. */
export function centered(w: number, h: number): ElementBox {
  return { x: Math.round((SLIDE_W - w) / 2), y: Math.round((SLIDE_H - h) / 2), w, h, rotate: 0 };
}

// ---------------------------------------------------------------------------
// Text

export const TEXT_BOX = { w: 800, h: 120 };

/** A `.ts-body` text box at the slide center. */
export function textBoxHtml(text: string): string {
  const box = centered(TEXT_BOX.w, TEXT_BOX.h);
  return `<p class="ts-body" data-kind="text" style="${boxStyle(box)};margin:0">${esc(text)}</p>`;
}

// ---------------------------------------------------------------------------
// Image and video

export function imageHtml({ src, box, alt }: { src: string; box: ElementBox; alt: string }): string {
  return `<img data-kind="image" src="${esc(src)}" alt="${esc(alt)}" style="${boxStyle(box)};object-fit:contain">`;
}

/**
 * An uploaded video. No `controls` and no `autoplay`: on the stage it is a still (its poster);
 * Present shows it with controls.
 */
export function videoHtml({
  src,
  poster,
  box,
}: {
  src: string;
  poster: string | null;
  box: ElementBox;
}): string {
  const p = poster ? ` poster="${esc(poster)}"` : '';
  return `<video data-kind="video" src="${esc(src)}"${p} preload="metadata" playsinline style="${boxStyle(box)};object-fit:contain;background:#000"></video>`;
}

export interface VideoEmbed {
  provider: 'youtube' | 'vimeo';
  id: string;
  /** The player URL Present frames. */
  embed: string;
  /** The thumbnail; null when it must be asked for (Vimeo oEmbed). */
  poster: string | null;
  /** The video's page, for oEmbed. */
  page: string;
}

const YT_ID = /^[\w-]{11}$/;

/** A YouTube or Vimeo link as an embed; null for anything else. */
export function parseVideoUrl(input: string): VideoEmbed | null {
  const raw = input.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  let yt: string | null = null;
  if (host === 'youtu.be') yt = parts[0] ?? null;
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (parts[0] === 'watch') yt = url.searchParams.get('v');
    else if (['shorts', 'embed', 'live', 'v'].includes(parts[0] ?? '')) yt = parts[1] ?? null;
  }
  if (yt) {
    if (!YT_ID.test(yt)) return null;
    return {
      provider: 'youtube',
      id: yt,
      embed: `https://www.youtube-nocookie.com/embed/${yt}`,
      poster: `https://i.ytimg.com/vi/${yt}/hqdefault.jpg`,
      page: `https://www.youtube.com/watch?v=${yt}`,
    };
  }
  let vimeo: string | null = null;
  if (host === 'vimeo.com') vimeo = parts[0] ?? null;
  else if (host === 'player.vimeo.com' && parts[0] === 'video') vimeo = parts[1] ?? null;
  if (vimeo && /^\d{3,12}$/.test(vimeo))
    return {
      provider: 'vimeo',
      id: vimeo,
      embed: `https://player.vimeo.com/video/${vimeo}`,
      poster: null,
      page: `https://vimeo.com/${vimeo}`,
    };
  return null;
}

/** A poster for an embed whose thumbnail could not be read: dark, with a play glyph. */
export const NEUTRAL_POSTER = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900"><rect width="1600" height="900" fill="#1d1f24"/><circle cx="800" cy="450" r="96" fill="#ffffff" fill-opacity=".14"/><path d="M770 400 L860 450 L770 500 Z" fill="#ffffff"/></svg>',
)}`;

/** A video embed on the slide: its poster image, `data-kind="video"`, the player in `data-src`. */
export function embedHtml(embed: VideoEmbed, poster: string, box: ElementBox): string {
  return `<img data-kind="video" data-provider="${embed.provider}" data-src="${esc(embed.embed)}" src="${esc(poster)}" alt="" style="${boxStyle(box)};object-fit:cover">`;
}

// ---------------------------------------------------------------------------
// Table

export const TABLE_MAX = 8;
const TABLE_W = 1200;
const ROW_H = 80;

const CELL = 'padding:16px 24px;text-align:left;vertical-align:middle;color:var(--ink)';
export const TH_STYLE = `${CELL};font:600 28px/1.3 var(--font-body);background:color-mix(in srgb,var(--accent) 14%,transparent);border-bottom:3px solid var(--accent)`;
export const TD_STYLE = `${CELL};font:400 28px/1.3 var(--font-body);border-bottom:1px solid color-mix(in srgb,var(--ink) 14%,transparent)`;

const clampN = (n: number) => Math.max(1, Math.min(TABLE_MAX, Math.round(n) || 1));

/** A table of `rows × cols` (the first row a header) centered on the slide. */
export function tableHtml(rows: number, cols: number): string {
  const r = clampN(rows);
  const c = clampN(cols);
  const box = centered(TABLE_W, r * ROW_H);
  const row = (tag: 'th' | 'td', style: string) =>
    `<tr>${`<${tag}${tag === 'th' ? ' scope="col"' : ''} style="${style}"></${tag}>`.repeat(c)}</tr>`;
  const body = r > 1 ? `<tbody>${row('td', TD_STYLE).repeat(r - 1)}</tbody>` : '';
  return `<table data-kind="table" style="${boxStyle(box)};border-collapse:collapse;table-layout:fixed"><thead>${row('th', TH_STYLE)}</thead>${body}</table>`;
}

export interface Cell {
  row: number;
  col: number;
}

/** The table's own rows (not those of a table nested in a cell), in order. */
function rowsOf(table: Element): Element[] {
  return [...table.querySelectorAll('tr')].filter((tr) => tr.closest('table') === table);
}

export function tableShape(table: Element): { rows: number; cols: number } {
  const rows = rowsOf(table);
  return { rows: rows.length, cols: Math.max(0, ...rows.map((r) => r.children.length)) };
}

export function cellAt(table: Element, { row, col }: Cell): Element | null {
  return rowsOf(table)[row]?.children[col] ?? null;
}

/** A `td` or `th`'s place in its table; null for anything else. */
export function cellOf(node: Element): Cell | null {
  const tag = node.localName.toLowerCase();
  if (tag !== 'td' && tag !== 'th') return null;
  const tr = node.parentElement;
  const table = tr?.closest('table');
  if (!tr || !table) return null;
  return { row: rowsOf(table).indexOf(tr), col: [...tr.children].indexOf(node) };
}

/** Tab (or ⇧Tab) from `cell`: the next cell, `add-row` after the last one, null before the first. */
export function nextCell(
  shape: { rows: number; cols: number },
  cell: Cell,
  back: boolean,
): Cell | 'add-row' | null {
  const at = cell.row * shape.cols + cell.col + (back ? -1 : 1);
  if (at < 0) return null;
  if (at >= shape.rows * shape.cols) return back ? null : 'add-row';
  return { row: Math.floor(at / shape.cols), col: at % shape.cols };
}

/** An empty cell like `like` (same tag and style, nothing else). */
function emptyCell(like: Element, tag?: string): Element {
  const cell = like.ownerDocument.createElement(tag ?? like.localName);
  if (cell.localName.toLowerCase() === 'th') cell.setAttribute('scope', 'col');
  const style = tag && tag !== like.localName ? TD_STYLE : like.getAttribute('style');
  if (style) cell.setAttribute('style', style);
  return cell;
}

/** An empty body row like `like` (a header row becomes a row of `td`). */
function emptyRow(like: Element): Element {
  const tr = like.ownerDocument.createElement('tr');
  const header = like.parentElement?.localName.toLowerCase() === 'thead';
  for (const c of like.children) tr.appendChild(emptyCell(c, header ? 'td' : undefined));
  return tr;
}

function bodyOf(table: Element): Element {
  let body = [...table.children].find((c) => c.localName.toLowerCase() === 'tbody');
  if (!body) {
    body = table.ownerDocument.createElement('tbody');
    table.appendChild(body);
  }
  return body;
}

/**
 * The table's box height follows its row count (rows keep their height), so the selection frame
 * and the saved box match the table drawn.
 */
function fitRows(table: Element, before: number): void {
  const after = rowsOf(table).length;
  const style = table.getAttribute('style') ?? '';
  const m = /(^|;)\s*height\s*:\s*([\d.]+)px/i.exec(style);
  if (!m || !before || after === before) return;
  const h = Math.round((Number(m[2]) * after) / before);
  table.setAttribute('style', style.replace(m[0], `${m[1]}height:${h}px`));
}

/** Add an empty row at the end of the body (Tab in the last cell). Edits `table` in place. */
export function appendTableRow(table: Element): Element {
  const rows = rowsOf(table);
  const row = emptyRow(rows[rows.length - 1]);
  bodyOf(table).appendChild(row);
  fitRows(table, rows.length);
  return row;
}

export type TableOp = 'rowAbove' | 'rowBelow' | 'colLeft' | 'colRight' | 'deleteRow' | 'deleteCol';

const unchanged = (src: DeckSource): DeckOpResult => ({
  html: typeof src === 'string' ? src : serializeDeck(src),
  slides: [],
});

/** Insert or delete a row or column at `cell` of table `id`. The last row or column stays. */
export function tableEdit(src: DeckSource, id: string, op: TableOp, cell: Cell): DeckOpResult {
  const deck = typeof src === 'string' ? parseDeck(src) : src;
  const source = deck.element(id);
  if (!source || source.localName.toLowerCase() !== 'table') return unchanged(src);
  const table = source.cloneNode(true) as Element;
  const rows = rowsOf(table);
  const tr = rows[cell.row];
  if (!tr || cell.col < 0 || cell.col >= tr.children.length) return unchanged(src);
  const inHead = tr.parentElement?.localName.toLowerCase() === 'thead';
  switch (op) {
    case 'rowAbove':
    case 'rowBelow': {
      if (op === 'rowBelow' && inHead) {
        const body = bodyOf(table);
        body.insertBefore(emptyRow(tr), body.firstElementChild);
        break;
      }
      const row = inHead ? emptyHeadRow(tr) : emptyRow(tr);
      tr.parentElement!.insertBefore(row, op === 'rowAbove' ? tr : tr.nextSibling);
      break;
    }
    case 'colLeft':
    case 'colRight':
      for (const r of rows) {
        const ref = r.children[Math.min(cell.col, r.children.length - 1)];
        if (!ref) continue;
        r.insertBefore(emptyCell(ref), op === 'colLeft' ? ref : ref.nextSibling);
      }
      break;
    case 'deleteRow': {
      if (rows.length <= 1) return unchanged(src);
      const group = tr.parentElement!;
      tr.remove();
      if (group !== table && !group.children.length) group.remove();
      break;
    }
    case 'deleteCol':
      if (tableShape(table).cols <= 1) return unchanged(src);
      for (const r of rows) r.children[cell.col]?.remove();
      break;
  }
  fitRows(table, rows.length);
  return replaceElement(deck, id, table.outerHTML);
}

/** An empty header row like `like`. */
function emptyHeadRow(like: Element): Element {
  const tr = like.ownerDocument.createElement('tr');
  for (const c of like.children) tr.appendChild(emptyCell(c));
  return tr;
}

// ---------------------------------------------------------------------------
// Replace image

/**
 * Image `id` shows `path` instead: the element itself when it is an `<img>`, else its first
 * `<img>` (a layout's image frame, `div.media[data-kind=image]`). The box stays.
 */
export function replaceImage(src: DeckSource, id: string, path: string, alt: string): DeckOpResult {
  const deck = typeof src === 'string' ? parseDeck(src) : src;
  const source = deck.element(id);
  if (!source) return unchanged(src);
  const next = source.cloneNode(true) as Element;
  const img = next.localName.toLowerCase() === 'img' ? next : next.querySelector('img');
  if (!img) return unchanged(src);
  img.setAttribute('src', path);
  img.setAttribute('alt', alt);
  img.removeAttribute('srcset');
  return replaceElement(deck, id, next.outerHTML);
}

// ---------------------------------------------------------------------------
// Shapes

export const SHAPES = ['rect', 'rounded', 'ellipse', 'triangle', 'line', 'arrow', 'star'] as const;
export type ShapeKind = (typeof SHAPES)[number];

const FILL = 'fill:var(--accent);stroke:none';
const STROKE = 'fill:none;stroke:var(--accent);stroke-width:4px;stroke-linecap:round';
const ROUND = 32;

const SIZES: Record<ShapeKind, { w: number; h: number }> = {
  rect: { w: 480, h: 320 },
  rounded: { w: 480, h: 320 },
  ellipse: { w: 400, h: 400 },
  triangle: { w: 400, h: 360 },
  line: { w: 600, h: 40 },
  arrow: { w: 600, h: 40 },
  star: { w: 400, h: 400 },
};

/** Five-point star in a 100 × 100 box. */
const STAR = (() => {
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const r = i % 2 ? 20 : 50;
    pts.push(`${Math.round((50 + r * Math.cos(a)) * 100) / 100},${Math.round((52.5 + r * Math.sin(a)) * 100) / 100}`);
  }
  return pts.join(' ');
})();

/**
 * A shape as an inline `<svg data-kind="shape" data-shape>` at the slide center. Area shapes
 * use a 100 × 100 `viewBox` with `preserveAspectRatio="none"`, so a resize stretches them. The
 * rounded rectangle and the arrow draw in percent units instead: their corners and head keep
 * their size at any box. Fill: the theme accent, no stroke; line and arrow: a 4px accent stroke.
 */
export function shapeHtml(kind: ShapeKind): string {
  const box = centered(SIZES[kind].w, SIZES[kind].h);
  const style = `${boxStyle(box)};overflow:visible`;
  const svg = (attrs: string, body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" data-kind="shape" ${attrs} style="${style}">${body}</svg>`;
  const stretch = 'viewBox="0 0 100 100" preserveAspectRatio="none"';
  switch (kind) {
    case 'rect':
      return svg(`data-shape="rect" ${stretch}`, `<rect width="100" height="100" style="${FILL}"/>`);
    case 'rounded':
      return svg(
        `data-shape="rect" data-radius="${ROUND}"`,
        `<rect width="100%" height="100%" rx="${ROUND}" style="${FILL}"/>`,
      );
    case 'ellipse':
      return svg(`data-shape="ellipse" ${stretch}`, `<ellipse cx="50" cy="50" rx="50" ry="50" style="${FILL}"/>`);
    case 'triangle':
      return svg(`data-shape="triangle" ${stretch}`, `<polygon points="50,0 100,100 0,100" style="${FILL}"/>`);
    case 'star':
      return svg(`data-shape="star" ${stretch}`, `<polygon points="${STAR}" style="${FILL}"/>`);
    case 'line':
      return svg(
        'data-shape="line"',
        `<line x1="0" y1="50%" x2="100%" y2="50%" style="${STROKE}"/>`,
      );
    case 'arrow': {
      const id = `kx-arrow-${newId()}`;
      return svg(
        'data-shape="arrow"',
        `<defs><marker id="${id}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" style="fill:var(--accent)"/></marker></defs><line x1="0" y1="50%" x2="100%" y2="50%" marker-end="url(#${id})" style="${STROKE}"/>`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Shape and image properties (the properties panel)

export interface ShapeProps {
  /** CSS color, or `none`. */
  fill: string | null;
  stroke: string | null;
  /** In px. */
  strokeWidth: number | null;
  /** Corner radius in px for a rectangle; null for other shapes or a square-cornered one. */
  radius: number | null;
}

const DRAWN = 'rect, ellipse, circle, polygon, polyline, line, path';

/** The parts a shape draws (not an arrowhead marker or a gradient). */
function drawnParts(svg: Element): Element[] {
  return [...svg.querySelectorAll(DRAWN)].filter((p) => !p.closest('marker, defs, pattern, clipPath, mask'));
}

const writeStyle = (el: Element, patch: Record<string, string | null>) => {
  const decls = parseDecls(el.getAttribute('style') ?? '');
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) decls.delete(k);
    else decls.set(k, v);
  }
  if (decls.size) el.setAttribute('style', [...decls].map(([k, v]) => `${k}:${v}`).join(';'));
  else el.removeAttribute('style');
};

/** The fill, stroke and radius of an inline-SVG shape, read from its first drawn part. Null for any other element. */
export function shapeProps(el: Element): ShapeProps | null {
  if (el.localName.toLowerCase() !== 'svg') return null;
  const part = drawnParts(el)[0];
  if (!part) return null;
  const style = parseDecls(part.getAttribute('style') ?? '');
  const width = parseFloat(style.get('stroke-width') ?? part.getAttribute('stroke-width') ?? '');
  const radius = el.getAttribute('data-shape') === 'rect' && el.hasAttribute('data-radius')
    ? Number(el.getAttribute('data-radius')) || 0
    : null;
  return {
    fill: style.get('fill') ?? part.getAttribute('fill'),
    stroke: style.get('stroke') ?? part.getAttribute('stroke'),
    strokeWidth: Number.isFinite(width) ? width : null,
    radius,
  };
}

/**
 * Write a shape's fill, stroke color and width on its drawn parts (the SVG, not CSS on the
 * wrapper). Strokes keep their width when the box stretches (`vector-effect`). A line's arrowhead
 * takes the stroke color. A radius turns a rectangle into a rounded one: it draws in percent
 * units from then on, so the corners keep their size at any box.
 */
export function setShapeProps(src: DeckSource, id: string, props: Partial<ShapeProps>): DeckOpResult {
  const deck = typeof src === 'string' ? parseDeck(src) : src;
  const source = deck.element(id);
  if (!source || source.localName.toLowerCase() !== 'svg') return unchanged(src);
  for (const v of [props.fill, props.stroke]) if (v && !isSafeCssValue(v)) return unchanged(src);
  const svg = source.cloneNode(true) as Element;
  const parts = drawnParts(svg);
  if (!parts.length) return unchanged(src);
  for (const part of parts) {
    const patch: Record<string, string | null> = {};
    if (props.fill !== undefined) patch.fill = props.fill ?? 'none';
    if (props.stroke !== undefined) patch.stroke = props.stroke ?? 'none';
    if (props.strokeWidth !== undefined)
      patch['stroke-width'] = props.strokeWidth === null ? null : `${Math.max(0, props.strokeWidth)}px`;
    if (props.stroke !== undefined || props.strokeWidth !== undefined) patch['vector-effect'] = 'non-scaling-stroke';
    writeStyle(part, patch);
  }
  if (props.stroke) for (const head of svg.querySelectorAll('marker path')) writeStyle(head, { fill: props.stroke });
  if (props.radius !== undefined && svg.getAttribute('data-shape') === 'rect') {
    const r = Math.max(0, Math.round((props.radius ?? 0) * 100) / 100);
    const rect = svg.querySelector('rect');
    if (rect) {
      if (svg.hasAttribute('viewBox')) {
        svg.removeAttribute('viewBox');
        svg.removeAttribute('preserveAspectRatio');
        rect.setAttribute('width', '100%');
        rect.setAttribute('height', '100%');
      }
      rect.setAttribute('rx', String(r));
      svg.setAttribute('data-radius', String(r));
    }
  }
  return replaceElement(deck, id, svg.outerHTML);
}

/** `object-fit` of an image: on the element when it is an `<img>`, else on its first `<img>` (a frame). */
export function setImageFit(src: DeckSource, id: string, fit: 'fill' | 'contain' | 'cover'): DeckOpResult {
  const deck = typeof src === 'string' ? parseDeck(src) : src;
  const source = deck.element(id);
  if (!source) return unchanged(src);
  const next = source.cloneNode(true) as Element;
  const img = next.localName.toLowerCase() === 'img' ? next : next.querySelector('img');
  if (!img) return unchanged(src);
  writeStyle(img, { 'object-fit': fit });
  return replaceElement(deck, id, next.outerHTML);
}
