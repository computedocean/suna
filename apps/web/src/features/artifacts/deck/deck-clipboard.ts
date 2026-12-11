/**
 * Slides on the clipboard. Framework-free (uses `DOMParser` only to read).
 *
 * `text/html` is a `div[data-kortix-slides]` whose attribute holds the slides' `section`
 * markup as JSON and whose visible content is the slide titles, one `<p>` each. Another Kortix
 * deck reads the attribute; a rich-text field (a doc, an email) drops the attribute and pastes
 * the titles. `text/plain` is the titles, one per line. The deck theme is not copied (nor any
 * `<style>` or `<link>` inside a slide): pasted slides take the target deck's theme.
 */

import { newId } from './deck-ids';
import { sanitize } from './deck-sanitize';

export const CLIPBOARD_ATTR = 'data-kortix-slides';

interface Payload {
  v: 1;
  slides: string[];
}

const escapeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s: string) => escapeText(s).replace(/"/g, '&quot;');
const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

/** A slide's title: its `data-name`, else its first heading, else its first text. May be empty. */
export function slideTitle(slide: Element): string {
  const name = squash(slide.getAttribute('data-name'));
  if (name) return name;
  const heading = slide.querySelector('h1, h2, h3, h4, h5, h6, .ts-title, .ts-heading');
  const text = squash(heading?.textContent);
  if (text) return text;
  for (const el of slide.querySelectorAll(':scope > :not(aside.notes)')) {
    const t = squash(el.textContent);
    if (t) return t;
  }
  return '';
}

/** The clipboard data for `slides` (each a `section.slide` outerHTML and its title). */
export function encodeSlides(slides: readonly { html: string; title: string }[]): {
  html: string;
  text: string;
} {
  const payload: Payload = { v: 1, slides: slides.map((s) => s.html) };
  const titles = slides.map((s) => `<p>${escapeText(s.title)}</p>`).join('');
  return {
    html: `<meta charset="utf-8"><div ${CLIPBOARD_ATTR}="${escapeAttr(JSON.stringify(payload))}">${titles}</div>`,
    text: slides.map((s) => s.title).join('\n'),
  };
}

/**
 * The slides in clipboard HTML, each a `section.slide` with no `data-slide` and fresh `data-el`
 * ids, ready for `pasteSlides`. Null when the HTML holds no Kortix slides.
 */
export function decodeSlides(html: string): string[] | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.querySelector(`[${CLIPBOARD_ATTR}]`);
  if (!root) return null;
  let payload: Payload;
  try {
    payload = JSON.parse(root.getAttribute(CLIPBOARD_ATTR) ?? '');
  } catch {
    return null;
  }
  if (payload?.v !== 1 || !Array.isArray(payload.slides)) return null;
  const out: string[] = [];
  for (const markup of payload.slides) {
    if (typeof markup !== 'string') continue;
    const slide = new DOMParser()
      .parseFromString(`<body>${markup}</body>`, 'text/html')
      .querySelector('body > section.slide');
    if (!slide) continue;
    slide.removeAttribute('data-slide');
    // Slide markup only: style sheets inside a slide would restyle the target deck.
    for (const el of slide.querySelectorAll('style, link')) el.remove();
    for (const el of slide.querySelectorAll('[data-el]')) el.setAttribute('data-el', newId());
    out.push(slide.outerHTML);
  }
  return out.length ? out : null;
}

// ---------------------------------------------------------------------------
// Elements

/** The marker of copied slide elements (not slides): `{v:1, slide, elements:[outerHTML]}`. */
export const ELEMENTS_ATTR = 'data-kortix-elements';

interface ElementsPayload {
  v: 1;
  slide: string | null;
  elements: string[];
}

/**
 * The clipboard data for elements (each an element's `outerHTML`) copied from `slide`.
 * `text/html` shows the elements' text; `text/plain` is their text, one line each.
 */
export function encodeElements(elements: readonly string[], slide: string | null): { html: string; text: string } {
  const payload: ElementsPayload = { v: 1, slide, elements: [...elements] };
  const texts = elements
    .map((markup) => squash(new DOMParser().parseFromString(`<body>${markup}</body>`, 'text/html').body.textContent))
    .filter(Boolean);
  return {
    html: `<meta charset="utf-8"><div ${ELEMENTS_ATTR}="${escapeAttr(JSON.stringify(payload))}">${texts.map((t) => `<p>${escapeText(t)}</p>`).join('')}</div>`,
    text: texts.join('\n'),
  };
}

/**
 * The elements in clipboard HTML, sanitized (no scripts, handlers or style sheets), with the
 * slide they came from. Null when the HTML holds no Kortix elements. `pasteElements` gives
 * them new ids.
 */
export function decodeElements(html: string): { slide: string | null; elements: string[] } | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.querySelector(`[${ELEMENTS_ATTR}]`);
  if (!root) return null;
  let payload: ElementsPayload;
  try {
    payload = JSON.parse(root.getAttribute(ELEMENTS_ATTR) ?? '');
  } catch {
    return null;
  }
  if (payload?.v !== 1 || !Array.isArray(payload.elements)) return null;
  const out: string[] = [];
  for (const markup of payload.elements) {
    if (typeof markup !== 'string') continue;
    const body = new DOMParser().parseFromString(`<body>${markup}</body>`, 'text/html').body;
    sanitize(body);
    for (const el of body.querySelectorAll('style, link')) el.remove();
    const el = body.firstElementChild;
    if (el && el.localName !== 'section') out.push(el.outerHTML);
  }
  const slide = typeof payload.slide === 'string' && /^[a-z0-9]{7,}$/.test(payload.slide) ? payload.slide : null;
  return out.length ? { slide, elements: out } : null;
}
