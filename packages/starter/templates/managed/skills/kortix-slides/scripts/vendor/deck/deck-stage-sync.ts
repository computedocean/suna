/**
 * The stage document: the deck in one sandboxed iframe, written once (`stageSrcdoc`) and then
 * patched in place (`syncStage`), so an edit never reloads the frame. Asset URLs in the stage are
 * made absolute (`deck-urls.ts`): the app's CSP ignores the frame's `<base href>`. Framework-free.
 */
import { serializeDeck, type Deck } from './deck-model';
import { absolutizeTree } from './deck-urls';

export const STAGE_STYLE_ID = 'kx-stage';

const escapeAttr = (value: string) => value.replace(/["\\]/g, '\\$&');

/** The editor's own CSS in the stage: one slide at the top left, nothing else of the page. */
export function stageCss(slideId: string | null): string {
  return [
    'html,body{margin:0!important;padding:0!important;width:1920px!important;height:1080px!important;overflow:hidden!important;background:transparent!important;display:block!important}',
    'body>:not(section.slide){display:none!important}',
    'body>section.slide{margin:0!important}',
    'section.slide>aside.notes{display:none!important}',
    // A frame without scripts makes Chrome draw a video's controls; the stage shows the poster.
    'video::-webkit-media-controls{display:none!important}',
    slideId === null
      ? 'body>section.slide{display:none!important}'
      : `body>section.slide:not([data-slide="${escapeAttr(slideId)}"]){display:none!important}`,
  ].join('\n');
}

/** The first document of the stage: the deck, `<base href>` for its assets, the stage CSS. */
export function stageSrcdoc(deck: Deck, baseUrl: string, slideId: string | null): string {
  const doc = deck.doc.cloneNode(true) as Document;
  absolutizeTree(doc, baseUrl);
  // Speaker notes never show on a slide; `syncStage` writes slides without them too.
  for (const notes of doc.querySelectorAll('body > section.slide > aside.notes')) notes.remove();
  const head = doc.head;
  if (baseUrl) {
    const base = doc.createElement('base');
    base.setAttribute('href', baseUrl);
    head.insertBefore(base, head.firstChild);
  }
  const style = doc.createElement('style');
  style.id = STAGE_STYLE_ID;
  style.textContent = stageCss(slideId);
  head.appendChild(style);
  return serializeDeck(doc);
}

/** How long the stage waits for the deck's linked stylesheets before it shows the slide anyway. */
export const STAGE_STYLES_WAIT_MS = 3000;

/**
 * The stage document is ready to show once the srcdoc page is parsed and its linked stylesheets
 * have arrived (a slide without its theme is a flash of the wrong slide), or once `waitedMs`
 * reaches {@link STAGE_STYLES_WAIT_MS}. Waiting for the load event also waits for every image and
 * font, which keeps a heavy deck blank for seconds; the load event then only re-measures. The
 * frame's first `about:blank` page is never the deck.
 */
export function stageReady(
  doc: Pick<Document, 'URL' | 'readyState' | 'querySelectorAll'> | null | undefined,
  waitedMs = 0,
): boolean {
  if (!doc || doc.URL !== 'about:srcdoc' || doc.readyState === 'loading') return false;
  if (waitedMs >= STAGE_STYLES_WAIT_MS) return true;
  return [...doc.querySelectorAll('link[rel~="stylesheet"]')].every((l) => !!(l as HTMLLinkElement).sheet);
}

/** Show `slideId` in a stage document. */
export function showStageSlide(doc: Document, slideId: string | null): void {
  let style = doc.getElementById(STAGE_STYLE_ID);
  if (!style) {
    style = doc.createElement('style');
    style.id = STAGE_STYLE_ID;
    doc.head.appendChild(style);
  }
  const css = stageCss(slideId);
  if (style.textContent !== css) style.textContent = css;
}

/** The crossfade between slides in present mode. */
export const PRESENT_FADE_MS = 200;
const EASE = 'cubic-bezier(0.23,1,0.32,1)';

/**
 * The CSS of a present-mode document: every slide stacked at the top left, only `slideId`
 * shown. With `fade`, the new slide fades in over `prevId`, which stays shown under it; without
 * it the switch is instant. Scripts never run in the frame: the fade is CSS only.
 */
export function presentCss(slideId: string | null, prevId: string | null, fade: boolean): string {
  const at = (id: string) => `body>section.slide[data-slide="${escapeAttr(id)}"]`;
  const rules = [
    'html,body{margin:0!important;padding:0!important;width:1920px!important;height:1080px!important;overflow:hidden!important;background:transparent!important;display:block!important;position:relative!important}',
    'body>:not(section.slide){display:none!important}',
    'body>section.slide{position:absolute!important;left:0!important;top:0!important;margin:0!important;opacity:0!important;visibility:hidden!important;transition:none!important}',
    'section.slide>aside.notes{display:none!important}',
  ];
  if (slideId !== null) {
    const ease = fade ? `;transition:opacity ${PRESENT_FADE_MS}ms ${EASE}!important` : '';
    rules.push(`${at(slideId)}{opacity:1!important;visibility:visible!important;z-index:2${ease}}`);
    if (fade && prevId && prevId !== slideId)
      rules.push(`${at(prevId)}{opacity:1!important;visibility:visible!important;z-index:1}`);
  }
  return rules.join('\n');
}

/** Show `slideId` in a present-mode frame (a stage document). */
export function showPresentSlide(
  doc: Document,
  slideId: string | null,
  prevId: string | null,
  fade: boolean,
): void {
  let style = doc.getElementById(STAGE_STYLE_ID);
  if (!style) {
    style = doc.createElement('style');
    style.id = STAGE_STYLE_ID;
    doc.head.appendChild(style);
  }
  const css = presentCss(slideId, prevId, fade);
  if (style.textContent !== css) style.textContent = css;
}

/**
 * Keep sound and playback to the slide on screen: media in every other slide is paused. With
 * `mute`, every media element is muted (the presenter window: only the audience view plays sound).
 */
export function quietMedia(doc: Document, slideId: string | null, mute: boolean): void {
  for (const el of doc.querySelectorAll<HTMLMediaElement>('video, audio')) {
    if (mute) el.muted = true;
    const slide = el.closest('section.slide');
    if (!slide || slide.getAttribute('data-slide') !== slideId) {
      try {
        el.pause();
      } catch {
        // A media element that cannot pause has nothing playing.
      }
    }
  }
}

// The HTML each stage node was last written from: a slide is replaced only when it changed.
const written = new WeakMap<Node, string>();

/**
 * The slide's live nodes no longer match what was written (text edited in place): the next
 * `syncStage` writes it from the deck, even when the deck HTML is the one it was written from.
 */
export function forgetStageSlide(slide: Node): void {
  written.delete(slide);
}

const headKey = (head: Element) =>
  [...head.children]
    .filter(
      (el) =>
        el.localName === 'style' ||
        (el.localName === 'link' && /stylesheet/i.test(el.getAttribute('rel') ?? '')),
    )
    .map((el) => el.outerHTML)
    .join('\n');

/**
 * Bring a stage document to `deck`: the head's styles and stylesheet links, and each slide whose
 * HTML changed, in deck order. Unchanged slides keep their nodes (no reflow of images, no
 * flash). Returns the ids of the slides it wrote.
 */
export function syncStage(
  doc: Document,
  deck: Deck,
  slideHtml: Record<string, string>,
  baseUrl = '',
  /**
   * The element being edited in place: its slide keeps its live nodes (the caret and the typed
   * text). The editor saves from those nodes, so the deck already matches them.
   */
  keepId: string | null = null,
): string[] {
  const head = doc.head;
  const wantHead = headKey(deck.doc.head);
  if (written.get(head) !== wantHead) {
    for (const el of [...head.children]) {
      if (el.id === STAGE_STYLE_ID || el.localName === 'base') continue;
      if (
        el.localName === 'style' ||
        (el.localName === 'link' && /stylesheet/i.test(el.getAttribute('rel') ?? ''))
      )
        el.remove();
    }
    const stage = doc.getElementById(STAGE_STYLE_ID);
    for (const el of deck.doc.head.children) {
      const isSheet =
        el.localName === 'style' ||
        (el.localName === 'link' && /stylesheet/i.test(el.getAttribute('rel') ?? ''));
      if (isSheet) {
        const copy = doc.importNode(el, true) as Element;
        absolutizeTree(copy, baseUrl);
        head.insertBefore(copy, stage);
      }
    }
    written.set(head, wantHead);
  }

  const body = doc.body;
  const current = new Map<string, Element>();
  for (const el of [...body.children]) {
    if (el.localName === 'section' && el.classList.contains('slide')) {
      const id = el.getAttribute('data-slide');
      if (id && !current.has(id)) current.set(id, el);
      else el.remove();
    }
  }

  const changed: string[] = [];
  const order = deck.slideElements().map((el) => el.getAttribute('data-slide') ?? '');
  let prev: Element | null = null;
  for (const id of order) {
    const html = slideHtml[id];
    if (html === undefined) continue;
    let el = current.get(id) ?? null;
    const kept = !!el && !!keepId && !!el.querySelector(`[data-el="${escapeAttr(keepId)}"]`);
    if (!el || (!kept && (written.get(el) ?? el.outerHTML) !== html)) {
      const template = doc.createElement('template');
      template.innerHTML = html;
      const next = template.content.firstElementChild;
      if (!next) continue;
      absolutizeTree(next, baseUrl);
      if (el) el.replaceWith(next);
      el = next;
      written.set(el, html);
      changed.push(id);
    }
    current.delete(id);
    // Keep deck order: each slide right after the one before it.
    const want: Element | null = prev ? prev.nextElementSibling : firstSlide(body);
    if (want !== el) {
      if (prev) prev.after(el);
      else body.insertBefore(el, firstSlide(body));
    }
    prev = el;
  }
  for (const el of current.values()) el.remove();
  return changed;
}

function firstSlide(body: Element): Element | null {
  return (
    [...body.children].find((c) => c.localName === 'section' && c.classList.contains('slide')) ??
    null
  );
}
