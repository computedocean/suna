/**
 * The deck as a print document (the PDF download) and the files it uses (the HTML download).
 * Framework-free. The print document has one 1920 × 1080 page per shown slide
 * (`@page{size:1920px 1080px;margin:0}` = 1440 × 810 pt, the same page the `kortix-slides`
 * deck tool prints), and with notes a notes page after each slide.
 */
import { parseDeck, serializeDeck } from './deck-model';
import { absolutizeTree } from './deck-urls';

export const PRINT_STYLE_ID = 'kx-print';

const PRINT_CSS = `@page{size:1920px 1080px;margin:0}
html,body{margin:0!important;padding:0!important;width:1920px!important;background:#fff!important;display:block!important;overflow:visible!important}
body>:not(section.slide):not(section.kx-print-notes){display:none!important}
body>section.slide,body>section.kx-print-notes{width:1920px!important;height:1080px!important;margin:0!important;overflow:hidden!important;break-inside:avoid;break-after:page;page-break-after:always;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body>section:last-child{break-after:auto;page-break-after:auto}
section.slide>aside.notes{display:none!important}
video::-webkit-media-controls{display:none!important}
.kx-print-notes{display:block;position:relative;box-sizing:border-box;padding:120px 140px;background:#fff;color:#14161f;font:400 32px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
.kx-print-notes h2{margin:0 0 40px;font:600 40px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif;color:#5b6070}
.kx-print-notes p{margin:0;white-space:pre-wrap}`;

export interface PrintOptions {
  /** A notes page after each slide. */
  notes: boolean;
  /** The heading of a notes page: the slide's number in the deck. */
  notesTitle: (n: number) => string;
}

/** The deck as one HTML document to print: skipped slides out, assets absolute, notes as pages. */
export function deckPrintHtml(html: string, baseUrl: string, options: PrintOptions): string {
  const deck = parseDeck(html);
  const doc = deck.doc;
  const slides = deck.slideElements();
  slides.forEach((slide, i) => {
    const aside = [...slide.children].find((c) => c.localName === 'aside' && c.classList.contains('notes'));
    const text = aside?.textContent?.trim() ?? '';
    aside?.remove();
    if (slide.hasAttribute('data-skip')) {
      slide.remove();
      return;
    }
    if (!options.notes) return;
    const page = doc.createElement('section');
    page.className = 'kx-print-notes';
    const h2 = doc.createElement('h2');
    h2.textContent = options.notesTitle(i + 1);
    const p = doc.createElement('p');
    p.textContent = text;
    page.append(h2, p);
    slide.after(page);
  });
  // Review comments (names, user ids, text) never leave in a print or a PDF.
  for (const t of doc.querySelectorAll('template[data-comments]')) t.remove();
  for (const img of doc.querySelectorAll('img[loading]')) img.removeAttribute('loading');
  // A link keeps its written target when it is safe to print; `absolutizeTree` would point a
  // relative one at the signed view (a PDF keeps its links, and that URL carries the token).
  const links = [...doc.querySelectorAll('a')]
    .filter((a) => a.hasAttribute('href') || a.hasAttribute('xlink:href'))
    .map((a) => [a, safeLink(a.getAttribute('href') ?? a.getAttribute('xlink:href'), baseUrl)] as const);
  absolutizeTree(doc, baseUrl);
  for (const [a, href] of links) {
    a.removeAttribute('xlink:href');
    if (href) a.setAttribute('href', href);
    else a.removeAttribute('href');
  }
  // In-deck links land on their slide's page.
  for (const slide of doc.querySelectorAll('body > section.slide[data-slide]')) slide.id ||= `slide-${slide.getAttribute('data-slide')}`;
  const style = doc.createElement('style');
  style.id = PRINT_STYLE_ID;
  style.textContent = PRINT_CSS;
  doc.head.appendChild(style);
  const title = doc.querySelector('title');
  if (!title?.textContent) {
    const t = title ?? doc.head.appendChild(doc.createElement('title'));
    t.textContent = 'Deck';
  }
  return serializeDeck(doc);
}

/** A link to a slide of the same deck, as the deck writes it. */
export const SLIDE_LINK = /^#slide-([\w-]+)$/;

/**
 * A link that may leave the editor in an exported file: an in-deck `#slide-<id>`, a `mailto:`,
 * or an absolute http(s) URL off the view's host. The view URL is signed (its token opens the
 * artifact), so nothing on its host — a relative path resolved against it, another artifact's
 * view — is ever written out.
 */
