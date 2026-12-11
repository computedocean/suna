/**
 * Measure a deck for export. The deck renders in a hidden `<iframe sandbox="allow-same-origin">`
 * (no scripts) at 1920 × 1080, one slide at a time, the same document the stage draws. Every
 * `data-el` element is read back with its computed style: box (unrotated, about its on-screen
 * center), rotation, paint order, and per kind the runs of its text, the cells of its table, the
 * bytes of its picture or the geometry of its shape. Colors are read as computed values, so
 * `var(--x)`, `color-mix()` and `oklch()` arrive resolved to sRGB. What PowerPoint has no word for
 * (a chart, an svg, a gradient) is drawn to a PNG through SVG `foreignObject`.
 *
 * No React. `measureSlideElement` and friends take any document, so the same code can run in a
 * headless browser page as well as in the editor's frame.
 */
import type {
  MeasuredBorder,
  MeasuredCell,
  MeasuredDeck,
  MeasuredElement,
  MeasuredParagraph,
  MeasuredRun,
  MeasuredSlide,
  ShapeGeometry,
  Sides,
} from './deck-export-pptx';
import { SLIDE_H_PX, SLIDE_W_PX } from './deck-export-pptx';
import { elementKind, parseDeck, type ElementBox } from './deck-model';
import { safeLink } from './deck-print';
import { measureBox, levelElements } from './deck-stage-dom';
import { showStageSlide, stageSrcdoc } from './deck-stage-sync';

export class ExportAborted extends Error {
  constructor() {
    super('Export cancelled');
    this.name = 'AbortError';
  }
}

const check = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new ExportAborted();
};

// ---------------------------------------------------------------------------
// Colors

let colorCanvas: CanvasRenderingContext2D | null = null;
const colorCache = new Map<string, string>();

/**
 * A computed CSS color as `rgba(r, g, b, a)` in sRGB. `rgb()`/`rgba()` are read directly; any
 * other form the browser computes (`oklch()`, `color(srgb …)`, `oklab()`) is painted to one
 * canvas pixel and read back. Empty when the color does not paint.
 */
export function resolveColor(value: string): string {
  const v = value.trim();
  if (!v || v === 'none' || v === 'transparent' || v.startsWith('url(')) return '';
  const cached = colorCache.get(v);
  if (cached !== undefined) return cached;
  let out = '';
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(v);
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (parts.length >= 3 && parts.every(Number.isFinite)) out = `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${parts[3] ?? 1})`;
  }
  if (!out) {
    colorCanvas ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const ctx = colorCanvas;
    if (ctx) {
      ctx.canvas.width = 1;
      ctx.canvas.height = 1;
      // A value the canvas refuses leaves fillStyle as it was: two different starting colors
      // tell a refused value (each keeps its own) from a real one (both become it).
      ctx.fillStyle = '#000';
      ctx.fillStyle = v;
      const fromBlack = ctx.fillStyle;
      ctx.fillStyle = '#fff';
      ctx.fillStyle = v;
      if (ctx.fillStyle === fromBlack) {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        out = a === 0 ? '' : `rgba(${r}, ${g}, ${b}, ${Math.round((a / 255) * 1000) / 1000})`;
      }
    }
  }
  colorCache.set(v, out);
  return out;
}

/** `color` with its alpha multiplied by `factor`. */
function fade(color: string, factor: number): string {
  if (!color || factor >= 1) return color;
  const m = /^rgba\(([^,]+), ([^,]+), ([^,]+), ([^)]+)\)$/.exec(color);
  if (!m) return color;
  return `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${Math.round(parseFloat(m[4]) * factor * 1000) / 1000})`;
}

// ---------------------------------------------------------------------------
// Assets

export interface AssetReader {
  /** The bytes at `url` as a data URL, any type (for the snapshot SVG). */
  dataUrl(url: string): Promise<string | null>;
  /** A picture for the pptx: png, jpeg or gif (other types are drawn to PNG), with its size. */
  picture(url: string): Promise<{ src: string; w: number; h: number } | null>;
  /** CSS text with every `url()` inlined as a data URL. */
  inlineCss(css: string): Promise<string>;
}

const blobToDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/**
 * Reads assets through the same URLs the stage shows: the artifact's signed view URL (no
 * cookies) or the editor's local preview of a file not saved yet. One read per URL.
 */
export function createAssetReader(signal?: AbortSignal): AssetReader {
  const raw = new Map<string, Promise<string | null>>();
  const pics = new Map<string, Promise<{ src: string; w: number; h: number } | null>>();
  const dataUrl = (url: string) => {
    if (url.startsWith('data:')) return Promise.resolve(url);
    let p = raw.get(url);
    if (!p) {
      p = fetch(url, { credentials: 'omit', signal })
        .then((r) => (r.ok ? r.blob() : null))
        .then((b) => (b ? blobToDataUrl(b) : null))
        .catch(() => null);
      raw.set(url, p);
    }
    return p;
  };
  const picture = (url: string) => {
    let p = pics.get(url);
    if (!p) {
      p = (async () => {
        const src = await dataUrl(url);
        if (!src) return null;
        const img = new Image();
        img.src = src;
        try {
          await img.decode();
        } catch {
          return null;
        }
        const w = img.naturalWidth || 300;
        const h = img.naturalHeight || 150;
        if (/^data:image\/(png|jpe?g|gif);/i.test(src)) return { src, w, h };
        // webp, svg, avif…: PowerPoint does not read them everywhere. Draw to PNG.
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d')?.drawImage(img, 0, 0, w, h);
        return { src: canvas.toDataURL('image/png'), w, h };
      })();
      pics.set(url, p);
    }
    return p;
  };
  const inlineCss = async (css: string) => {
    const urls = [...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)].map((m) => m[2]);
    const found = new Map<string, string | null>();
    await Promise.all([...new Set(urls)].map(async (u) => found.set(u, u.startsWith('data:') ? u : await dataUrl(u))));
    return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, _q: string, u: string) => {
      const d = found.get(u);
      return d ? `url("${d}")` : 'url("")';
    });
  };
  return { dataUrl, picture, inlineCss };
}

