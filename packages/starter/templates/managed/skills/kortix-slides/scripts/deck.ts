#!/usr/bin/env bun
/**
 * kortix-slides deck tool. Checks, renders and exports a `kortix-deck` v1 file.
 *
 *   bun deck.ts validate index.html [--json]
 *   bun deck.ts render   index.html [--out <dir>] [--scale 0.5] [--slide <id|n>]
 *   bun deck.ts export   index.html [--pdf] [--pptx] [--out <dir>]
 *
 * validate  exit 0: no errors (warnings may remain). exit 1: errors. exit 2: bad usage or no browser.
 * render    one PNG per slide in <dir> (default: <deck folder>/.render, which publish skips).
 * export    --pdf writes "<Title>.pdf" beside the deck: one 1920x1080 page per slide, skipped
 *           slides left out. --pptx writes "<Title>.pptx" with the deck editor's mapping
 *           (pptx.ts): native text, tables, pictures and shapes; charts, SVG and gradients as
 *           2x pictures; speaker notes kept; skipped slides left out. exit 2: no network for the
 *           one-time install of playwright-core or pptxgenjs.
 *
 * The deck page loads with JavaScript off. The tool reads the page; it never runs the deck's code.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { exportPptx } from './pptx';
import { PLAYWRIGHT_VERSION, PPTXGENJS_VERSION } from './pptx-shared';

const W = 1920;
const H = 1080;

type Level = 'error' | 'warn' | 'note';
interface Issue {
  level: Level;
  slide: string | null;
  slideIndex: number | null;
  slideName: string | null;
  el: string | null;
  code: string;
  msg: string;
}

function usage(code = 2): never {
  process.stderr.write(
    [
      'usage:',
      '  bun deck.ts validate <index.html> [--json]',
      '  bun deck.ts render   <index.html> [--out <dir>] [--scale 0.5] [--slide <id|number>]',
      '  bun deck.ts export   <index.html> [--pdf] [--pptx] [--out <dir>]',
      '',
    ].join('\n'),
  );
  process.exit(code);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) usage();
  return v;
}

// ─── Browser ───────────────────────────────────────────────────────────────

type Chromium = { launch: (o: Record<string, unknown>) => Promise<any> };

/** An image-baked copy, checked first. */
const BAKED_PLAYWRIGHT = '/opt/kortix/playwright-core';
const BAKED_PPTXGENJS = '/opt/kortix/pptxgenjs';
const INSTALL_TIMEOUT_MS = 90_000;
const STALE_LOCK_MS = 120_000;

function fail2(msg: string): never {
  process.stderr.write(msg.endsWith('\n') ? msg : `${msg}\n`);
  process.exit(2);
}

