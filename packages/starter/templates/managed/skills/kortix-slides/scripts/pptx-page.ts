/**
 * The in-page half of `deck.ts export --pptx`. `pptx.ts` bundles this file for the browser and
 * evaluates it in the export page, where it sets `globalThis.__kxDeck`.
 *
 * It measures each slide with the deck editor's own code (`vendor/deck/`, byte copies of
 * apps/web). The editor draws charts, SVG and backgrounds to a canvas; here each of those
 * snapshots becomes a numbered request (`kxsnap:<n>`) that `pptx.ts` fills with a Playwright
 * screenshot of the marked page, at 2x.
 */
import { createAssetReader, measureSlideElement, type SnapshotMode, type Snapshotter } from './vendor/deck/deck-measure';
import type { MeasuredSlide } from './vendor/deck/deck-export-pptx';
import { parseDeck } from './vendor/deck/deck-model';
import { showStageSlide, stageSrcdoc } from './vendor/deck/deck-stage-sync';
import { SNAP_TOKEN, type Crop, type SnapRequest } from './pptx-shared';

export interface SlideInfo {
  id: string;
  skip: boolean;
  notes: string;
}

const SNAP = 'data-kx-snap';
const SNAP_STYLE_ID = 'kx-snap';
// The editor's snapshot CSS (deck-measure.ts SNAP_CSS) without the rules for its cloned document:
// the stage CSS already shows one slide at the top left.
const SNAP_CSS = `
[${SNAP}=root]{visibility:hidden!important;background:transparent!important;box-shadow:none!important;border-color:transparent!important}
[${SNAP}=root] [${SNAP}=on],[${SNAP}=root] [${SNAP}=deco]{visibility:visible!important}
[${SNAP}=bg] [data-el]{visibility:hidden!important}
[${SNAP}=deco],[${SNAP}=deco] *{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;text-decoration-color:transparent!important}
[${SNAP}=deco] [data-el],[${SNAP}=deco] img,[${SNAP}=deco] svg,[${SNAP}=deco] video{visibility:hidden!important}
`;

const FULL: Crop = { x: 0, y: 0, w: 1920, h: 1080 };
const ASSET_TIMEOUT_MS = 20_000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const requests: { slide: Element; mode: SnapshotMode; format: 'png' | 'jpeg'; base?: string }[] = [];
let undo: (() => void) | null = null;

function deferredSnapshotter(out: SnapRequest[]): Snapshotter {
  const add = (slide: Element, mode: SnapshotMode, format: 'png' | 'jpeg', scale: number, base?: string) => {
    const n = requests.length;
    requests.push({ slide, mode, format, base });
    const crop = mode.kind === 'element' || mode.kind === 'decoration' ? mode.crop : FULL;
    out.push({ n, format, scale, crop, ...(base ? { base } : {}) });
    return `${SNAP_TOKEN}${n}`;
  };
  return {
    png: async (slide, mode, scale = 2) => add(slide, mode, 'png', scale),
    jpeg: async (slide, mode, scale = 1, base = '#fff') => add(slide, mode, 'jpeg', scale, base),
    canvas: async () => {
      throw new Error('no canvas snapshots in the export page');
    },
  };
}

const api = {
  /** The stage document the editor measures: sanitized deck, ids filled in, `<base href>`. */
  stage(html: string, baseUrl: string): { html: string; title: string; slides: SlideInfo[] } {
    const deck = parseDeck(html);
    const slides = deck.slides();
    return {
      html: stageSrcdoc(deck, baseUrl, slides[0]?.id ?? null),
      title: deck.title,
      slides: slides.map((s) => ({ id: s.id, skip: s.skip, notes: s.notes })),
    };
  },

  /** Show one slide (others hidden), wait for its pictures and fonts, and measure it. */
  async measure(info: SlideInfo, viewUrl: string): Promise<{ slide: MeasuredSlide | null; snaps: SnapRequest[] }> {
    for (const img of document.querySelectorAll('img[loading]')) img.removeAttribute('loading');
    showStageSlide(document, info.id);
    const el = document.querySelector<HTMLElement>(`body > section.slide[data-slide="${CSS.escape(info.id)}"]`);
    if (!el) return { slide: null, snaps: [] };
    const imgs = [...el.querySelectorAll('img')];
    await Promise.race([Promise.all(imgs.map((i) => i.decode().catch(() => undefined))), wait(15_000)]);
    await Promise.race([document.fonts.ready, wait(5_000)]);
    // A stalled asset fetch gives up after 20 s; the part becomes a snapshot or is left out.
    const assets = createAssetReader(AbortSignal.timeout(ASSET_TIMEOUT_MS));
    const snaps: SnapRequest[] = [];
    const slide = await measureSlideElement(el, info, assets, deferredSnapshotter(snaps), undefined, viewUrl);
    return { slide, snaps };
  },

  /** Mark the page so a screenshot of the crop shows only what snapshot `n` asked for. */
  mark(n: number): void {
    api.unmark();
    const req = requests[n];
    if (!req) throw new Error(`no snapshot ${n}`);
    const { slide, mode } = req;
    const marks: [Element, string][] = [];
    const transforms: [HTMLElement, string, string][] = [];
    if (mode.kind === 'element' || mode.kind === 'decoration') {
      marks.push([slide, 'root'], [mode.el, mode.kind === 'element' ? 'on' : 'deco']);
      // The crop is the unrotated box: the pptx turns the picture by the measured rotation.
      for (let p: Element | null = mode.el; p && p !== slide; p = p.parentElement) {
        const h = p as HTMLElement;
        transforms.push([h, h.style.getPropertyValue('transform'), h.style.getPropertyPriority('transform')]);
        h.style.setProperty('transform', 'none', 'important');
      }
    } else if (mode.kind === 'background') marks.push([slide, 'bg']);
    for (const [el, v] of marks) el.setAttribute(SNAP, v);
    const style = document.createElement('style');
    style.id = SNAP_STYLE_ID;
    style.textContent = SNAP_CSS + (req.format === 'jpeg' ? `html{background:${req.base ?? '#fff'}!important}` : '');
    document.head.appendChild(style);
    undo = () => {
      style.remove();
      for (const [el] of marks) el.removeAttribute(SNAP);
      for (const [h, t, priority] of transforms) {
        h.style.removeProperty('transform');
        if (t) h.style.setProperty('transform', t, priority);
      }
    };
  },

  /** `src` (a PNG data URL) drawn at (dx, dy) in a transparent PNG of width × height. */
  async pad(a: { src: string; width: number; height: number; dx: number; dy: number }): Promise<string> {
    const img = new Image();
    img.src = a.src;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = a.width;
    canvas.height = a.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas');
    ctx.drawImage(img, a.dx, a.dy);
    return canvas.toDataURL('image/png');
  },

  unmark(): void {
    undo?.();
    undo = null;
  },
};

export type DeckPageApi = typeof api;

if (typeof document !== 'undefined') (globalThis as unknown as { __kxDeck: DeckPageApi }).__kxDeck = api;