// ---------------------------------------------------------------------------
// The measure frame

export interface MeasureFrame {
  doc: Document;
  /** Show one slide (the others are display:none) and wait for its pictures. */
  show(slideId: string): Promise<void>;
  close(): void;
}

const FRAME_STYLE =
  'position:fixed;left:-40000px;top:0;width:1920px;height:1080px;border:0;opacity:0;pointer-events:none';

/** Open the deck in a hidden sandboxed frame (no scripts). Always `close()` it. */
export async function openMeasureFrame(html: string, baseUrl: string, signal?: AbortSignal): Promise<MeasureFrame> {
  const deck = parseDeck(html);
  const first = deck.slides()[0]?.id ?? null;
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = FRAME_STYLE;
  frame.srcdoc = stageSrcdoc(deck, baseUrl, first);
  const close = () => frame.remove();
  try {
    await loadFrame(frame, signal, 'The deck did not load');
    const doc = frame.contentDocument;
    if (!doc) throw new Error('The deck frame has no document');
    // Pictures load at once: the frame is off screen, where lazy pictures would wait forever.
    for (const img of doc.querySelectorAll('img[loading]')) img.removeAttribute('loading');
    await Promise.race([doc.fonts.ready, wait(10_000)]);
    return {
      doc,
      async show(slideId) {
        showStageSlide(doc, slideId);
        const slide = doc.querySelector(`body > section.slide[data-slide="${slideId}"]`);
        const imgs = slide ? [...slide.querySelectorAll('img')] : [];
        await Promise.race([Promise.all(imgs.map((i) => i.decode().catch(() => undefined))), wait(15_000)]);
        await Promise.race([doc.fonts.ready, wait(5_000)]);
      },
      close,
    };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Append `frame` and wait for its load, at most 30 s. An aborted `signal` rejects with
 * `ExportAborted`, before the frame is appended when it already is; every listener comes off.
 */
export function loadFrame(frame: HTMLIFrameElement, signal: AbortSignal | undefined, timeoutMessage: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ExportAborted());
      return;
    }
    const done = () => {
      clearTimeout(timer);
      frame.removeEventListener('load', onLoad);
      signal?.removeEventListener('abort', onAbort);
    };
    const onLoad = () => {
      done();
      resolve();
    };
    const onAbort = () => {
      done();
      reject(new ExportAborted());
    };
    const timer = setTimeout(() => {
      done();
      reject(new Error(timeoutMessage));
    }, 30_000);
    frame.addEventListener('load', onLoad);
    signal?.addEventListener('abort', onAbort);
    document.body.appendChild(frame);
  });
}

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Snapshots: a slide (or one element of it) drawn to PNG through SVG foreignObject.

export type SnapshotMode =
  /** The whole slide as shown. */
  | { kind: 'slide' }
  /** The slide without its elements: its background and unknown content. */
  | { kind: 'background' }
  /** One element alone, cropped to `crop` (slide px). */
  | { kind: 'element'; el: Element; crop: { x: number; y: number; w: number; h: number } }
  /** One element's own box (fill, gradient, shadow) without its text or child elements. */
  | { kind: 'decoration'; el: Element; crop: { x: number; y: number; w: number; h: number } };

const SNAP = 'data-kx-snap';
const SNAP_CSS = `
:where(a[href]){color:-webkit-link;text-decoration:underline}
html,body{margin:0!important;padding:0!important;width:1920px!important;height:1080px!important;overflow:hidden!important;background:transparent!important;display:block!important}
body>:not(section.slide){display:none!important}
body>section.slide{margin:0!important;display:var(--kx-display)}
section.slide>aside.notes{display:none!important}
[${SNAP}=root]{visibility:hidden!important;background:transparent!important;box-shadow:none!important;border-color:transparent!important}
[${SNAP}=root] [${SNAP}=on],[${SNAP}=root] [${SNAP}=deco]{visibility:visible!important}
[${SNAP}=bg] [data-el]{visibility:hidden!important}
[${SNAP}=deco],[${SNAP}=deco] *{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important}
[${SNAP}=deco] [data-el],[${SNAP}=deco] img,[${SNAP}=deco] svg,[${SNAP}=deco] video{visibility:hidden!important}
`;

/** Font CSS for the snapshot: the deck's stylesheet links (Google Fonts), latin faces, inlined. */
async function linkedFontCss(doc: Document, assets: AssetReader): Promise<string> {
  const hrefs = [...doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]')].map((l) => l.href);
  const parts = await Promise.all(
    hrefs.map(async (href) => {
      try {
        const r = await fetch(href, { credentials: 'omit' });
        if (!r.ok) return '';
        const css = await r.text();
        // Only the faces a latin deck draws: a Google Fonts sheet lists every script subset.
        const faces = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
        const kept = faces.filter((f) => !/unicode-range/i.test(f) || /U\+0000-00FF/i.test(f));
        return assets.inlineCss(kept.join('\n'));
      } catch {
        return '';
      }
    }),
  );
  return parts.join('\n');
}

export interface Snapshotter {
  /** A PNG data URL at `scale` × the CSS size. */
  png(slide: Element, mode: SnapshotMode, scale?: number): Promise<string>;
  /** A JPEG data URL (an opaque picture: a slide background) over `base` (a CSS color, default white). */
  jpeg(slide: Element, mode: SnapshotMode, scale?: number, base?: string): Promise<string>;
  canvas(slide: Element, mode: SnapshotMode, scale?: number): Promise<HTMLCanvasElement>;
}