/** The version of package `name` installed under `root/node_modules`, or null. */
function versionAt(root: string, name: string): string | null {
  try {
    return JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** mkdir is atomic: the first caller owns the lock. A lock older than STALE_LOCK_MS is taken over. */
async function withLock<T>(lock: string, name: string, fn: () => Promise<T> | T): Promise<T> {
  const deadline = Date.now() + INSTALL_TIMEOUT_MS + STALE_LOCK_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) fail2(`Timed out waiting for another install of ${name} (lock ${lock}). Delete the lock folder and try again.`);
      await sleep(250);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

const cacheBase = () => process.env.KORTIX_SLIDES_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'kortix-slides');

/**
 * Package `name` at exactly `version`, imported from `entry` inside it. Order: the image-baked
 * copy, the private cache, else install it there once. Bun 1.4 rejects a versioned specifier and
 * a bare import auto-installs the latest release, so the tool never falls back to an unpinned
 * import.
 */
async function loadPackage(name: string, version: string, baked: string, cache: string, entry: string): Promise<any> {
  let root = [baked, cache].find((r) => versionAt(r, name) === version);
  if (!root) {
    mkdirSync(dirname(cache), { recursive: true });
    // The install returns an error text instead of exiting, so the lock is always released.
    const failure = await withLock(`${cache}.lock`, name, (): string | null => {
      if (versionAt(cache, name) === version) return null; // another run installed it while we waited
      const tmp = `${cache}.tmp-${process.pid}-${Date.now()}`;
      mkdirSync(tmp, { recursive: true });
      writeFileSync(join(tmp, 'package.json'), '{"private":true}');
      process.stderr.write(`installing ${name}@${version} into ${cache} (once)\n`);
      const r = spawnSync(process.execPath, ['add', '--exact', `${name}@${version}`], {
        cwd: tmp,
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: INSTALL_TIMEOUT_MS,
      });
      if (r.status !== 0 || versionAt(tmp, name) !== version) {
        rmSync(tmp, { recursive: true, force: true });
        const why = r.error ? r.error.message : (r.stderr?.toString().trim().split('\n').pop() ?? `exit ${r.status}`);
        return (
          `deck.ts needs network once to install ${name} ${version} (${why}).\n` +
            `Connect to the network and run the command again, or install it by hand:\n` +
            `  mkdir -p ${cache} && cd ${cache} && bun add --exact ${name}@${version}`
        );
      }
      rmSync(cache, { recursive: true, force: true });
      renameSync(tmp, cache); // atomic: a reader sees no copy or a whole one
      return null;
    });
    if (failure) fail2(failure);
    root = cache;
  }
  try {
    return await import(join(root, 'node_modules', name, entry));
  } catch (err) {
    fail2(`Cannot load ${name} from ${root}: ${(err as Error).message.split('\n')[0]}. Delete ${root} and run the command again.`);
  }
}

async function loadChromium(): Promise<Chromium> {
  const mod = await loadPackage('playwright-core', PLAYWRIGHT_VERSION, BAKED_PLAYWRIGHT, cacheBase(), 'index.js');
  const chromium = mod.chromium ?? mod.default?.chromium;
  if (!chromium) fail2(`Cannot load playwright-core: no chromium export. Delete ${cacheBase()} and run the command again.`);
  return chromium;
}

/** pptxgenjs, pinned to the deck editor's version (apps/web package.json). */
async function loadPptxGenJS(): Promise<any> {
  const mod = await loadPackage('pptxgenjs', PPTXGENJS_VERSION, BAKED_PPTXGENJS, `${cacheBase()}-pptxgenjs`, 'dist/pptxgen.es.js');
  const Pptx = mod.default ?? mod;
  if (typeof Pptx !== 'function') fail2(`Cannot load pptxgenjs: no constructor. Delete ${cacheBase()}-pptxgenjs and run the command again.`);
  return Pptx;
}

/** A Chromium the box already has (the sandbox image links one), else Playwright's own download. */
function chromiumPath(): string | undefined {
  for (const p of [process.env.KORTIX_SLIDES_CHROMIUM, process.env.AGENT_BROWSER_EXECUTABLE_PATH, join(homedir(), '.local', 'bin', 'chromium')]) {
    if (p && existsSync(p)) return p;
  }
  return undefined;
}

async function launchBrowser() {
  const chromium = await loadChromium();
  const executablePath = chromiumPath();
  try {
    return await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--allow-file-access-from-files'],
    });
  } catch (err) {
    process.stderr.write(`Cannot start Chromium: ${(err as Error).message.split('\n')[0]}\n`);
    process.stderr.write('Set KORTIX_SLIDES_CHROMIUM to a Chromium binary, or run `bunx playwright-core install chromium`.\n');
    process.exit(2);
  }
}

async function openDeck(file: string, scale = 1) {
  const browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: scale, javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto(pathToFileURL(file).href, { waitUntil: 'load', timeout: 60_000 });
  await page.evaluate(() => (document as any).fonts?.ready).catch(() => {});
  return { browser, page };
}

// ─── Validate ──────────────────────────────────────────────────────────────