export function safeLink(href: string | null | undefined, viewUrl: string): string | undefined {
  const h = (href ?? '').trim();
  if (SLIDE_LINK.test(h)) return h;
  if (/^mailto:[^\s]+$/i.test(h)) return h;
  if (!/^https?:\/\//i.test(h)) return undefined;
  let url: URL;
  try {
    url = new URL(h);
  } catch {
    return undefined;
  }
  let host = '';
  try {
    host = new URL(viewUrl).host;
  } catch {
    // No view: only the signed-path check below applies.
  }
  if ((host && url.host === host) || /\/artifacts\/s\//.test(url.pathname)) return undefined;
  return h;
}

const URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;

/** A path inside the deck's folder: relative, no scheme, never `..` out of it (checked after decoding). */
function localPath(value: string): string | null {
  const raw = value.trim().split(/[?#]/)[0];
  if (!raw || raw.startsWith('#')) return null;
  const v = decodeURIComponentSafe(raw).replace(/\\/g, '/');
  if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('/')) return null;
  const parts: string[] = [];
  for (const part of v.split('/')) {
    if (part === '..') return null;
    if (part && part !== '.') parts.push(part);
  }
  return parts.length ? parts.join('/') : null;
}

/** The URLs of a `srcset`: each candidate's first token. */
const srcsetUrls = (value: string) =>
  value
    .split(',')
    .map((c) => c.trim().split(/\s+/)[0])
    .filter(Boolean);

const decodeURIComponentSafe = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Every file of the deck's folder its HTML points at (pictures, videos, posters, CSS `url()`). */
export function deckAssetPaths(html: string | Document): string[] {
  const doc = typeof html === 'string' ? new DOMParser().parseFromString(html, 'text/html') : html;
  const found = new Set<string>();
  const add = (v: string | null) => {
    const p = v ? localPath(v) : null;
    if (p) found.add(p);
  };
  for (const el of doc.querySelectorAll('[src],[poster],[srcset]')) {
    add(el.getAttribute('src'));
    add(el.getAttribute('poster'));
    for (const u of srcsetUrls(el.getAttribute('srcset') ?? '')) add(u);
  }
  // `href` only where it loads a file into the deck (a stylesheet or an svg `<image>`), not a link.
  for (const el of doc.querySelectorAll('link[rel~="stylesheet"][href], image[href]')) add(el.getAttribute('href'));
  const css = [
    ...[...doc.querySelectorAll('style')].map((s) => s.textContent ?? ''),
    ...[...doc.querySelectorAll('[style]')].map((s) => s.getAttribute('style') ?? ''),
  ].join('\n');
  for (const m of css.matchAll(URL_RE)) add(m[2]);
  return [...found];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The deck HTML to download: any absolute URL under the signed view folder (with the view's
 * query) turned back into the relative path it stands for, so the file never carries the token.
 * The review comments are left out.
 */
export function portableDeckHtml(html: string, viewUrl: string): string {
  let dir: string;
  try {
    const u = new URL('.', viewUrl);
    dir = u.origin + u.pathname;
  } catch {
    return html;
  }
  const relative = html.replace(new RegExp(`${escapeRe(dir)}([^"'\\s)?#,]*)(\\?[^"'\\s)#,]*)?`, 'g'), (_, path: string) => path || './');
  return dropViewUrls(relative, viewUrl);
}

/** A value that points at the view's host or any signed artifact view: it must not leave. */
function isViewUrl(value: string, viewUrl: string): boolean {
  const v = value.trim().replace(/^['"]|['"]$/g, '');
  if (!/^(https?:)?\/\//i.test(v)) return false;
  try {
    const u = new URL(v, viewUrl);
    return u.host === new URL(viewUrl).host || /\/artifacts\/s\//.test(u.pathname);
  } catch {
    return /\/artifacts\/s\//.test(v);
  }
}

/**
 * Every value still pointing at the view's host or any signed view (an earlier version's, another
 * artifact's) taken out: links through `safeLink`, pictures, srcset candidates, posters, sheets,
 * svg images and CSS `url()`.
 */
function dropViewUrls(html: string, viewUrl: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // Review comments (names, user ids, text) stay in Kortix: a downloaded deck leaves without them.
  for (const t of doc.querySelectorAll('template[data-comments]')) t.remove();
  const bad = (v: string | null) => !!v && isViewUrl(v, viewUrl);
  const css = (text: string) =>
    text
      // `@import "<url>"` (the string form, no `url()`): the whole rule goes.
      .replace(/@import\s+(['"])([^'"]+)\1[^;]*;?/g, (m, _q: string, u: string) => (bad(u) ? '' : m))
      .replace(URL_RE, (m, _q: string, u: string) => (bad(u) ? 'none' : m));
  for (const a of doc.querySelectorAll('a')) {
    for (const name of ['href', 'xlink:href']) {
      const v = a.getAttribute(name);
      if (v !== null && bad(v) && !safeLink(v, viewUrl)) a.removeAttribute(name);
    }
  }
  for (const el of doc.querySelectorAll('*')) {
    for (const name of ['src', 'poster', 'xlink:href']) if (bad(el.getAttribute(name))) el.removeAttribute(name);
    if (el.localName !== 'a' && bad(el.getAttribute('href'))) el.removeAttribute('href');
    const srcset = el.getAttribute('srcset');
    if (srcset !== null) {
      const kept = srcset.split(',').map((c) => c.trim()).filter((c) => c && !bad(c.split(/\s+/)[0]));
      if (kept.length) el.setAttribute('srcset', kept.join(', '));
      else el.removeAttribute('srcset');
    }
    const style = el.getAttribute('style');
    if (style) el.setAttribute('style', css(style));
  }
  for (const s of doc.querySelectorAll('style')) s.textContent = css(s.textContent ?? '');
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

/** A title as a file name: characters a file system refuses become dashes. */
export function safeFileName(name: string, fallback = 'deck'): string {
  return name.replace(/[\\/:*?"<>|]+/g, '-').trim() || fallback;
}