/** Snapshots of slides in `doc` (the measure frame). Fonts and pictures are inlined once. */
export function createSnapshotter(doc: Document, assets: AssetReader): Snapshotter {
  let styles: Promise<string> | null = null;
  const sheetCss = () =>
    (styles ??= (async () => {
      const own = [...doc.querySelectorAll('head style')].filter((s) => s.id !== 'kx-stage').map((s) => s.textContent ?? '');
      const inlined = await assets.inlineCss(own.join('\n'));
      return `${await linkedFontCss(doc, assets)}\n${inlined}`;
    })());

  async function svgFor(slide: Element, mode: SnapshotMode, scale: number): Promise<{ svg: string; w: number; h: number }> {
    // Marks on the live slide, copied into the clone, then taken off again.
    const marks: [Element, string][] = [];
    if (mode.kind === 'element' || mode.kind === 'decoration') marks.push([slide, 'root'], [mode.el, mode.kind === 'element' ? 'on' : 'deco']);
    else if (mode.kind === 'background') marks.push([slide, 'bg']);
    for (const [el, v] of marks) el.setAttribute(SNAP, v);
    let clone: Element;
    try {
      clone = slide.cloneNode(true) as Element;
    } finally {
      for (const [el] of marks) el.removeAttribute(SNAP);
    }
    for (const n of clone.querySelectorAll('aside.notes, script')) n.remove();
    unrotateSnapshotClone(clone);
    // Pictures as data URLs: the SVG image loads nothing from outside.
    await Promise.all(
      [...clone.querySelectorAll('img')].map(async (img) => {
        img.removeAttribute('srcset');
        img.removeAttribute('loading');
        const src = img.getAttribute('src');
        const data = src ? await assets.dataUrl(new URL(src, doc.baseURI).href) : null;
        if (data) img.setAttribute('src', data);
        else img.removeAttribute('src');
      }),
    );
    await Promise.all(
      [...clone.querySelectorAll('video')].map(async (video) => {
        const poster = video.getAttribute('poster');
        const img = clone.ownerDocument.createElement('img');
        for (const attr of video.attributes) if (!['src', 'poster', 'controls', 'autoplay'].includes(attr.name)) img.setAttribute(attr.name, attr.value);
        const data = poster ? await assets.dataUrl(new URL(poster, doc.baseURI).href) : null;
        if (data) img.setAttribute('src', data);
        if (!img.style.objectFit) img.style.objectFit = 'contain';
        video.replaceWith(img);
      }),
    );
    await Promise.all(
      [...clone.querySelectorAll<HTMLElement>('[style*="url("]')].map(async (el) => {
        el.setAttribute('style', await assets.inlineCss(el.getAttribute('style') ?? ''));
      }),
    );
    const display = doc.defaultView?.getComputedStyle(slide).display ?? 'block';
    const css = `${await sheetCss()}\n${SNAP_CSS.replace('var(--kx-display)', `${display}!important`)}`;
    const htmlAttrs = [...doc.documentElement.attributes]
      .filter((a) => !a.name.startsWith('xmlns'))
      .map((a) => ` ${a.name}="${escapeXml(a.value)}"`)
      .join('');
    const body = new XMLSerializer().serializeToString(clone);
    const style = new XMLSerializer().serializeToString(Object.assign(doc.createElement('style'), { textContent: css }));
    let x = 0;
    let y = 0;
    let w = SLIDE_W_PX;
    let h = SLIDE_H_PX;
    if (mode.kind === 'element' || mode.kind === 'decoration') ({ x, y, w, h } = mode.crop);
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w * scale}" height="${h * scale}" viewBox="${x} ${y} ${w} ${h}">` +
      `<foreignObject x="0" y="0" width="${SLIDE_W_PX}" height="${SLIDE_H_PX}">` +
      `<html xmlns="http://www.w3.org/1999/xhtml"${htmlAttrs}><head>${style}</head><body>${body}</body></html>` +
      '</foreignObject></svg>';
    return { svg, w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
  }

  async function canvas(slide: Element, mode: SnapshotMode, scale = 2): Promise<HTMLCanvasElement> {
    const { svg, w, h } = await svgFor(slide, mode, scale);
    const img = new Image();
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await img.decode();
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas');
    ctx.drawImage(img, 0, 0, w, h);
    return out;
  }

  return {
    canvas,
    async png(slide, mode, scale = 2) {
      return (await canvas(slide, mode, scale)).toDataURL('image/png');
    },
    async jpeg(slide, mode, scale = 1, base = '#fff') {
      // JPEG has no alpha: what the slide leaves clear would come out black.
      const drawn = await canvas(slide, mode, scale);
      const out = slide.ownerDocument.createElement('canvas');
      out.width = drawn.width;
      out.height = drawn.height;
      const ctx = out.getContext('2d')!;
      // White first, then the base (it may be see-through), then the slide.
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(drawn, 0, 0);
      return out.toDataURL('image/jpeg', 0.92);
    },
  };
}

/**
 * In a snapshot clone of one element (`data-kx-snap` on/deco), take the transform off the element
 * and every ancestor below the slide. The crop is the unrotated box (`cropOf`) and the pptx turns
 * the picture by the measured rotation: a rotated drawing would be turned twice.
 */
export function unrotateSnapshotClone(clone: Element): void {
  const target = clone.querySelector(`[${SNAP}=on],[${SNAP}=deco]`);
  for (let p: Element | null = target; p && p !== clone; p = p.parentElement)
    (p as HTMLElement).style.setProperty('transform', 'none', 'important');
}