/** Runs in the page. Self-contained: no closures over this module. */
function inspectDeck(): Issue[] {
  const W = 1920;
  const H = 1080;
  const issues: Issue[] = [];
  const slides = Array.from(document.querySelectorAll('body > section.slide')) as HTMLElement[];
  const info = (el: Element | null) => {
    const slide = el ? (el.closest('body > section.slide') as HTMLElement | null) : null;
    return {
      slide: slide?.getAttribute('data-slide') ?? null,
      slideIndex: slide ? slides.indexOf(slide) + 1 : null,
      slideName: slide?.getAttribute('data-name') ?? null,
    };
  };
  const label = (el: Element) => {
    const id = el.getAttribute('data-el');
    if (id) return id;
    const owner = el.closest('[data-el]');
    const tag = el.tagName.toLowerCase();
    const cls = el.getAttribute('class');
    const self = cls ? `${tag}.${cls.trim().split(/\s+/)[0]}` : tag;
    return owner && owner !== el ? `${owner.getAttribute('data-el')} > ${self}` : self;
  };
  const add = (level: Level, el: Element | null, code: string, msg: string, slideEl?: Element) => {
    issues.push({ level, ...info(slideEl ?? el), el: el && el !== slideEl ? label(el) : null, code, msg });
  };

  // Document
  const root = document.documentElement;
  if (root.getAttribute('data-kortix-deck') !== '1') add('error', null, 'marker', 'add data-kortix-deck="1" to <html>');
  if (!document.getElementById('deck-theme')) add('error', null, 'theme', 'no <style id="deck-theme">: put the theme there');
  if (!document.title.trim()) add('error', null, 'title', 'no <title>: it names the deck and its exported files');
  document.querySelectorAll('script').forEach((s) => add('error', s, 'script', 'remove <script>: a deck runs no code'));
  for (const sel of ['iframe', 'object', 'embed', 'base', 'meta[http-equiv]']) {
    document.querySelectorAll(sel).forEach((n) => add('error', n, 'unsafe', `remove <${n.tagName.toLowerCase()}>: the editor strips it`));
  }
  document.querySelectorAll('*').forEach((n) => {
    for (const a of Array.from(n.attributes)) {
      if (/^on/i.test(a.name)) add('error', n, 'script', `remove the ${a.name} attribute: a deck runs no code`);
      if (/^(href|src|xlink:href)$/i.test(a.name) && /^\s*(javascript:|data:text\/html)/i.test(a.value)) add('error', n, 'script', `remove the ${a.value.slice(0, 16)}… URL`);
    }
  });
  if (!slides.length) add('error', null, 'slides', 'no slides: every slide is a <section class="slide"> directly in <body>');
  Array.from(document.body.children).forEach((c) => {
    if (!c.matches('section.slide') && !c.matches('template[data-comments]')) add('warn', c, 'stray', 'content outside a slide: move it into a <section class="slide"> or delete it');
  });

  // Ids
  const slideIds = new Map<string, number>();
  for (const s of slides) {
    const id = s.getAttribute('data-slide');
    if (!id) add('error', s, 'id', 'slide has no data-slide id', s);
    else {
      if (!/^[a-z0-9]{7,}$/.test(id)) add('error', s, 'id', `data-slide="${id}" must be 7+ characters of a-z and 0-9`, s);
      slideIds.set(id, (slideIds.get(id) ?? 0) + 1);
    }
  }
  for (const [id, n] of slideIds) if (n > 1) add('error', null, 'duplicate-id', `data-slide="${id}" is used ${n} times`);
  const elIds = new Map<string, number>();
  document.querySelectorAll('[data-el]').forEach((n) => {
    const id = n.getAttribute('data-el')!;
    elIds.set(id, (elIds.get(id) ?? 0) + 1);
  });
  for (const [id, n] of elIds) if (n > 1) add('error', document.querySelector(`[data-el="${CSS.escape(id)}"]`), 'duplicate-id', `data-el="${id}" is used ${n} times`);
  const thumb = root.getAttribute('data-thumbnail');
  if (thumb && !slideIds.has(thumb)) add('error', null, 'thumbnail', `data-thumbnail="${thumb}" names no slide`);

  // Colors
  type RGBA = [number, number, number, number];
  const parse = (c: string): RGBA | null => {
    const m = /rgba?\(([^)]+)\)/.exec(c);
    if (!m) return null;
    const p = m[1]!.split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
  };
  const over = (top: RGBA, under: RGBA): RGBA => {
    const a = top[3];
    return [top[0] * a + under[0] * (1 - a), top[1] * a + under[1] * (1 - a), top[2] * a + under[2] * (1 - a), 1];
  };
  const lum = (c: RGBA) => {
    const f = (v: number) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a: RGBA, b: RGBA) => {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
    return (x! + 0.05) / (y! + 0.05);
  };
  const hex = (c: RGBA) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  /** The solid color behind `el`, or why it cannot be known. */
  const background = (el: Element): RGBA | string => {
    const layers: RGBA[] = [];
    for (let n: Element | null = el; n && n !== root; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return 'a background image or gradient';
      const c = parse(cs.backgroundColor);
      if (c && c[3] > 0) {
        layers.push(c);
        if (c[3] >= 1) break;
      }
    }
    let base: RGBA = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i]!, base);
    return base;
  };
  const opacityOf = (el: Element) => {
    let o = 1;
    for (let n: Element | null = el; n && n !== root; n = n.parentElement) o *= parseFloat(getComputedStyle(n).opacity || '1');
    return o;
  };
  const visible = (el: Element) => (el as any).checkVisibility ? (el as any).checkVisibility({ checkOpacity: false, checkVisibilityCSS: true }) : true;
  const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  slides.forEach((slide) => {
    const r = slide.getBoundingClientRect();
    if (Math.round(r.width) !== W || Math.round(r.height) !== H) {
      add('error', slide, 'size', `slide is ${Math.round(r.width)}x${Math.round(r.height)}px; it must be 1920x1080 (keep .slide width/height in #deck-theme)`, slide);
    }
    if (getComputedStyle(slide).overflow === 'visible') add('warn', slide, 'size', 'set overflow:hidden on .slide', slide);

    // Notes
    const notes = Array.from(slide.children).filter((c) => c.matches('aside.notes'));
    if (!notes.length || !notes.some((n) => (n.textContent ?? '').trim())) add('error', slide, 'notes', 'no speaker notes: add <aside class="notes">…</aside> as the last child', slide);
    if (notes.some((n) => getComputedStyle(n).display !== 'none')) add('error', notes[0]!, 'notes-visible', 'notes show on the slide: add `.slide>.notes{display:none}` to #deck-theme', slide);

    // Overflow and off-slide
    const content = Array.from(slide.querySelectorAll('*')).filter((n) => !n.closest('aside.notes') && !n.closest('svg:not(:scope)') && visible(n)) as HTMLElement[];
    const flagged = new Set<Element>();
    const scs = getComputedStyle(slide);
    const pad = { left: r.left + parseFloat(scs.paddingLeft), top: r.top + parseFloat(scs.paddingTop), right: r.right - parseFloat(scs.paddingRight), bottom: r.bottom - parseFloat(scs.paddingBottom) };
    const hasFlaggedAncestor = (n: Element) => {
      for (let p = n.parentElement; p && p !== slide; p = p.parentElement) if (flagged.has(p)) return true;
      return false;
    };
    const isText = (n: Element) => Array.from(n.childNodes).some((c) => c.nodeType === 3 && (c.textContent ?? '').trim()) || n.matches('p,h1,h2,h3,h4,h5,h6,li,ul,ol,blockquote,table');
    for (const n of content) {
      const b = n.getBoundingClientRect();
      if (b.width === 0 && b.height === 0) continue;
      const out = { left: r.left - b.left, top: r.top - b.top, right: b.right - r.right, bottom: b.bottom - r.bottom };
      const worst = Object.entries(out).sort((x, y) => y[1] - x[1])[0]!;
      if (worst[1] > 1 && !hasFlaggedAncestor(n)) {
        flagged.add(n);
        const textual = isText(n) || !!n.querySelector('p,h1,h2,h3,h4,h5,h6,li,blockquote,table');
        const where = { left: 'left edge', top: 'top edge', right: 'right edge', bottom: 'bottom' }[worst[0] as 'left'];
        if (textual) add('error', n, 'off-slide', `runs ${Math.round(worst[1])}px past the slide ${where}: shorten the text, use a smaller style or split the slide`, slide);
        else add('warn', n, 'bleed', `bleeds ${Math.round(worst[1])}px past the slide ${where}: fine for a full-bleed image or shape, else fix it`, slide);
      } else if (worst[1] <= 1 && n.hasAttribute('data-el') && isText(n) && !hasFlaggedAncestor(n) && getComputedStyle(n).position !== 'absolute') {
        // In-flow text inside the slide but past its padding: it crowds the edge.
        const into = Math.max(pad.left - b.left, pad.top - b.top, b.right - pad.right, b.bottom - pad.bottom);
        if (into > 2) {
          flagged.add(n);
          add('warn', n, 'margin', `runs ${Math.round(into)}px into the slide margin: shorten it or split the slide`, slide);
        }
      }
      // A box that clips its own content, or a fixed box whose text spills out
      if (n.hasAttribute('data-el') && !n.matches('img,video,svg,table') && !hasFlaggedAncestor(n) && !flagged.has(n)) {
        const cs = getComputedStyle(n);
        const fixed = cs.position === 'absolute' || cs.overflow !== 'visible' || cs.height.endsWith('px') && n.style.height;
        const spill = n.scrollHeight - n.clientHeight;
        if (fixed && n.clientHeight > 0 && spill > 2 && isText(n)) {
          flagged.add(n);
          add('error', n, 'overflow', `text needs ${spill}px more height than its box: shorten it or give the box more room`, slide);
        }
      }
    }
    if (slide.scrollHeight > H + 1 && !content.some((n) => flagged.has(n))) {
      add('error', slide, 'overflow', `content runs ${slide.scrollHeight - H}px past the slide bottom`, slide);
    }

    // Text: minimum size and contrast
    const media = Array.from(slide.querySelectorAll('img,video,svg,[data-kind="shape"]')).filter((m) => visible(m) && !m.closest('aside.notes'));
    const seen = new Set<Element>();
    const walker = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      const p = t.parentElement;
      if (!p || seen.has(p) || !(t.textContent ?? '').trim() || p.closest('aside.notes,style,title') || !visible(p)) continue;
      seen.add(p);
      const cs = getComputedStyle(p);
      // SVG text scales with its viewBox: measure the size it renders at.
      let size = parseFloat(cs.fontSize);
      const svg = p instanceof SVGElement ? p.ownerSVGElement ?? (p as SVGElement).closest('svg') : null;
      const vb = svg?.viewBox?.baseVal;
      if (svg && vb && vb.width > 0) size = Math.round(size * (svg.getBoundingClientRect().width / vb.width) * 10) / 10;
      if (size < 18) add('error', p, 'font', `text is ${size}px; the minimum is 18px`, slide);
      const inSvg = p instanceof SVGElement;
      const fgRaw = parse(inSvg ? cs.fill : cs.color);
      if (!fgRaw) continue;
      const bg = background(p);
      const pr = p.getBoundingClientRect();
      const behind = media.find((m) => !m.contains(p) && !p.contains(m) && intersects(m.getBoundingClientRect(), pr));
      if (typeof bg === 'string' || behind) {
        add('note', p, 'contrast-unknown', `text sits on ${typeof bg === 'string' ? bg : 'an image or shape'}: check its contrast in the render`, slide);
        continue;
      }
      const fg: RGBA = [fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * opacityOf(p)];
      const solid = over(fg, bg);
      const cr = ratio(solid, bg);
      const bold = parseInt(cs.fontWeight, 10) >= 600;
      const need = size >= 40 || (size >= 32 && bold) ? 3 : 4.5;
      if (cr < need - 0.005) add('error', p, 'contrast', `contrast ${cr.toFixed(2)}:1 (${hex(solid)} on ${hex(bg)}); needs ${need}:1 at ${size}px`, slide);
    }

    // Media and ids
    slide.querySelectorAll('img').forEach((img) => {
      if (img.closest('aside.notes')) return;
      const src = img.getAttribute('src') ?? '';
      if (!img.complete || img.naturalWidth === 0) add('error', img, 'image', `image does not load: ${src.slice(0, 80)}`, slide);
      else if (/^https?:/i.test(src)) add('warn', img, 'remote', `remote image: download it into assets/ and use a relative path`, slide);
      if (!img.getAttribute('alt')) add('warn', img, 'alt', 'image has no alt text', slide);
    });
    Array.from(slide.children).forEach((c) => {
      if (!c.matches('aside.notes') && !c.hasAttribute('data-el')) add('warn', c, 'no-id', 'top-level element has no data-el: people cannot select or edit it', slide);
    });
  });
  return issues;
}

