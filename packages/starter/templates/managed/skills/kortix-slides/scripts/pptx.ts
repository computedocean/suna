/**
 * `deck.ts export --pptx`: the deck as an editable PowerPoint file, with the deck editor's own
 * mapping. `vendor/deck/` holds byte copies of apps/web's `deck-measure.ts`,
 * `deck-export-pptx.ts` and their imports (packages/starter `sync-slides-vendor.ts` writes them, a
 * test fails when they drift). Never edit those copies here.
 *
 * 1. A local server on 127.0.0.1 serves the deck folder, so the page reads assets the way the
 *    editor does (same-origin fetch).
 * 2. In the page (`pptx-page.ts`): the stage document, then each slide measured to native text,
 *    tables, pictures and shapes. Parts PowerPoint cannot draw come back as snapshot requests.
 * 3. Here: each request is a Playwright screenshot of the marked page, at 2x (a background at 1x
 *    as JPEG). Then `deckToPptxPlan` + `writePptx` write `<Title>.pptx`.
 *
 * The export page runs with JavaScript on for the measure code. The deck itself runs nothing: the
 * stage document comes from `parseDeck`, which strips scripts, `on*` attributes and script URLs.
 */
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type PptxGenJS from 'pptxgenjs';
import { deckToPptxPlan, writePptx, type MeasuredDeck, type MeasuredSlide } from './vendor/deck/deck-export-pptx';
import type { DeckPageApi, SlideInfo } from './pptx-page';
import { deckFilePath, fillSnapshots, padPlacement, screenshotClip, type Shot, type SnapRequest } from './pptx-shots';

const W = 1920;
const H = 1080;
/** A page call that takes longer is stuck: the export stops with an error instead of hanging. */
const MEASURE_TIMEOUT_MS = 90_000;
const CALL_TIMEOUT_MS = 30_000;

type Call = <T>(fn: (api: DeckPageApi, arg: any) => T, arg?: unknown, ms?: number) => Promise<Awaited<T>>;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

type Browser = { newContext: (o: Record<string, unknown>) => Promise<any>; close: () => Promise<void> };

export interface PptxResult {
  path: string;
  title: string;
  slides: number;
  missing: number;
}

const STAGE = '/__kx_stage.html';
const BLANK = '/__kx_blank.html';

async function pageBundle(): Promise<string> {
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'pptx-page.ts')], target: 'browser', format: 'iife' });
  if (!built.success || !built.outputs[0]) throw new Error(`cannot build the export page code: ${built.logs.map(String).join('; ')}`);
  return built.outputs[0].text();
}

/** Write `<fileName>.pptx` for the deck at `file` into `outDir`. */
export async function exportPptx(
  file: string,
  outDir: string,
  browser: Browser,
  Pptx: typeof PptxGenJS,
  fileName: (title: string) => string,
): Promise<PptxResult> {
  const root = dirname(resolve(file));
  const html = await Bun.file(file).text();
  const code = await pageBundle();
  let stageHtml = '';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === STAGE) return new Response(stageHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
      if (pathname === BLANK) return new Response('<!doctype html><title></title>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
      const path = deckFilePath(root, pathname);
      if (!path || !existsSync(path) || !statSync(path).isFile()) return new Response('not found', { status: 404 });
      return new Response(Bun.file(path));
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const baseUrl = `${origin}/`;
  try {
    const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const call: Call = (fn, arg, ms = CALL_TIMEOUT_MS) =>
      withTimeout(page.evaluate(`(${fn.toString()})(globalThis.__kxDeck, ${JSON.stringify(arg ?? null)})`), ms, 'the export page');

    await page.goto(origin + BLANK);
    await page.evaluate(code);
    const stage = await call((api, a) => api.stage(a.html, a.base), { html, base: baseUrl });
    stageHtml = stage.html;
    await page.goto(origin + STAGE, { waitUntil: 'load', timeout: 60_000 });
    await page.evaluate(code);

    const slides: MeasuredSlide[] = [];
    let missing = 0;
    for (const info of stage.slides as SlideInfo[]) {
      if (info.skip) {
        slides.push({ id: info.id, skip: true, notes: info.notes, background: {}, elements: [] });
        continue;
      }
      const { slide, snaps } = (await call((api, a) => api.measure(a.info, a.view), { info, view: baseUrl }, MEASURE_TIMEOUT_MS)) as {
        slide: MeasuredSlide | null;
        snaps: SnapRequest[];
      };
      if (!slide) continue;
      const shots = new Map<number, Shot | null>();
      for (const req of snaps) shots.set(req.n, await shoot(page, call, req));
      missing += fillSnapshots(slide, shots);
      slides.push(slide);
    }
    await context.close();

    if (!slides.some((s) => !s.skip)) throw new Error('every slide is skipped: nothing to export');
    const deck: MeasuredDeck = { title: stage.title, slides };
    const pres = writePptx(deckToPptxPlan(deck), Pptx);
    const bytes = (await pres.write({ outputType: 'nodebuffer', compression: true })) as Buffer;
    const path = join(outDir, `${fileName(stage.title)}.pptx`);
    writeFileSync(path, bytes);
    return { path, title: stage.title, slides: slides.filter((s) => !s.skip).length, missing };
  } finally {
    server.stop(true);
  }
}

async function shoot(page: any, call: Call, req: SnapRequest): Promise<Shot | null> {
  const clip = screenshotClip(req.crop);
  if (!clip) return null;
  try {
    await call((api, n) => api.mark(n), req.n);
    const bytes: Buffer = await page.screenshot({
      clip,
      type: req.format,
      ...(req.format === 'jpeg' ? { quality: 92 } : { omitBackground: true }),
      scale: req.scale >= 2 ? 'device' : 'css',
      animations: 'disabled',
      caret: 'hide',
      timeout: CALL_TIMEOUT_MS,
    });
    const src = `data:image/${req.format};base64,${bytes.toString('base64')}`;
    // Cut at the slide edge: back into a transparent canvas the size of the measured box, so a
    // rotated part keeps its center and the box needs no change.
    const pad = req.format === 'png' ? padPlacement(req.crop, clip, req.scale >= 2 ? 2 : 1) : null;
    return { src: pad ? await call((api, a) => api.pad(a), { src, ...pad }) : src };
  } catch {
    return null;
  } finally {
    await call((api) => api.unmark()).catch(() => {});
  }
}