const escapeXml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

// ---------------------------------------------------------------------------
// Text

const BLOCKS = new Set(['block', 'list-item', 'flex', 'grid', 'table', 'flow-root', 'table-row', 'table-cell', 'table-caption']);

function alignOf(cs: CSSStyleDeclaration): MeasuredParagraph['align'] {
  const a = cs.textAlign;
  const rtl = cs.direction === 'rtl';
  if (a === 'center' || a === '-webkit-center') return 'center';
  if (a === 'justify') return 'justify';
  if (a === 'right' || (a === 'end' && !rtl) || (a === 'start' && rtl)) return 'right';
  return 'left';
}

const px = (v: string) => parseFloat(v) || 0;

function decorations(node: Element, root: Element): { underline: boolean; strike: boolean } {
  let underline = false;
  let strike = false;
  for (let p: Element | null = node; p; p = p.parentElement) {
    const line = p.ownerDocument.defaultView!.getComputedStyle(p).textDecorationLine;
    if (line.includes('underline')) underline = true;
    if (line.includes('line-through')) strike = true;
    if (p === root) break;
  }
  return { underline, strike };
}

function transformText(text: string, cs: CSSStyleDeclaration): string {
  if (cs.textTransform === 'uppercase') return text.toUpperCase();
  if (cs.textTransform === 'lowercase') return text.toLowerCase();
  if (cs.textTransform === 'capitalize') return text.replace(/(^|\s)(\S)/g, (_, s: string, c: string) => s + c.toUpperCase());
  return text;
}

function runOf(text: string, parent: Element, root: Element, viewUrl: string): MeasuredRun {
  const cs = parent.ownerDocument.defaultView!.getComputedStyle(parent);
  const link = parent.closest('a[href]');
  const weight = parseInt(cs.fontWeight, 10);
  const run: MeasuredRun = {
    text: transformText(text, cs),
    font: cs.fontFamily,
    size: px(cs.fontSize),
    bold: Number.isFinite(weight) ? weight >= 600 : cs.fontWeight === 'bold',
    italic: cs.fontStyle === 'italic' || cs.fontStyle.startsWith('oblique'),
    ...decorations(parent, root),
    color: resolveColor(cs.color),
    letterSpacing: cs.letterSpacing === 'normal' ? 0 : px(cs.letterSpacing),
  };
  // The written href, never `.href`: that resolves against the signed view URL and would carry
  // its token into the file.
  if (link && root.contains(link)) {
    const href = safeLink(link.getAttribute('href'), viewUrl);
    if (href) run.link = href;
  }
  return run;
}

function paragraphProps(block: Element, root: Element): Omit<MeasuredParagraph, 'runs'> {
  const cs = block.ownerDocument.defaultView!.getComputedStyle(block);
  const p: Omit<MeasuredParagraph, 'runs'> = {
    align: alignOf(cs),
    lineHeight: cs.lineHeight === 'normal' ? null : px(cs.lineHeight),
    spaceBefore: block === root ? 0 : px(cs.marginTop),
    spaceAfter: block === root ? 0 : px(cs.marginBottom),
    level: 0,
  };
  if (block.localName === 'li' && cs.display === 'list-item' && cs.listStyleType !== 'none') {
    p.bullet = /disc|circle|square|disclosure/.test(cs.listStyleType) ? 'bullet' : 'number';
    let depth = -1;
    for (let q: Element | null = block; q && q !== root.parentElement; q = q.parentElement)
      if (q.localName === 'ul' || q.localName === 'ol') depth++;
    p.level = Math.max(0, depth);
  }
  return p;
}

/** Where a list item's text starts, as an indent per level from the text box's inset edge. */
function listIndent(li: Element, root: Element, level: number): number | undefined {
  const view = root.ownerDocument.defaultView!;
  const cs = view.getComputedStyle(root);
  const isList = root.localName === 'ul' || root.localName === 'ol';
  const r = root.getBoundingClientRect();
  // A transformed box (rotated, scaled) reads skewed rects: the list's own padding stands in.
  const plain = Math.abs(r.width - (root as HTMLElement).offsetWidth) < 1 && Math.abs(r.height - (root as HTMLElement).offsetHeight) < 1;
  const edge = r.left + px(cs.borderLeftWidth) + (isList ? 0 : px(cs.paddingLeft));
  const per = plain ? (li.getBoundingClientRect().left - edge) / (level + 1) : isList ? px(cs.paddingLeft) : 0;
  return per > 0 ? per : undefined;
}

/**
 * The text of `root` as paragraphs of styled runs, split where the browser starts a block or a
 * line break. Run colors are the element's own: the plan applies the element's opacity, once.
 */