async function validate(file: string, json: boolean): Promise<number> {
  const { browser, page } = await openDeck(file);
  const issues: Issue[] = await page.evaluate(inspectDeck);
  const meta = await page.evaluate(() => ({
    title: document.title,
    slides: document.querySelectorAll('body > section.slide').length,
    skipped: document.querySelectorAll('body > section.slide[data-skip]').length,
  }));
  await browser.close();
  const errors = issues.filter((i) => i.level === 'error').length;
  const warns = issues.filter((i) => i.level === 'warn').length;
  if (json) {
    process.stdout.write(JSON.stringify({ ...meta, errors, warnings: warns, issues }, null, 2) + '\n');
    return errors ? 1 : 0;
  }
  const out: string[] = [`${basename(file)}: "${meta.title}", ${meta.slides} slides${meta.skipped ? ` (${meta.skipped} skipped)` : ''}`];
  const groups = new Map<string, Issue[]>();
  for (const i of issues) {
    const key = i.slide === null && i.slideIndex === null ? 'Deck' : `Slide ${i.slideIndex}${i.slideName ? ` "${i.slideName}"` : ''} (${i.slide ?? 'no id'})`;
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  for (const [key, list] of groups) {
    out.push(key);
    for (const i of list) out.push(`  ${i.level.padEnd(5)}  ${i.code.padEnd(16)} ${i.el ? `${i.el}: ` : ''}${i.msg}`);
  }
  out.push(errors ? `FAIL: ${errors} error(s), ${warns} warning(s)` : `OK: 0 errors, ${warns} warning(s)`);
  process.stdout.write(out.join('\n') + '\n');
  return errors ? 1 : 0;
}

// ─── Render and export ─────────────────────────────────────────────────────

/** page.addStyleTag waits on a script hook that never fires with JavaScript off: insert the rule directly. */
async function addStyle(page: any, css: string) {
  await page.evaluate((text: string) => {
    const style = document.createElement('style');
    style.textContent = text;
    document.head.appendChild(style);
  }, css);
}

const HIDE_NOTES = 'body>section.slide>aside.notes{display:none!important}';

async function render(file: string, outDir: string, scale: number, only?: string): Promise<number> {
  const { browser, page } = await openDeck(file, scale);
  await addStyle(page, `${HIDE_NOTES} html,body{margin:0;padding:0}`);
  const slides = await page.$$('body > section.slide');
  mkdirSync(outDir, { recursive: true });
  // Remove only PNGs: all of them for a full render, the one slide's for --slide. Never the folder.
  const ids = await Promise.all(slides.map(async (el: any, i: number) => (await el.getAttribute('data-slide')) ?? `slide${i + 1}`));
  const target = only ? ids.findIndex((id: string, i: number) => only === id || only === String(i + 1)) : -1;
  if (only && target === -1) {
    await browser.close();
    process.stderr.write(`No slide "${only}": give a data-slide id or a slide number\n`);
    return 2;
  }
  const mine = only ? new RegExp(`^${String(target + 1).padStart(2, '0')}-${ids[target]!.replace(/[^a-z0-9-]/gi, '\\$&')}(-skipped)?\\.png$`) : /^\d{2,}-[a-z0-9-]+(-skipped)?\.png$/;
  for (const f of readdirSync(outDir)) if (mine.test(f)) unlinkSync(join(outDir, f));
  const written: string[] = [];
  for (const [i, el] of slides.entries()) {
    const id = ids[i]!;
    if (only && i !== target) continue;
    const skip = (await el.getAttribute('data-skip')) !== null;
    const path = join(outDir, `${String(i + 1).padStart(2, '0')}-${id}${skip ? '-skipped' : ''}.png`);
    await el.scrollIntoViewIfNeeded();
    await el.screenshot({ path });
    written.push(path);
  }
  await browser.close();
  process.stdout.write(written.join('\n') + `\n${written.length} PNG(s) at ${Math.round(W * scale)}x${Math.round(H * scale)}. Look at every one.\n`);
  return written.length ? 0 : 1;
}

/** A file name from the deck title: keeps letters, digits, spaces, dots, dashes. */
export function fileNameOf(title: string): string {
  const clean = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return clean || 'Deck';
}

async function exportPdf(file: string, outDir: string): Promise<string> {
  const { browser, page } = await openDeck(file);
  const title = await page.title();
  await addStyle(
    page,
    [
      '@page{size:1920px 1080px;margin:0}',
      'html,body{margin:0!important;padding:0!important;background:none!important}',
      'body>:not(section.slide),body>section.slide[data-skip]{display:none!important}',
      HIDE_NOTES,
      'body>section.slide{break-after:page;break-inside:avoid}',
      'body>section.slide[data-kortix-last]{break-after:auto}',
    ].join('\n'),
  );
  const count = await page.evaluate(() => {
    const live = Array.from(document.querySelectorAll('body > section.slide:not([data-skip])'));
    live.at(-1)?.setAttribute('data-kortix-last', '');
    return live.length;
  });
  if (!count) {
    await browser.close();
    throw new Error('every slide is skipped: nothing to export');
  }
  const path = join(outDir, `${fileNameOf(title)}.pdf`);
  await page.emulateMedia({ media: 'print' });
  await page.pdf({ path, width: `${W}px`, height: `${H}px`, printBackground: true, preferCSSPageSize: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
  await browser.close();
  process.stdout.write(`${path} (${count} page(s))\n`);
  return path;
}

async function writePptxFile(file: string, outDir: string): Promise<string> {
  const Pptx = await loadPptxGenJS();
  const browser = await launchBrowser();
  try {
    const r = await exportPptx(file, outDir, browser, Pptx, fileNameOf);
    if (!r.slides) throw new Error('every slide is skipped: nothing to export');
    process.stdout.write(`${r.path} (${r.slides} slide(s))\n`);
    if (r.missing) process.stderr.write(`warning: ${r.missing} part(s) could not be drawn and were left out of the .pptx\n`);
    return r.path;
  } finally {
    await browser.close();
  }
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function main() {
  const [cmd, input, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') usage(cmd ? 0 : 2);
  if (!input) usage();
  const file = resolve(input);
  if (!existsSync(file)) {
    process.stderr.write(`No such file: ${input}\n`);
    process.exit(2);
  }
  if (!/<section\b[^>]*\bclass\s*=\s*(["']?)[^"'>]*\bslide\b/i.test(readFileSync(file, 'utf8'))) {
    process.stderr.write(`${input} has no <section class="slide">: it is not a kortix-deck file\n`);
    process.exit(2);
  }
  const deckDir = dirname(file);
  switch (cmd) {
    case 'validate':
      process.exit(await validate(file, rest.includes('--json')));
    case 'render': {
      const scale = parseFloat(flag(rest, '--scale') ?? '0.5');
      if (!(scale > 0 && scale <= 2)) usage();
      process.exit(await render(file, resolve(flag(rest, '--out') ?? join(deckDir, '.render')), scale, flag(rest, '--slide')));
    }
    case 'export': {
      const pdf = rest.includes('--pdf');
      const pptx = rest.includes('--pptx');
      if (!pdf && !pptx) usage();
      const outDir = resolve(flag(rest, '--out') ?? deckDir);
      mkdirSync(outDir, { recursive: true });
      if (pdf) await exportPdf(file, outDir);
      if (pptx) await writePptxFile(file, outDir);
      process.exit(0);
    }
    default:
      usage();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`${(err as Error).message}\n`);
    process.exit(1);
  });
}