export function paragraphsOf(root: Element, viewUrl: string = root.ownerDocument.baseURI): MeasuredParagraph[] {
  const view = root.ownerDocument.defaultView!;
  const out: { block: Element; runs: MeasuredRun[]; pre: boolean }[] = [];
  let cur: (typeof out)[number] | null = null;
  const start = (block: Element) => {
    cur = { block, runs: [], pre: false };
    out.push(cur);
    return cur;
  };
  const walk = (node: Node, block: Element) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        const parent = child.parentElement!;
        const cs = view.getComputedStyle(parent);
        const pre = /^pre/.test(cs.whiteSpace) || cs.whiteSpaceCollapse === 'preserve';
        const text = pre ? (child.nodeValue ?? '') : (child.nodeValue ?? '').replace(/[\t\n\r ]+/g, ' ');
        if (!text) continue;
        const lines = pre ? text.split('\n') : [text];
        lines.forEach((line, i) => {
          if (i > 0 || !cur || cur.block !== block) start(block);
          cur!.pre = pre;
          if (line) cur!.runs.push(runOf(line, parent, root, viewUrl));
        });
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      if (el.localName === 'br') {
        start(block);
        continue;
      }
      if (['script', 'style', 'aside', 'template'].includes(el.localName)) continue;
      const cs = view.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (BLOCKS.has(cs.display)) {
        cur = null;
        walk(el, el);
        cur = null;
      } else walk(el, block);
    }
  };
  walk(root, root);
  const paras: MeasuredParagraph[] = [];
  const blocks: Element[] = [];
  for (const p of out as { block: Element; runs: MeasuredRun[]; pre: boolean }[]) {
    const runs = p.runs.map((r) => ({ ...r }));
    if (!p.pre && runs.length) {
      runs[0].text = runs[0].text.replace(/^ +/, '');
      runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/ +$/, '');
    }
    const kept = runs.filter((r) => r.text);
    if (!kept.length) continue;
    const props = paragraphProps(p.block, root);
    if (props.bullet) {
      const indent = listIndent(p.block, root, props.level);
      if (indent) props.indent = indent;
    }
    paras.push({ ...props, runs: kept });
    blocks.push(p.block);
  }
  // Lines a <br> splits off one block: its margins sit above its first line and below its last.
  paras.forEach((p, i) => {
    if (i > 0 && blocks[i - 1] === blocks[i]) p.spaceBefore = 0;
    if (i < paras.length - 1 && blocks[i + 1] === blocks[i]) p.spaceAfter = 0;
  });
  return paras;
}

// ---------------------------------------------------------------------------
// Elements

interface Ctx {
  doc: Document;
  slide: Element;
  assets: AssetReader;
  snap: Snapshotter;
  order: number;
  /** Snapshots that failed: the parts left out. */
  missing: number;
  /** The signed view URL: links on its host never leave (the frame's base may differ). */
  viewUrl: string;
}

const rotationOf = (box: ElementBox) => Math.abs(box.rotate % 360) > 0.01;

function opacityOf(el: Element, slide: Element): number {
  let o = 1;
  const view = el.ownerDocument.defaultView!;
  for (let p: Element | null = el; p && p !== slide; p = p.parentElement) {
    const v = parseFloat(view.getComputedStyle(p).opacity);
    o *= Number.isFinite(v) ? v : 1;
  }
  return o;
}

/** Paint layer: in-flow below positioned (z auto), negative z below in-flow. */
function zOf(cs: CSSStyleDeclaration): number {
  if (cs.position === 'static') return -0.5;
  return cs.zIndex === 'auto' ? 0 : parseInt(cs.zIndex, 10) || 0;
}

function uniformBorder(cs: CSSStyleDeclaration): MeasuredBorder | undefined {
  const sides = ['Top', 'Right', 'Bottom', 'Left'] as const;
  const widths = sides.map((s) => (cs[`border${s}Style`] === 'none' ? 0 : px(cs[`border${s}Width`])));
  if (!widths.some((w) => w > 0)) return undefined;
  const color = resolveColor(cs.borderTopColor);
  return { width: Math.max(...widths), color };
}

function borderSide(cs: CSSStyleDeclaration, side: 'Top' | 'Right' | 'Bottom' | 'Left'): MeasuredBorder | null {
  if (cs[`border${side}Style`] === 'none' || cs[`border${side}Style`] === 'hidden') return null;
  const width = px(cs[`border${side}Width`]);
  const color = resolveColor(cs[`border${side}Color`]);
  return width > 0 && color ? { width, color } : null;
}

const sidesOf = (cs: CSSStyleDeclaration, kind: 'padding' | 'border'): Sides =>
  kind === 'padding'
    ? { t: px(cs.paddingTop), r: px(cs.paddingRight), b: px(cs.paddingBottom), l: px(cs.paddingLeft) }
    : {
        t: cs.borderTopStyle === 'none' ? 0 : px(cs.borderTopWidth),
        r: cs.borderRightStyle === 'none' ? 0 : px(cs.borderRightWidth),
        b: cs.borderBottomStyle === 'none' ? 0 : px(cs.borderBottomWidth),
        l: cs.borderLeftStyle === 'none' ? 0 : px(cs.borderLeftWidth),
      };

/** CSS PowerPoint cannot draw natively on a box: drawn as a picture behind the native content. */
const needsDecoration = (cs: CSSStyleDeclaration) =>
  cs.backgroundImage !== 'none' || cs.boxShadow !== 'none' || cs.filter !== 'none' || cs.backdropFilter !== 'none';

/** The unrotated box of `el` in slide px, with the element's transform taken off for the crop. */
function cropOf(el: HTMLElement, slide: Element): { x: number; y: number; w: number; h: number } {
  const chain: [HTMLElement, string, string][] = [];
  for (let p: Element | null = el; p && p !== slide; p = p.parentElement) {
    const h = p as HTMLElement;
    chain.push([h, h.style.getPropertyValue('transform'), h.style.getPropertyPriority('transform')]);
    h.style.setProperty('transform', 'none', 'important');
  }
  const r = el.getBoundingClientRect();
  const s = slide.getBoundingClientRect();
  for (const [h, t, priority] of chain) {
    h.style.removeProperty('transform');
    if (t) h.style.setProperty('transform', t, priority);
  }
  return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height };
}

/** A PNG of `el` alone, unrotated, at 2×. `deco`: its box only (fill, gradient, shadow). */
async function snapshotOf(el: HTMLElement, ctx: Ctx, deco = false): Promise<string | null> {
  const crop = cropOf(el, ctx.slide);
  // A shadow or a blur reaches outside the box: the decoration keeps its box (an approximation).
  try {
    return await ctx.snap.png(ctx.slide, deco ? { kind: 'decoration', el, crop } : { kind: 'element', el, crop }, 2);
  } catch {
    ctx.missing++;
    return null;
  }
}

async function measureText(el: HTMLElement, ctx: Ctx, box: ElementBox, cs: CSSStyleDeclaration, opacity: number, z: number): Promise<MeasuredElement[]> {
  const out: MeasuredElement[] = [];
  const paragraphs = paragraphsOf(el, ctx.viewUrl);
  const deco = needsDecoration(cs);
  if (deco) {
    const src = await snapshotOf(el, ctx, true);
    if (src) out.push({ kind: 'snapshot', id: `${el.dataset.el}-box`, box, z, order: ctx.order++, opacity: 1, src });
  }
  if (!paragraphs.length && !deco) {
    // A box with no text: a filled rectangle at most.
    const fill = resolveColor(cs.backgroundColor);
    const border = uniformBorder(cs);
    if (fill || border)
      out.push({ kind: 'shape', id: el.dataset.el ?? '', box, z, order: ctx.order++, opacity, shape: 'rect', fill, stroke: border, radius: px(cs.borderTopLeftRadius) || undefined });
    return out;
  }
  if (!paragraphs.length) return out;
  let contentTop: number | null = null;
  let singleLine = false;
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  const rr = range.getBoundingClientRect();
  if (!rotationOf(box) && rr.height > 0) contentTop = rr.top - el.getBoundingClientRect().top;
  const maxLine = Math.max(...paragraphs.map((p) => p.lineHeight ?? Math.max(...p.runs.map((r) => r.size)) * 1.25));
  singleLine = paragraphs.length === 1 && rr.height > 0 && rr.height < maxLine * 1.5;
  const pad = sidesOf(cs, 'padding');
  const brd = sidesOf(cs, 'border');
  const listRoot = (el.localName === 'ul' || el.localName === 'ol') && paragraphs.some((p) => p.bullet && p.indent);
  // Flex or table-cell centering draws the text below its padding: keep it where it drew.
  const padTop = pad.t + brd.t;
  // The range starts at the glyphs, half a leading below the line box: compare like with like.
  const first = paragraphs[0];
  const firstSize = Math.max(...first.runs.map((r) => r.size));
  const halfLeading = Math.max(0, ((first.lineHeight ?? firstSize * 1.2) - firstSize * 1.2) / 2);
  const drop = contentTop === null ? 0 : contentTop - halfLeading - padTop;
  const top = padTop + (drop > 2 ? drop : 0);
  out.push({
    kind: 'text',
    id: el.dataset.el ?? '',
    box,
    z,
    order: ctx.order++,
    opacity,
    paragraphs,
    // A list's own left padding is its bullets' indent (`listIndent`), not the box inset.
    padding: { t: top, r: pad.r + brd.r, b: pad.b + brd.b, l: (listRoot ? 0 : pad.l) + brd.l },
    valign: 'top',
    singleLine,
    ...(deco ? {} : { fill: resolveColor(cs.backgroundColor) || undefined, border: uniformBorder(cs), radius: px(cs.borderTopLeftRadius) || undefined }),
  });
  return out;
}

function cellValign(cs: CSSStyleDeclaration): MeasuredCell['valign'] {
  if (cs.verticalAlign === 'middle') return 'middle';
  if (cs.verticalAlign === 'bottom') return 'bottom';
  return 'top';
}

function measureTable(table: HTMLTableElement, ctx: Ctx, box: ElementBox, opacity: number, z: number): MeasuredElement {
  const view = table.ownerDocument.defaultView!;
  const rows = [...table.rows];
  // Column grid with spans, as the browser laid it out.
  const taken: boolean[][] = [];
  const widths: number[] = [];
  const outRows = rows.map((tr, ri) => {
    taken[ri] ??= [];
    let col = 0;
    const cells = [...tr.cells].map((td) => {
      while (taken[ri][col]) col++;
      const colspan = Math.max(1, td.colSpan || 1);
      const rowspan = Math.max(1, td.rowSpan || 1);
      for (let r = ri; r < ri + rowspan; r++) {
        taken[r] ??= [];
        for (let c = col; c < col + colspan; c++) taken[r][c] = true;
      }
      if (colspan === 1 && widths[col] === undefined) widths[col] = td.offsetWidth;
      col += colspan;
      const cs = view.getComputedStyle(td);
      let fill = resolveColor(cs.backgroundColor);
      for (let p: Element | null = td.parentElement; !fill && p && p !== table.parentElement; p = p.parentElement)
        fill = resolveColor(view.getComputedStyle(p).backgroundColor);
      return {
        paragraphs: paragraphsOf(td, ctx.viewUrl),
        colspan,
        rowspan,
        padding: sidesOf(cs, 'padding'),
        valign: cellValign(cs),
        fill: fill || undefined,
        borders: [borderSide(cs, 'Top'), borderSide(cs, 'Right'), borderSide(cs, 'Bottom'), borderSide(cs, 'Left')] as const,
      } satisfies MeasuredCell;
    });
    return { height: tr.offsetHeight, cells };
  });
  const cols = Math.max(widths.length, ...taken.map((r) => r.length));
  const known = widths.filter((w) => w !== undefined).reduce((a, b) => a + b, 0);
  const missing = Array.from({ length: cols }, (_, i) => i).filter((i) => widths[i] === undefined);
  const share = missing.length ? Math.max(0, box.w - known) / missing.length : 0;
  const colWidths = Array.from({ length: cols }, (_, i) => widths[i] ?? share);
  return { kind: 'table', id: table.dataset.el ?? '', box, z, order: ctx.order++, opacity, colWidths, rows: outRows };
}

const SHAPES = new Set<ShapeGeometry>(['rect', 'ellipse', 'triangle', 'star', 'line', 'arrow']);

function measureSvgShape(svg: SVGSVGElement, box: ElementBox, opacity: number, z: number, order: number): MeasuredElement | null {
  const kind = svg.getAttribute('data-shape') as ShapeGeometry | null;
  if (!kind || !SHAPES.has(kind)) return null;
  // The drawn part, never a marker or gradient in `<defs>` (an arrow's head comes first in the file).
  const part = [...svg.querySelectorAll('rect, ellipse, circle, polygon, line, path')].find((p) => !p.closest('defs, marker, pattern, clipPath, mask'));
  if (!part) return null;
  const view = svg.ownerDocument.defaultView!;
  const cs = view.getComputedStyle(part);
  const fill = cs.fill.startsWith('url(') ? '' : fade(resolveColor(cs.fill), parseFloat(cs.fillOpacity) || 1);
  const strokeColor = cs.stroke.startsWith('url(') ? '' : fade(resolveColor(cs.stroke), parseFloat(cs.strokeOpacity) || 1);
  const strokeWidth = px(cs.strokeWidth);
  const radius = kind === 'rect' && svg.hasAttribute('data-radius') ? Number(svg.getAttribute('data-radius')) || 0 : 0;
  return {
    kind: 'shape',
    id: svg.dataset.el ?? '',
    box,
    z,
    order,
    opacity,
    shape: kind,
    fill: fill || undefined,
    stroke: strokeColor && strokeWidth > 0 ? { color: strokeColor, width: strokeWidth } : undefined,
    ...(radius ? { radius } : {}),
  };
}

function measureDivShape(el: HTMLElement, cs: CSSStyleDeclaration, box: ElementBox, opacity: number, z: number, order: number): MeasuredElement | null {
  const kind = (el.getAttribute('data-shape') ?? 'rect') as ShapeGeometry;
  if (kind !== 'rect' && kind !== 'ellipse') return null;
  const radius = px(cs.borderTopLeftRadius);
  const round = kind === 'ellipse' || cs.borderTopLeftRadius === '50%' || radius >= Math.min(box.w, box.h) / 2;
  return {
    kind: 'shape',
    id: el.dataset.el ?? '',
    box,
    z,
    order,
    opacity,
    shape: round && (kind === 'ellipse' || box.w === box.h || cs.borderTopLeftRadius.endsWith('%')) ? 'ellipse' : 'rect',
    fill: resolveColor(cs.backgroundColor) || undefined,
    stroke: uniformBorder(cs),
    ...(radius && !round ? { radius } : {}),
  };
}

async function measureImage(el: HTMLElement, ctx: Ctx, opacity: number, z: number): Promise<MeasuredElement | null> {
  const view = el.ownerDocument.defaultView!;
  const img = (el.localName === 'img' ? el : el.querySelector('img')) as HTMLImageElement | null;
  const video = (el.localName === 'video' ? el : el.querySelector('video')) as HTMLVideoElement | null;
  const target = img ?? video;
  if (!target) return null;
  const url = img ? img.currentSrc || img.src : video?.poster;
  const pic = url ? await ctx.assets.picture(url) : null;
  if (!pic) return null;
  const box = measureBox(target, ctx.slide);
  const fit = view.getComputedStyle(target).objectFit;
  return {
    kind: 'image',
    id: el.dataset.el ?? '',
    box,
    z,
    order: ctx.order++,
    opacity,
    src: pic.src,
    natural: { w: pic.w, h: pic.h },
    fit: fit === 'cover' ? 'cover' : fit === 'contain' || fit === 'scale-down' || (video && !img) ? 'contain' : 'fill',
    ...(img?.alt ? { alt: img.alt } : {}),
  };
}

async function measureElement(el: HTMLElement, ctx: Ctx, zParent: number | null): Promise<MeasuredElement[]> {
  const view = el.ownerDocument.defaultView!;
  const cs = view.getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden') return [];
  const box = measureBox(el, ctx.slide);
  if (box.w <= 0 && box.h <= 0) return [];
  const opacity = opacityOf(el, ctx.slide);
  if (opacity <= 0) return [];
  const z = zParent ?? zOf(cs);
  const kind = elementKind(el);
  const snapshot = async (): Promise<MeasuredElement[]> => {
    const src = await snapshotOf(el, ctx);
    return src ? [{ kind: 'snapshot', id: el.dataset.el ?? '', box, z, order: ctx.order++, opacity: 1, src }] : [];
  };
  switch (kind) {
    case 'group': {
      const out: MeasuredElement[] = [];
      if (needsDecoration(cs) || hasLooseContent(el)) {
        const src = await snapshotOf(el, ctx, true);
        if (src) out.push({ kind: 'snapshot', id: `${el.dataset.el}-box`, box, z, order: ctx.order++, opacity: 1, src });
      } else {
        const fill = resolveColor(cs.backgroundColor);
        const border = uniformBorder(cs);
        if (fill || border)
          out.push({ kind: 'shape', id: `${el.dataset.el}-box`, box, z, order: ctx.order++, opacity, shape: 'rect', fill: fill || undefined, stroke: border, radius: px(cs.borderTopLeftRadius) || undefined });
      }
      for (const child of levelElements(ctx.slide, el.dataset.el ?? null)) out.push(...(await measureElement(child, ctx, z)));
      return out;
    }
    case 'text':
      if (cs.backgroundClip === 'text' || (cs as unknown as Record<string, string>).webkitBackgroundClip === 'text') return snapshot();
      return measureText(el, ctx, box, cs, opacity, z);
    case 'table': {
      const table = (el.localName === 'table' ? el : el.querySelector('table')) as HTMLTableElement | null;
      return table ? [measureTable(table, ctx, box, opacity, z)] : snapshot();
    }
    case 'image':
    case 'video': {
      const img = await measureImage(el, ctx, opacity, z);
      return img ? [img] : snapshot();
    }
    case 'shape': {
      const shape =
        el.localName === 'svg'
          ? measureSvgShape(el as unknown as SVGSVGElement, box, opacity, z, ctx.order)
          : needsDecoration(cs)
            ? null
            : measureDivShape(el, cs, box, opacity, z, ctx.order);
      if (shape) {
        ctx.order++;
        return [shape];
      }
      return snapshot();
    }
    default:
      return snapshot();
  }
}

/** Content inside `root` that no `data-el` element holds: text, pictures, or a painted box. */
function hasLooseContent(root: Element): boolean {
  const view = root.ownerDocument.defaultView!;
  const visit = (node: Element): boolean => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3 && (child.nodeValue ?? '').trim()) return true;
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      if (el.hasAttribute('data-el') || (el.localName === 'aside' && el.classList.contains('notes'))) continue;
      if (['style', 'script', 'template', 'link', 'meta'].includes(el.localName)) continue;
      const cs = view.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (!el.querySelector('[data-el]')) {
        // Unknown content of its own.
        if (['img', 'svg', 'video', 'canvas'].includes(el.localName) || (el.textContent ?? '').trim()) return true;
        if (resolveColor(cs.backgroundColor) || needsDecoration(cs) || uniformBorder(cs)) return true;
        continue;
      }
      // A plain wrapper around elements: painted, or holding unknown content further in.
      if (resolveColor(cs.backgroundColor) || needsDecoration(cs) || uniformBorder(cs)) return true;
      if (visit(el)) return true;
    }
    return false;
  };
  return visit(root);
}

function slideBackgroundNeedsImage(slide: Element): boolean {
  const view = slide.ownerDocument.defaultView!;
  const cs = view.getComputedStyle(slide);
  if (needsDecoration(cs)) return true;
  for (const pseudo of ['::before', '::after']) {
    const p = view.getComputedStyle(slide, pseudo);
    if (p.content && p.content !== 'none' && p.content !== 'normal') return true;
  }
  return hasLooseContent(slide);
}

/** One slide, shown in `doc`, measured. */
export async function measureSlideElement(
  slide: HTMLElement,
  info: { id: string; skip: boolean; notes: string },
  assets: AssetReader,
  snap: Snapshotter,
  signal?: AbortSignal,
  viewUrl: string = slide.ownerDocument.baseURI,
): Promise<MeasuredSlide> {
  const doc = slide.ownerDocument;
  const view = doc.defaultView!;
  const ctx: Ctx = { doc, slide, assets, snap, order: 0, missing: 0, viewUrl };
  const cs = view.getComputedStyle(slide);
  const color = resolveColor(cs.backgroundColor) || 'rgba(255, 255, 255, 1)';
  const background: MeasuredSlide['background'] = { color };
  if (slideBackgroundNeedsImage(slide)) {
    try {
      // The measured color (opaque) or white under it.
      background.image = await snap.jpeg(slide, { kind: 'background' }, 1, resolveColor(cs.backgroundColor) ? cs.backgroundColor : '#fff');
    } catch {
      // The color stands in for it.
      ctx.missing++;
    }
  }
  const elements: MeasuredElement[] = [];
  for (const el of levelElements(slide, null)) {
    check(signal);
    elements.push(...(await measureElement(el, ctx, null)));
  }
  return { id: info.id, skip: info.skip, notes: info.notes, background, elements, ...(ctx.missing ? { missing: ctx.missing } : {}) };
}

export interface MeasureOptions {
  baseUrl: string;
  signal?: AbortSignal;
  /** After each measured slide: done of total (skipped slides are not counted). */
  onProgress?: (done: number, total: number) => void;
}

/** Every slide of the deck measured for export. Skipped slides come back with `skip` and no elements. */
export async function measureDeck(html: string, options: MeasureOptions): Promise<MeasuredDeck> {
  const { baseUrl, signal, onProgress } = options;
  const deck = parseDeck(html);
  const slides = deck.slides();
  const shown = slides.filter((s) => !s.skip);
  const frame = await openMeasureFrame(html, baseUrl, signal);
  try {
    const assets = createAssetReader(signal);
    const snap = createSnapshotter(frame.doc, assets);
    const out: MeasuredSlide[] = [];
    let done = 0;
    onProgress?.(0, shown.length);
    for (const s of slides) {
      check(signal);
      if (s.skip) {
        out.push({ id: s.id, skip: true, notes: s.notes, background: {}, elements: [] });
        continue;
      }
      await frame.show(s.id);
      const el = frame.doc.querySelector<HTMLElement>(`body > section.slide[data-slide="${s.id}"]`);
      if (!el) continue;
      out.push(await measureSlideElement(el, s, assets, snap, signal, baseUrl));
      onProgress?.(++done, shown.length);
    }
    return { title: deck.title, slides: out };
  } finally {
    frame.close();
  }
}

/** One slide drawn to a canvas at `scale` × 1920 × 1080 (the PNG download). */
export async function renderSlideCanvas(html: string, baseUrl: string, slideId: string, scale = 2, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  const frame = await openMeasureFrame(html, baseUrl, signal);
  try {
    await frame.show(slideId);
    const slide = frame.doc.querySelector(`body > section.slide[data-slide="${slideId}"]`);
    if (!slide) throw new Error('No such slide');
    check(signal);
    return await createSnapshotter(frame.doc, createAssetReader(signal)).canvas(slide, { kind: 'slide' }, scale);
  } finally {
    frame.close();
  }
}
