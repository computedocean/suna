/**
 * The `kortix-deck` v1 model: parse, sanitize, id, query and edit a deck held as one HTML
 * document. Framework-free. Every op is pure: it takes the deck HTML (or a `Deck`), edits a
 * fresh copy and returns the new HTML plus the ids of the slides it touched. An op that cannot
 * apply (an unknown id, an invalid group) returns the input HTML unchanged and `slides: []`.
 */
import { aabb, boxCenter, rotateBoxes, unionRects } from './deck-geometry';
import { newId, uniqueId } from './deck-ids';
import { sanitize } from './deck-sanitize';
import { isFontStylesheet } from './deck-thumb-css';

export { isScriptUrl, sanitize } from './deck-sanitize';

export type ElementKind = 'text' | 'image' | 'video' | 'shape' | 'table' | 'group' | 'chart';

export interface SlideInfo {
  id: string;
  name: string | null;
  skip: boolean;
  notes: string;
  index: number;
  /** The `<name>` of the first `l-<name>` class, or null. */
  layout: string | null;
}

export interface TextStyle {
  /** The `<name>` of `.ts-<name>`. */
  name: string;
  /** `<name>` title-cased: `big-number` is `Big Number`. */
  label: string;
  /** The rule body, trimmed. */
  css: string;
}

export interface DeckTheme {
  textStyles: TextStyle[];
  layouts: string[];
  /** Custom properties of the `:root` rule in `#deck-theme`, keyed with the `--` prefix. */
  vars: Record<string, string>;
}

/** An absolute element box in slide pixels. `rotate` is in degrees. */
export interface ElementBox {
  x: number;
  y: number;
  w: number;
  h: number;
  rotate: number;
}

export interface DeckOpResult {
  html: string;
  /** Ids of the slides the op changed or created. Empty when the op did not apply. */
  slides: string[];
  /** Ids of the elements the op created (insert, duplicate, group) or released (ungroup). */
  elements?: string[];
}

export type DeckSource = string | Deck;
export type StylePatch = Record<string, string | null>;
export type ReorderDirection = 'front' | 'back' | 'forward' | 'backward';

const KINDS: readonly ElementKind[] = [
  'text',
  'image',
  'video',
  'shape',
  'table',
  'group',
  'chart',
];
const TEXT_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'blockquote',
  'span',
]);
/** Tags that get a `data-el` below the top level of a slide. */
const ELEMENT_LIKE = new Set([...TEXT_TAGS, 'img', 'video', 'svg', 'table']);
/** Element-like tags whose children are never ids of their own. */
const LEAF_TAGS = new Set([...TEXT_TAGS, 'img', 'video', 'svg', 'table']);
/** Direct slide children that are not content. */
const NON_CONTENT = new Set([
  'style',
  'link',
  'meta',
  'template',
  'script',
  'noscript',
  'br',
  'wbr',
]);
const BOX_PROPS = [
  'position',
  'left',
  'top',
  'right',
  'bottom',
  'inset',
  'width',
  'height',
  'transform',
];

// ---------------------------------------------------------------------------
// Deck

export class Deck {
  constructor(readonly doc: Document) {}

  get title(): string {
    return this.doc.querySelector('title')?.textContent ?? '';
  }

  /** The slide marked as the deck cover (`data-thumbnail` on `<html>`), or null. */
  get thumbnailId(): string | null {
    return this.doc.documentElement.getAttribute('data-thumbnail') || null;
  }

  slideElements(): Element[] {
    return slideElements(this.doc);
  }

  slide(id: string): Element | null {
    return findSlide(this.doc, id);
  }

  element(id: string): Element | null {
    return findElement(this.doc, id);
  }

  slides(): SlideInfo[] {
    return slideElements(this.doc).map((slide, index) => {
      const notes = notesOf(slide);
      const layout = [...slide.classList].find((c) => c.startsWith('l-'));
      return {
        id: slide.getAttribute('data-slide') ?? '',
        name: slide.getAttribute('data-name') || null,
        skip: slide.hasAttribute('data-skip'),
        notes: notes?.textContent ?? '',
        index,
        layout: layout ? layout.slice(2) : null,
      };
    });
  }

  theme(): DeckTheme {
    const css = themeStyle(this.doc)?.textContent ?? '';
    const selectorsOnly = css.replace(/\{[^}]*\}/g, '{}');
    const styles = new Map<string, string>();
    for (const m of css.matchAll(/(?:^|[}\s;])\.ts-([\w-]+)\s*\{([^}]*)\}/g))
      styles.set(m[1], m[2].trim());
    const layouts = new Set<string>();
    for (const m of selectorsOnly.matchAll(/\.l-([\w-]+)/g)) layouts.add(m[1]);
    const vars: Record<string, string> = {};
    const root = css.match(/:root\s*\{([^}]*)\}/);
    if (root) for (const [k, v] of parseDecls(root[1])) if (k.startsWith('--')) vars[k] = v;
    return {
      textStyles: [...styles].map(([name, body]) => ({ name, label: titleCase(name), css: body })),
      layouts: [...layouts],
      vars,
    };
  }
}

/** Parse deck HTML. Runs `sanitize` and `ensureIds` on the result. */
export function parseDeck(html: string): Deck {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  sanitize(doc);
  ensureIds(doc);
  return new Deck(doc);
}

export function serializeDeck(deck: Deck | Document): string {
  const doc = deck instanceof Deck ? deck.doc : deck;
  return `<!doctype html>\n${doc.documentElement.outerHTML}`;
}

// ---------------------------------------------------------------------------
// Ids and kinds

/**
 * Give every slide a `data-slide` and every likely element a `data-el` when missing.
 * Likely elements: direct slide children (not notes), and below them text tags, img, video,
 * svg, table and `[data-kind]` in containers that hold no loose text. Existing ids are kept.
 */
export function ensureIds(doc: Document): void {
  const taken = collectIds(doc);
  // A repeated id: the first holder in document order keeps it, later ones get a new id.
  const seen = new Set<string>();
  for (const el of doc.querySelectorAll('[data-slide],[data-el]')) {
    for (const attr of ['data-slide', 'data-el']) {
      const id = el.getAttribute(attr);
      if (!id) continue;
      if (seen.has(id)) el.setAttribute(attr, uniqueId(taken));
      else seen.add(id);
    }
  }
  for (const slide of slideElements(doc)) {
    if (!slide.getAttribute('data-slide')) slide.setAttribute('data-slide', uniqueId(taken));
    for (const child of slide.children) {
      if (isNotes(child) || NON_CONTENT.has(child.localName.toLowerCase())) continue;
      idElement(child, taken);
    }
  }
}

function idElement(el: Element, taken: Set<string>): void {
  if (!el.getAttribute('data-el')) el.setAttribute('data-el', uniqueId(taken));
  const tag = el.localName.toLowerCase();
  const kind = el.getAttribute('data-kind');
  if (LEAF_TAGS.has(tag) || (kind && kind !== 'group') || hasLooseText(el)) return;
  // An image frame (only child an img) is one image element, as `elementKind` says.
  if (elementKind(el) === 'image') return;
  for (const child of el.children) {
    if (isElementLike(child)) idElement(child, taken);
    else if (!NON_CONTENT.has(child.localName.toLowerCase())) idDescendants(child, taken);
  }
}

/** A node that gets its own `data-el`: an element tag, a `data-kind`, or an image frame. */
function isElementLike(el: Element): boolean {
  return (
    ELEMENT_LIKE.has(el.localName.toLowerCase()) ||
    el.hasAttribute('data-kind') ||
    elementKind(el) === 'image'
  );
}

/** Walk through an un-id'd wrapper (a plain layout div) to the elements inside it. */
function idDescendants(el: Element, taken: Set<string>): void {
  if (LEAF_TAGS.has(el.localName.toLowerCase()) || hasLooseText(el)) return;
  for (const child of el.children) {
    if (isElementLike(child)) idElement(child, taken);
    else idDescendants(child, taken);
  }
}

/** The element's kind: its valid `data-kind`, else inferred from its tag and children. */
export function elementKind(el: Element): ElementKind {
  const explicit = el.getAttribute('data-kind') as ElementKind | null;
  if (explicit && KINDS.includes(explicit)) return explicit;
  const tag = el.localName.toLowerCase();
  if (tag === 'img') return 'image';
  if (tag === 'video') return 'video';
  if (tag === 'table') return 'table';
  if (tag === 'svg') return 'shape';
  if (TEXT_TAGS.has(tag)) return 'text';
  // A frame around one picture (the skill's `div.media`) is the image, not a group.
  if (
    el.children.length === 1 &&
    el.children[0].localName.toLowerCase() === 'img' &&
    !hasLooseText(el)
  )
    return 'image';
  if ([...el.children].some((c) => c.hasAttribute('data-el'))) return 'group';
  if (el.children.length === 0 && !(el.textContent ?? '').trim()) return 'shape';
  return 'text';
}

// ---------------------------------------------------------------------------
// Box and inline style

/** The box written by `setBox`, read back from inline style. Null for an in-flow element. */
export function inlineBox(el: Element): ElementBox | null {
  const style = parseDecls(el.getAttribute('style') ?? '');
  if (style.get('position') !== 'absolute') return null;
  const px = (k: string) => {
    const m = (style.get(k) ?? '').match(/^(-?[\d.]+)px$/);
    return m ? Number(m[1]) : NaN;
  };
  const [x, y, w, h] = ['left', 'top', 'width', 'height'].map(px);
  if ([x, y, w, h].some(Number.isNaN)) return null;
  const rot = (style.get('transform') ?? '').match(/rotate\(\s*(-?[\d.]+)deg\s*\)/);
  return { x, y, w, h, rotate: rot ? Number(rot[1]) : 0 };
}

/** Split a declaration list on top-level `;`, keeping `;` inside quotes and parentheses. */
export function parseDecls(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  const flush = (end: number) => {
    const decl = text.slice(start, end);
    const colon = decl.indexOf(':');
    if (colon > 0) {
      const key = decl.slice(0, colon).trim();
      const value = decl.slice(colon + 1).trim();
      if (key && value) out.set(key.startsWith('--') ? key : key.toLowerCase(), value);
    }
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) {
      flush(i);
      start = i + 1;
    }
  }
  flush(text.length);
  return out;
}

function writeDecls(decls: Map<string, string>): string {
  return [...decls].map(([k, v]) => `${k}:${v}`).join(';');
}

function cssKey(key: string): string {
  return key.startsWith('--') ? key : key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

function applyStyle(el: Element, decls: Map<string, string>): void {
  if (decls.size === 0) el.removeAttribute('style');
  else el.setAttribute('style', writeDecls(decls));
}

function patchStyle(el: Element, patch: StylePatch): void {
  const decls = parseDecls(el.getAttribute('style') ?? '');
  for (const [rawKey, value] of Object.entries(patch)) {
    const key = cssKey(rawKey);
    if (value === null || value === '') decls.delete(key);
    else decls.set(key, value);
  }
  applyStyle(el, decls);
}

function num(v: number): string {
  return String(Math.round(v * 100) / 100);
}

function writeBox(el: Element, box: ElementBox): void {
  const rest = parseDecls(el.getAttribute('style') ?? '');
  for (const k of BOX_PROPS) rest.delete(k);
  const decls = new Map<string, string>([
    ['position', 'absolute'],
    ['left', `${num(box.x)}px`],
    ['top', `${num(box.y)}px`],
    ['width', `${num(box.w)}px`],
    ['height', `${num(box.h)}px`],
  ]);
  if (box.rotate) decls.set('transform', `rotate(${num(box.rotate)}deg)`);
  for (const [k, v] of rest) decls.set(k, v);
  applyStyle(el, decls);
}

// ---------------------------------------------------------------------------
// Slide ops

/** Add a slide after `afterId` (null or unknown: at the end). `layoutHtml` is a `section.slide` or its body. */
export function addSlide(
  src: DeckSource,
  afterId: string | null,
  layoutHtml: string,
): DeckOpResult {
  return edit(src, (doc) => {
    const taken = collectIds(doc);
    const slide = slideFromHtml(doc, layoutHtml);
    slide.setAttribute('data-slide', uniqueId(taken));
    reId(slide, taken, true);
    idSlide(slide, taken);
    placeSlide(doc, afterId ? findSlide(doc, afterId) : null, slide);
    return { slides: [slide.getAttribute('data-slide')!] };
  });
}

export function duplicateSlide(src: DeckSource, id: string): DeckOpResult {
  return edit(src, (doc) => {
    const slide = findSlide(doc, id);
    if (!slide) return null;
    const taken = collectIds(doc);
    const copy = slide.cloneNode(true) as Element;
    copy.setAttribute('data-slide', uniqueId(taken));
    reId(copy, taken, true);
    freshHtmlIds(copy, doc);
    placeSlide(doc, slide, copy);
    return { slides: [copy.getAttribute('data-slide')!] };
  });
}

/** Move a slide so it ends at `toIndex` (clamped) in the new order. */
export function moveSlide(src: DeckSource, id: string, toIndex: number): DeckOpResult {
  return edit(src, (doc) => {
    const slide = findSlide(doc, id);
    if (!slide) return null;
    const others = slideElements(doc).filter((s) => s !== slide);
    const index = Math.max(0, Math.min(others.length, Math.trunc(toIndex)));
    if (slideElements(doc).indexOf(slide) === index) return null;
    detach(slide);
    if (index < others.length) placeBefore(others[index], slide);
    else placeSlide(doc, others.at(-1) ?? null, slide);
    return { slides: [id] };
  });
}

/**
 * Put the slides in `order` (one op, one undo step). Slides `order` leaves out follow the
 * listed ones in their old order; unknown ids are ignored. Returns the ids that moved.
 */
export function orderSlides(src: DeckSource, order: string[]): DeckOpResult {
  return edit(src, (doc) => {
    const slides = slideElements(doc);
    const byId = new Map(slides.map((s) => [s.getAttribute('data-slide') ?? '', s]));
    const listed = order.filter((id, i) => byId.has(id) && order.indexOf(id) === i);
    const seen = new Set(listed);
    const next = [
      ...listed.map((id) => byId.get(id)!),
      ...slides.filter((s) => !seen.has(s.getAttribute('data-slide') ?? '')),
    ];
    if (next.every((s, i) => s === slides[i])) return null;
    const moved = next.filter((s, i) => s !== slides[i]).map((s) => s.getAttribute('data-slide')!);
    // Each slide goes before the one now at its place: the indent and non-slide nodes stay put.
    for (let i = 0; i < next.length; i++) {
      const at = slideElements(doc)[i];
      if (at === next[i]) continue;
      detach(next[i]);
      placeBefore(at, next[i]);
    }
    return { slides: moved };
  });
}

export function deleteSlides(src: DeckSource, ids: string[]): DeckOpResult {
  return edit(src, (doc) => {
    const removed: string[] = [];
    for (const id of ids) {
      const slide = findSlide(doc, id);
      if (!slide) continue;
      detach(slide);
      removed.push(id);
    }
    if (removed.length === 0) return null;
    const thumb = doc.documentElement.getAttribute('data-thumbnail');
    if (thumb && removed.includes(thumb)) doc.documentElement.removeAttribute('data-thumbnail');
    return { slides: removed };
  });
}

export function setSkip(src: DeckSource, id: string, skip: boolean): DeckOpResult {
  return slideEdit(src, id, (slide) => {
    if (skip) slide.setAttribute('data-skip', '');
    else slide.removeAttribute('data-skip');
  });
}

/** Write the speaker notes as plain text. An empty string removes `aside.notes`. */
export function setNotes(src: DeckSource, id: string, text: string): DeckOpResult {
  return slideEdit(src, id, (slide, doc) => {
    let notes = notesOf(slide);
    // Cleared notes keep an empty aside, as every slide a layout makes has one.
    if (!notes && !text) return;
    if (!notes) {
      notes = doc.createElement('aside');
      notes.className = 'notes';
      appendContent(slide, notes, true);
    }
    notes.textContent = text;
  });
}

/** Mark a slide as the deck cover; null clears the mark. */
export function setThumbnail(src: DeckSource, id: string | null): DeckOpResult {
  return edit(src, (doc) => {
    const root = doc.documentElement;
    if (id === null) {
      const old = root.getAttribute('data-thumbnail');
      if (!old) return null;
      root.removeAttribute('data-thumbnail');
      return { slides: [old] };
    }
    if (!findSlide(doc, id)) return null;
    root.setAttribute('data-thumbnail', id);
    return { slides: [id] };
  });
}

/** Patch the inline style of a slide (its background); null or '' removes a property. */
export function setSlideStyle(src: DeckSource, id: string, patch: StylePatch): DeckOpResult {
  if (!safePatch(patch)) return edit(src, () => null);
  return slideEdit(src, id, (slide) => patchStyle(slide, patch));
}

/** What a layout child is for: its text style role or its structural class. */
const ROLE_OF_CLASS: Record<string, string> = {
  'ts-title': 'title',
  'ts-heading': 'title',
  'ts-eyebrow': 'eyebrow',
  'ts-subtitle': 'subtitle',
  'ts-body': 'body',
  'ts-caption': 'caption',
  'ts-stat': 'stat',
  'ts-big-number': 'stat',
  'ts-quote': 'quote',
  media: 'media',
  cols: 'cols',
  col: 'col',
  overlay: 'overlay',
  steps: 'steps',
  data: 'table',
};

function slotRole(el: Element): string | null {
  for (const c of el.classList) if (ROLE_OF_CLASS[c]) return ROLE_OF_CLASS[c];
  if (el.localName.toLowerCase() === 'table') return 'table';
  if (elementKind(el) === 'image') return 'media';
  return null;
}

/** Marks an element a layout added; its value signs the markup as added (see `placeholderSig`). */
const PLACEHOLDER_ATTR = 'data-placeholder';

/** A short hash of what a person can change: class, style and content. */
function placeholderSig(el: Element): string {
  const text = `${el.getAttribute('class') ?? ''}|${el.getAttribute('style') ?? ''}|${el.innerHTML}`;
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const isUntouchedPlaceholder = (el: Element) =>
  el.getAttribute(PLACEHOLDER_ATTR) === placeholderSig(el);

/**
 * Re-apply a layout (`layoutHtml`: a `section.slide` with an `l-<id>` class) to a slide. Each of
 * the layout's slots takes the first in-flow element of the slide with the same role (title,
 * body, image, columns…), which keeps its content and takes the slot's text style. Slots with no
 * match get the layout's placeholder. Elements with no slot stay, after the slots. Nothing the
 * person made is removed: only a placeholder an earlier layout added, never edited, goes when the
 * new layout has no slot for it. Name, skip, style and notes stay.
 */
export function applyLayout(src: DeckSource, id: string, layoutHtml: string): DeckOpResult {
  return edit(src, (doc) => {
    const slide = findSlide(doc, id);
    if (!slide) return null;
    const layout = slideFromHtml(doc, layoutHtml);
    const layoutClass = [...layout.classList].find((c) => c.startsWith('l-')) ?? null;
    const oldClasses = [...slide.classList].filter((c) => c.startsWith('l-'));
    const content = [...slide.children].filter(
      (c) => !isNotes(c) && !NON_CONTENT.has(c.localName.toLowerCase()),
    );
    const free = content.filter(
      (c) => parseDecls(c.getAttribute('style') ?? '').get('position') !== 'absolute',
    );
    const used = new Set<Element>();
    const taken = collectIds(doc);
    const order: Element[] = [];
    let changed = !(oldClasses.length === 1 && oldClasses[0] === layoutClass) && !!layoutClass;
    // The layout's notes aside is not a slot: the slide keeps its own notes (or gets an empty aside).
    const layoutHasNotes = [...layout.children].some(isNotes);
    for (const slot of [...layout.children].filter((c) => !isNotes(c))) {
      const role = slotRole(slot);
      const match = role ? free.find((c) => !used.has(c) && slotRole(c) === role) : undefined;
      if (match) {
        used.add(match);
        const untouched = isUntouchedPlaceholder(match);
        const want = [...slot.classList].filter((c) => c.startsWith('ts-'));
        const have = [...match.classList].filter((c) => c.startsWith('ts-'));
        if (want.length && want.join(' ') !== have.join(' ')) {
          for (const c of have) match.classList.remove(c);
          for (const c of want) match.classList.add(c);
          changed = true;
        }
        // Still a placeholder in its new slot: sign it again; an edited one is content now.
        if (untouched) match.setAttribute(PLACEHOLDER_ATTR, placeholderSig(match));
        else match.removeAttribute(PLACEHOLDER_ATTR);
        order.push(match);
      } else {
        reId(slot, taken, true);
        idElement(slot, taken);
        slot.setAttribute(PLACEHOLDER_ATTR, placeholderSig(slot));
        order.push(slot);
        changed = true;
      }
    }
    // A placeholder an earlier layout added, never edited, with no slot here: it goes.
    const dropped = content.filter((c) => !used.has(c) && isUntouchedPlaceholder(c));
    if (dropped.length) changed = true;
    const rest = content.filter((c) => !used.has(c) && !dropped.includes(c));
    const next = [...order, ...rest];
    if (!changed && next.every((c, i) => c === content[i])) return null;
    if (layoutClass) {
      for (const c of oldClasses) slide.classList.remove(c);
      slide.classList.add(layoutClass);
    }
    // Rebuild the content run: kept and new elements in slot order, then the rest; head-like
    // nodes (style, link) and the notes stay.
    for (const c of content) detach(c);
    const notes = notesOf(slide);
    for (const c of next) {
      if (notes) placeBefore(notes, c);
      else {
        slide.appendChild(doc.createTextNode('\n  '));
        slide.appendChild(c);
      }
    }
    if (!notes) {
      const last = slide.lastChild;
      if (!(last && last.nodeType === 3 && /\n\s*$/.test(last.textContent ?? '')))
        slide.appendChild(doc.createTextNode('\n'));
      if (layoutHasNotes) {
        const aside = doc.createElement('aside');
        aside.className = 'notes';
        appendContent(slide, aside, true);
      }
    }
    return { slides: [id] };
  });
}

/** Set `data-name`. A blank name removes it. */
export function renameSlide(src: DeckSource, id: string, name: string): DeckOpResult {
  return slideEdit(src, id, (slide) => {
    if (name.trim()) slide.setAttribute('data-name', name.trim());
    else slide.removeAttribute('data-name');
  });
}

/**
 * Write the deck's name into `<title>` (made in `<head>` when missing). A blank or unchanged
 * name changes nothing. Touches no slide: callers use the html (rename runs it on every undo step).
 */
export function setTitle(src: DeckSource, title: string): DeckOpResult {
  const next = title.trim();
  return edit(src, (doc) => {
    if (!next) return null;
    let el = doc.querySelector('title');
    if (el?.textContent === next) return null;
    if (!el) el = doc.head.appendChild(doc.createElement('title'));
    el.textContent = next;
    return { slides: [] };
  });
}

/** Insert copied slides after `afterId` (null or unknown: at the end). Ids that collide are replaced. */
export function pasteSlides(
  src: DeckSource,
  htmls: string[],
  afterId: string | null,
): DeckOpResult {
  return edit(src, (doc) => {
    const taken = collectIds(doc);
    let anchor = afterId ? findSlide(doc, afterId) : null;
    if (!anchor) anchor = slideElements(doc).at(-1) ?? null;
    const added: string[] = [];
    for (const html of htmls) {
      const slide = slideFromHtml(doc, html);
      const own = slide.getAttribute('data-slide');
      if (!own || !/^[a-z0-9]{7,}$/.test(own) || taken.has(own))
        slide.setAttribute('data-slide', uniqueId(taken));
      else taken.add(own);
      reId(slide, taken, false);
      idSlide(slide, taken);
      freshHtmlIds(slide, doc);
      placeSlide(doc, anchor, slide);
      anchor = slide;
      added.push(slide.getAttribute('data-slide')!);
    }
    return added.length ? { slides: added } : null;
  });
}

// ---------------------------------------------------------------------------
// Element ops

export function setElementHtml(src: DeckSource, elId: string, innerHtml: string): DeckOpResult {
  return elementEdit(src, elId, (el, doc) => {
    el.innerHTML = '';
    const taken = collectIds(doc);
    el.innerHTML = innerHtml;
    sanitize(el);
    for (const child of [...el.children]) reId(child, taken, false);
  });
}

/**
 * Replace an element with `outerHtml` (one element), keeping its `data-el`: a text element that
 * becomes a list or a paragraph again. The markup is sanitized; inner ids are made unique.
 */
export function replaceElement(src: DeckSource, elId: string, outerHtml: string): DeckOpResult {
  return edit(src, (doc) => {
    const el = findElement(doc, elId);
    if (!el) return null;
    const template = doc.createElement('template');
    template.innerHTML = outerHtml.trim();
    const content = template.content;
    const first = content.firstElementChild;
    if (!first || content.childNodes.length !== 1) return null;
    sanitize(content);
    // Read again: sanitizing removes a blocked root (a script, an iframe).
    const next = content.firstElementChild;
    if (next !== first || content.childNodes.length !== 1) return null;
    const taken = collectIds(doc);
    el.replaceWith(next);
    next.setAttribute('data-el', elId);
    for (const child of [...next.children]) reId(child, taken, false);
    return { slides: [slideIdOf(next)].filter((s): s is string => !!s) };
  });
}

/** Set (or remove, null) `data-*` attributes of an element other than `data-el`. */
export function setElementAttrs(
  src: DeckSource,
  elId: string,
  attrs: Record<string, string | null>,
): DeckOpResult {
  const names = Object.keys(attrs);
  if (!names.length || names.some((n) => !/^data-[a-z][\w-]*$/.test(n) || n === 'data-el'))
    return edit(src, () => null);
  return elementEdit(src, elId, (el) => {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === null) el.removeAttribute(name);
      else el.setAttribute(name, value);
    }
  });
}

/** Patch inline style. Keys are CSS names (camelCase is converted); null or '' removes a property. */
export function setElementStyle(src: DeckSource, elId: string, patch: StylePatch): DeckOpResult {
  return elementEdit(src, elId, (el) => patchStyle(el, patch));
}

/**
 * True when `value` stays one CSS value inside a declaration: no `;` outside quotes and
 * parentheses, and no `{`, `}` or `<` (a value written from a field cannot add a declaration).
 */
export function isSafeCssValue(value: string): boolean {
  // A comment opener or closer swallows the declarations after it; a backslash escapes past a
  // quote or a parenthesis. Neither belongs in a value the panel writes.
  if (/[{}<\\]|\/\*|\*\//.test(value)) return false;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) return false;
  }
  return !quote && depth === 0;
}

const safePatch = (patch: StylePatch) =>
  Object.values(patch).every((v) => v === null || isSafeCssValue(v));

/**
 * Patch the inline style of several elements in one op (the properties panel: a field edits the
 * whole selection). Unknown ids are skipped; a value that is not one CSS value refuses the op.
 */
export function setElementsStyle(src: DeckSource, ids: readonly string[], patch: StylePatch): DeckOpResult {
  return edit(src, (doc) => {
    if (!safePatch(patch)) return null;
    const slides: string[] = [];
    for (const id of ids) {
      const el = findElement(doc, id);
      if (!el) continue;
      patchStyle(el, patch);
      const slide = slideIdOf(el);
      if (slide && !slides.includes(slide)) slides.push(slide);
    }
    return slides.length ? { slides } : null;
  });
}

export function setElementClass(
  src: DeckSource,
  elId: string,
  add: string[],
  remove: string[],
): DeckOpResult {
  return elementEdit(src, elId, (el) => {
    for (const c of classTokens(remove)) el.classList.remove(c);
    for (const c of classTokens(add)) el.classList.add(c);
    if (el.classList.length === 0) el.removeAttribute('class');
  });
}

/**
 * Place an element at an absolute box ("detach" from flow): writes `position:absolute`, left,
 * top, width, height and `transform:rotate()` (omitted at 0deg) first, and keeps every other
 * inline property.
 */
export function setBox(src: DeckSource, elId: string, box: ElementBox): DeckOpResult {
  if (!finiteBox(box)) return edit(src, () => null);
  return elementEdit(src, elId, (el) => writeBox(el, box));
}

/** A box a measurement got wrong (NaN, Infinity) is never written: the file would hold `NaNpx`. */
function finiteBox(box: ElementBox): boolean {
  return [box.x, box.y, box.w, box.h, box.rotate ?? 0].every(Number.isFinite);
}

/** Append elements to a slide, before its notes. New and colliding ids are assigned. */
/** The inline `z-index` of an element, or null. */
function inlineZ(el: Element): number | null {
  const z = Number.parseInt(parseDecls(el.getAttribute('style') ?? '').get('z-index') ?? '', 10);
  return Number.isFinite(z) ? z : null;
}

/** Give `el` a `z-index`, and `position:relative` when it has no inline position (no visual move). */
function setZ(el: Element, z: number): void {
  const patch: StylePatch = { 'z-index': String(z) };
  if (!parseDecls(el.getAttribute('style') ?? '').has('position')) patch.position = 'relative';
  patchStyle(el, patch);
}

/**
 * A new element on a level whose siblings carry inline `z-index` (a reorder wrote them) would
 * paint behind them at `z-index:auto`: it goes on top, at the level's highest z-index + 1.
 */
function stackOnTop(el: Element): void {
  const parent = el.parentElement;
  if (!parent) return;
  const zs = [...parent.children]
    .filter((c) => c !== el && c.hasAttribute('data-el'))
    .map(inlineZ)
    .filter((z): z is number => z !== null);
  if (zs.length) setZ(el, Math.max(...zs) + 1);
}

export function insertElement(src: DeckSource, slideId: string, html: string): DeckOpResult {
  return edit(src, (doc) => {
    const slide = findSlide(doc, slideId);
    if (!slide) return null;
    const taken = collectIds(doc);
    const added: string[] = [];
    for (const el of fragmentElements(doc, html)) {
      reId(el, taken, false);
      idElement(el, taken);
      appendContent(slide, el, false);
      stackOnTop(el);
      added.push(el.getAttribute('data-el')!);
    }
    return added.length ? { slides: [slideId], elements: added } : null;
  });
}

export function deleteElements(src: DeckSource, ids: string[]): DeckOpResult {
  return edit(src, (doc) => {
    const slides = new Set<string>();
    for (const id of ids) {
      const el = findElement(doc, id);
      if (!el) continue;
      const slide = slideIdOf(el);
      if (slide) slides.add(slide);
      detach(el);
    }
    return slides.size ? { slides: [...slides] } : null;
  });
}

/** Copy elements next to their source. Absolute copies shift by `offset` px. */
export function duplicateElements(
  src: DeckSource,
  ids: string[],
  offset: number | { x: number; y: number } = 0,
): DeckOpResult {
  const dx = typeof offset === 'number' ? offset : offset.x;
  const dy = typeof offset === 'number' ? offset : offset.y;
  return edit(src, (doc) => {
    const taken = collectIds(doc);
    const slides = new Set<string>();
    const added: string[] = [];
    for (const id of ids) {
      const el = findElement(doc, id);
      if (!el) continue;
      const copy = el.cloneNode(true) as Element;
      reId(copy, taken, true);
      freshHtmlIds(copy, doc);
      const box = inlineBox(copy);
      if (box) writeBox(copy, { ...box, x: box.x + dx, y: box.y + dy });
      placeAfter(el, copy);
      stackOnTop(copy);
      added.push(copy.getAttribute('data-el')!);
      const slide = slideIdOf(el);
      if (slide) slides.add(slide);
    }
    return added.length ? { slides: [...slides], elements: added } : null;
  });
}

/** Change stacking (document) order among sibling elements. Notes stay last. */
export function reorder(src: DeckSource, elId: string, direction: ReorderDirection): DeckOpResult {
  return edit(src, (doc) => {
    const el = findElement(doc, elId);
    const parent = el?.parentElement;
    if (!el || !parent) return null;
    const siblings = [...parent.children].filter((c) => c.hasAttribute('data-el'));
    const i = siblings.indexOf(el);
    const target =
      direction === 'front'
        ? siblings.at(-1)
        : direction === 'back'
          ? siblings[0]
          : direction === 'forward'
            ? siblings[i + 1]
            : siblings[i - 1];
    if (!target || target === el) return null;
    detach(el);
    if (direction === 'front' || direction === 'forward') placeAfter(target, el);
    else placeBefore(target, el);
    return { slides: [slideIdOf(el)].filter((s): s is string => !!s) };
  });
}

/** Wrap sibling elements (same parent, 2+) in a `div[data-kind=group]` at the first one's place. */
export function group(src: DeckSource, ids: string[]): DeckOpResult {
  return edit(src, (doc) => {
    const els = [...new Set(ids)].map((id) => findElement(doc, id));
    if (els.length < 2 || els.some((e) => !e)) return null;
    const parent = els[0]!.parentElement;
    if (!parent || els.some((e) => e!.parentElement !== parent)) return null;
    const ordered = [...parent.children].filter((c) => els.includes(c));
    const wrapper = doc.createElement('div');
    wrapper.setAttribute('data-el', uniqueId(collectIds(doc)));
    wrapper.setAttribute('data-kind', 'group');
    parent.insertBefore(wrapper, ordered[0]);
    // The group stacks where its top member did; the members keep their order inside it.
    const zs = ordered.map(inlineZ).filter((z): z is number => z !== null);
    if (zs.length) setZ(wrapper, Math.max(...zs));
    for (const el of ordered) {
      detach(el);
      wrapper.appendChild(el);
    }
    return {
      slides: [slideIdOf(wrapper)].filter((s): s is string => !!s),
      elements: [wrapper.getAttribute('data-el')!],
    };
  });
}

/** Replace a group with its children. An absolutely placed group adds its offset to absolute children. */
export function ungroup(src: DeckSource, id: string): DeckOpResult {
  return edit(src, (doc) => {
    const wrapper = findElement(doc, id);
    if (!wrapper || elementKind(wrapper) !== 'group') return null;
    const offset = inlineBox(wrapper);
    const groupZ = inlineZ(wrapper);
    const released: string[] = [];
    for (const node of [...wrapper.childNodes]) {
      if (node.nodeType === 3 && !(node.textContent ?? '').trim()) continue;
      if (node.nodeType === 1) {
        const child = node as Element;
        const box = offset && inlineBox(child);
        if (box && offset) {
          // Back to slide coordinates: shift by the group's origin, then turn with the group.
          const placed = { ...box, x: box.x + offset.x, y: box.y + offset.y };
          const [turned] = offset.rotate
            ? rotateBoxes([placed], boxCenter(offset), offset.rotate)
            : [placed];
          const r = (v: number) => Math.round(v * 100) / 100;
          writeBox(child, {
            x: r(turned.x),
            y: r(turned.y),
            w: r(turned.w),
            h: r(turned.h),
            rotate: r(turned.rotate),
          });
        }
        // Released children stack where the group did (in their order, by document order).
        if (groupZ !== null && child.hasAttribute('data-el')) setZ(child, groupZ);
        const childId = child.getAttribute('data-el');
        if (childId) released.push(childId);
      }
      placeBefore(wrapper, node);
    }
    const slide = slideIdOf(wrapper);
    detach(wrapper);
    return { slides: slide ? [slide] : [], elements: released };
  });
}

// ---------------------------------------------------------------------------
// Selection ops (several elements, one undo step)

export interface BoxEntry {
  id: string;
  /** The box in the element's containing block (the slide, or a positioned group). */
  box: ElementBox;
  /** Extra inline style written with the box (a detach writes `margin:0`). */
  style?: StylePatch;
}

/** `setBox` for several elements in one op. Unknown ids are skipped. */
export function setBoxes(src: DeckSource, entries: readonly BoxEntry[]): DeckOpResult {
  return edit(src, (doc) => {
    const slides = new Set<string>();
    for (const { id, box, style } of entries) {
      const el = findElement(doc, id);
      if (!el || !finiteBox(box)) continue;
      if (style) patchStyle(el, style);
      writeBox(el, box);
      const slide = slideIdOf(el);
      if (slide) slides.add(slide);
    }
    return slides.size ? { slides: [...slides] } : null;
  });
}

/** A copy of `el` placed at an absolute box: the element clipboard's form. `el` is not changed. */
export function placedMarkup(el: Element, box: ElementBox, style?: StylePatch): string {
  const copy = el.cloneNode(true) as Element;
  if (style) patchStyle(copy, style);
  writeBox(copy, box);
  return copy.outerHTML;
}

/** Remove elements (the selection's Delete). */
export const removeElements = deleteElements;

/**
 * Group sibling elements. When every one of them is absolutely placed, the group is placed at
 * their bounds (rotation included) and their boxes become relative to it, so nothing moves.
 * Otherwise it is `group`: a plain wrapper at the first one's place.
 */
export function groupElements(src: DeckSource, ids: string[]): DeckOpResult {
  const grouped = group(src, ids);
  if (!grouped.elements?.length) return grouped;
  const deck = parseDeck(grouped.html);
  const wrapper = deck.element(grouped.elements[0]);
  if (!wrapper) return grouped;
  const kids = [...wrapper.children].filter((c) => c.hasAttribute('data-el'));
  const boxes = kids.map(inlineBox);
  if (boxes.some((b) => !b)) return grouped;
  const bounds = unionRects(boxes.map((b) => aabb(b!)))!;
  const r = (v: number) => Math.round(v * 100) / 100;
  writeBox(wrapper, { x: r(bounds.x), y: r(bounds.y), w: r(bounds.w), h: r(bounds.h), rotate: 0 });
  kids.forEach((kid, i) => {
    const b = boxes[i]!;
    writeBox(kid, { ...b, x: r(b.x - bounds.x), y: r(b.y - bounds.y) });
  });
  return { ...grouped, html: serializeDeck(deck) };
}

/** Ungroup each group in `ids` (others are ignored): one op, the released children reported. */
export function ungroupElements(src: DeckSource, ids: string[]): DeckOpResult {
  let html = typeof src === 'string' ? src : serializeDeck(src);
  const slides = new Set<string>();
  const released: string[] = [];
  for (const id of ids) {
    const r = ungroup(html, id);
    if (!r.slides.length) continue;
    html = r.html;
    r.slides.forEach((s) => slides.add(s));
    released.push(...(r.elements ?? []));
  }
  if (!slides.size) return { html: typeof src === 'string' ? src : serializeDeck(src), slides: [] };
  return { html, slides: [...slides], elements: released };
}

/** What only the stage can measure for a reorder. */
export interface ReorderStage {
  /** Elements positioned by a class (no inline `position`): they need no `position:relative`. */
  placed?: readonly string[];
  /** Computed `z-index` of elements that stack through a class (no inline `z-index`). */
  z?: Readonly<Record<string, number>>;
}

/**
 * Change the stacking order of a selection among its sibling elements, keeping the selection's
 * own order. The document order never changes (an in-flow element would move): the new order is
 * written as `z-index` 1..n on every sibling element. A sibling without an inline `position`
 * gets `position:relative` (no visual move), unless `placed` lists it (it is positioned by a class).
 * `front`/`back` move past every sibling; `forward`/`backward` past the next unselected one.
 */
export function reorderElements(
  src: DeckSource,
  ids: string[],
  direction: ReorderDirection,
  stage: ReorderStage = {},
): DeckOpResult {
  const placed = stage.placed ?? [];
  return edit(src, (doc) => {
    const els = ids.map((id) => findElement(doc, id)).filter((e): e is Element => !!e);
    const byParent = new Map<Element, Element[]>();
    for (const el of els) {
      const parent = el.parentElement;
      if (!parent) continue;
      byParent.set(parent, [...(byParent.get(parent) ?? []), el]);
    }
    const slides = new Set<string>();
    for (const [parent, picked] of byParent) {
      const siblings = [...parent.children].filter((c) => c.hasAttribute('data-el'));
      const zOf = (c: Element) => inlineZ(c) ?? stage.z?.[c.getAttribute('data-el') ?? ''] ?? 0;
      // The stacking order now: z-index, then document order.
      const before = siblings
        .map((c, i) => ({ c, z: zOf(c), i }))
        .sort((a, b) => a.z - b.z || a.i - b.i)
        .map((x) => x.c);
      const set = new Set(picked);
      const rest = before.filter((c) => !set.has(c));
      const chosen = before.filter((c) => set.has(c));
      let order: Element[];
      if (direction === 'front') order = [...rest, ...chosen];
      else if (direction === 'back') order = [...chosen, ...rest];
      else {
        order = [...before];
        const step = direction === 'forward' ? 1 : -1;
        for (const el of direction === 'forward' ? [...chosen].reverse() : chosen) {
          const i = order.indexOf(el);
          let j = i + step;
          while (j >= 0 && j < order.length && set.has(order[j])) j += step;
          if (j < 0 || j >= order.length) continue;
          order.splice(i, 1);
          order.splice(j, 0, el);
        }
      }
      if (order.every((c, i) => c === before[i])) continue;
      order.forEach((c, i) => {
        const decls = parseDecls(c.getAttribute('style') ?? '');
        const patch: StylePatch = { 'z-index': String(i + 1) };
        if (!decls.has('position') && !placed.includes(c.getAttribute('data-el') ?? ''))
          patch.position = 'relative';
        patchStyle(c, patch);
      });
      // A group is not a stacking context by itself: without one the new order escapes it.
      if (parent.hasAttribute('data-el')) patchStyle(parent, { isolation: 'isolate' });
      const slide = slideIdOf(picked[0]);
      if (slide) slides.add(slide);
    }
    return slides.size ? { slides: [...slides] } : null;
  });
}

/**
 * Paste copied elements onto a slide (before its notes). Every id is new, the markup is
 * sanitized, and absolutely placed copies shift by `offset` px.
 */
export function pasteElements(
  src: DeckSource,
  slideId: string,
  htmls: readonly string[],
  offset = 0,
): DeckOpResult {
  return edit(src, (doc) => {
    const slide = findSlide(doc, slideId);
    if (!slide) return null;
    const taken = collectIds(doc);
    const added: string[] = [];
    for (const html of htmls) {
      for (const el of fragmentElements(doc, html)) {
        if (isNotes(el) || NON_CONTENT.has(el.localName.toLowerCase())) continue;
        if (el.localName.toLowerCase() === 'section') continue;
        reId(el, taken, true);
        if (!el.getAttribute('data-el')) el.setAttribute('data-el', uniqueId(taken));
        freshHtmlIds(el, doc);
        idElement(el, taken);
        const box = inlineBox(el);
        if (box && offset) writeBox(el, { ...box, x: box.x + offset, y: box.y + offset });
        appendContent(slide, el, false);
        stackOnTop(el);
        added.push(el.getAttribute('data-el')!);
      }
    }
    return added.length ? { slides: [slideId], elements: added } : null;
  });
}

// ---------------------------------------------------------------------------
// Theme

/** Patch `:root` custom properties in `#deck-theme`. Keys with or without `--`; null removes. */
export function setTheme(src: DeckSource, vars: Record<string, string | null>): DeckOpResult {
  return edit(src, (doc) => {
    let style = themeStyle(doc);
    if (!style) {
      style = doc.createElement('style');
      style.id = 'deck-theme';
      style.textContent = '\n:root{}\n';
      doc.head.appendChild(style);
    }
    const css = style.textContent ?? '';
    const match = css.match(/:root\s*\{([^}]*)\}/);
    const decls = parseDecls(match ? match[1] : '');
    for (const [raw, value] of Object.entries(vars)) {
      const key = raw.startsWith('--') ? raw : `--${raw}`;
      // A value or key that could close the rule or the <style> element is refused.
      if (!/^--[\w-]+$/.test(key)) return null;
      if (value !== null && (/[<{};]/.test(value) || !isSafeCssValue(value))) return null;
      // A variable that reads itself is a cycle: every rule that uses it gets nothing.
      if (value !== null && new RegExp(`var\\(\\s*${key}\\s*[,)]`).test(value)) return null;
      if (value === null || value === '') decls.delete(key);
      else decls.set(key, value);
    }
    const rule = `:root{${writeDecls(decls)}}`;
    style.textContent = match ? css.replace(match[0], () => rule) : `\n${rule}${css}`;
    return {
      slides: slideElements(doc)
        .map((s) => s.getAttribute('data-slide') ?? '')
        .filter(Boolean),
    };
  });
}

/**
 * Add `<link rel="stylesheet" href>` to the head for a web font. Only https stylesheets on the
 * font hosts the thumbnails load (`isFontStylesheet`); a link already there is not added again.
 */
export function ensureFontLink(src: DeckSource, href: string): DeckOpResult {
  return edit(src, (doc) => {
    if (!isFontStylesheet(href)) return null;
    const links = [...doc.head.querySelectorAll('link[rel~="stylesheet"]')];
    if (links.some((l) => l.getAttribute('href') === href)) return null;
    const link = doc.createElement('link');
    link.setAttribute('rel', 'stylesheet');
    link.setAttribute('href', href);
    const theme = themeStyle(doc);
    if (theme && theme.parentNode === doc.head) doc.head.insertBefore(link, theme);
    else doc.head.appendChild(link);
    return {
      slides: slideElements(doc)
        .map((s) => s.getAttribute('data-slide') ?? '')
        .filter(Boolean),
    };
  });
}

// ---------------------------------------------------------------------------
// Internals

type EditFn = (doc: Document) => Omit<DeckOpResult, 'html'> | null;

function edit(src: DeckSource, fn: EditFn): DeckOpResult {
  const doc = typeof src === 'string' ? parseDeck(src).doc : (src.doc.cloneNode(true) as Document);
  const result = fn(doc);
  if (!result) return { html: typeof src === 'string' ? src : serializeDeck(src), slides: [] };
  return { html: serializeDeck(doc), ...result };
}

function slideEdit(
  src: DeckSource,
  id: string,
  fn: (slide: Element, doc: Document) => void,
): DeckOpResult {
  return edit(src, (doc) => {
    const slide = findSlide(doc, id);
    if (!slide) return null;
    fn(slide, doc);
    return { slides: [id] };
  });
}

function elementEdit(
  src: DeckSource,
  id: string,
  fn: (el: Element, doc: Document) => void,
): DeckOpResult {
  return edit(src, (doc) => {
    const el = findElement(doc, id);
    if (!el) return null;
    fn(el, doc);
    return { slides: [slideIdOf(el)].filter((s): s is string => !!s) };
  });
}

function slideElements(doc: Document): Element[] {
  return [...doc.body.children].filter(
    (c) => c.localName.toLowerCase() === 'section' && c.classList.contains('slide'),
  );
}

function findSlide(doc: Document, id: string): Element | null {
  return slideElements(doc).find((s) => s.getAttribute('data-slide') === id) ?? null;
}

function findElement(doc: Document, id: string): Element | null {
  for (const el of doc.querySelectorAll('[data-el]'))
    if (el.getAttribute('data-el') === id) return el;
  return null;
}

function slideIdOf(el: Element): string | null {
  return el.closest('section.slide')?.getAttribute('data-slide') ?? null;
}

function isNotes(el: Element): boolean {
  return el.localName.toLowerCase() === 'aside' && el.classList.contains('notes');
}

function notesOf(slide: Element): Element | null {
  return [...slide.children].find(isNotes) ?? null;
}

function themeStyle(doc: Document): Element | null {
  return doc.querySelector('style#deck-theme');
}

function hasLooseText(el: Element): boolean {
  return [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '');
}

/** Class names from user input: split on whitespace, blanks dropped (classList throws on them). */
function classTokens(list: string[]): string[] {
  return list.flatMap((c) => c.split(/\s+/)).filter(Boolean);
}

function titleCase(name: string): string {
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

function collectIds(doc: Document): Set<string> {
  const ids = new Set<string>();
  for (const el of doc.querySelectorAll('[data-slide],[data-el]')) {
    const s = el.getAttribute('data-slide');
    const e = el.getAttribute('data-el');
    if (s) ids.add(s);
    if (e) ids.add(e);
  }
  return ids;
}

/** Replace `data-el` ids under (and on) `root`: all of them when `force`, else only taken ones. */
function reId(root: Element, taken: Set<string>, force: boolean): void {
  const els = [...root.querySelectorAll('[data-el]')];
  if (root.hasAttribute('data-el')) els.unshift(root);
  for (const el of els) {
    const id = el.getAttribute('data-el');
    if (!id || force || taken.has(id)) el.setAttribute('data-el', uniqueId(taken));
    else taken.add(id);
  }
}

/**
 * New values for every HTML `id` under (and on) `root` that the document uses already or that a
 * paste repeats, and every `url(#id)` / `href="#id"` reference inside `root` rewritten to match.
 */
function freshHtmlIds(root: Element, doc: Document): void {
  const els = [...root.querySelectorAll('[id]')];
  if (root.hasAttribute('id')) els.unshift(root);
  if (!els.length) return;
  const used = new Set([...doc.querySelectorAll('[id]')].map((e) => e.id));
  const renamed = new Map<string, string>();
  for (const el of els) {
    const old = el.id;
    if (!old) continue;
    let next = `${old}-${newId()}`;
    while (used.has(next)) next = `${old}-${newId()}`;
    used.add(next);
    renamed.set(old, next);
    el.id = next;
  }
  // One pass per value with an exact token match: `#a` never rewrites `#a-b`.
  const swap = (m: string, id: string) => (renamed.has(id) ? `#${renamed.get(id)}` : m);
  const all = [root, ...root.querySelectorAll('*')];
  for (const el of all) {
    for (const attr of [...el.attributes]) {
      let value = attr.value.replace(
        /url\(\s*(['"]?)#([\w-]+)\1\s*\)/g,
        (m, q: string, id: string) => (renamed.has(id) ? `url(${q}#${renamed.get(id)}${q})` : m),
      );
      if (/^(href|xlink:href)$/i.test(attr.name)) value = value.replace(/^#([\w-]+)$/, swap);
      if (value !== attr.value) el.setAttribute(attr.name, value);
    }
  }
}

function idSlide(slide: Element, taken: Set<string>): void {
  for (const child of slide.children) {
    if (isNotes(child) || NON_CONTENT.has(child.localName.toLowerCase())) continue;
    idElement(child, taken);
  }
}

function fragmentElements(doc: Document, html: string): Element[] {
  const template = doc.createElement('template') as HTMLTemplateElement;
  template.innerHTML = html;
  sanitize(template.content);
  return [...template.content.children].map((c) => doc.importNode(c, true) as Element);
}

function slideFromHtml(doc: Document, html: string): Element {
  const els = fragmentElements(doc, html);
  const first = els[0];
  if (first && first.localName.toLowerCase() === 'section' && first.classList.contains('slide'))
    return first;
  const slide = doc.createElement('section');
  slide.className = 'slide';
  for (const el of els) {
    slide.appendChild(doc.createTextNode('\n  '));
    slide.appendChild(el);
  }
  if (els.length) slide.appendChild(doc.createTextNode('\n'));
  return slide;
}

function leadingSpace(el: Node): Node | null {
  const prev = el.previousSibling;
  return prev && prev.nodeType === 3 && !(prev.textContent ?? '').trim() ? prev : null;
}

/** Remove a node and the whitespace that indents it. */
function detach(node: Node): void {
  leadingSpace(node)?.parentNode?.removeChild(leadingSpace(node)!);
  node.parentNode?.removeChild(node);
}

function indentOf(ref: Node): Node | null {
  return leadingSpace(ref)?.cloneNode() ?? null;
}

function placeAfter(ref: Node, node: Node): void {
  const parent = ref.parentNode!;
  const indent = indentOf(ref);
  const next = ref.nextSibling;
  if (indent) parent.insertBefore(indent, next);
  parent.insertBefore(node, next);
}

function placeBefore(ref: Node, node: Node): void {
  const parent = ref.parentNode!;
  const indent = indentOf(ref);
  parent.insertBefore(node, ref);
  if (indent) parent.insertBefore(indent, ref);
}

function placeSlide(doc: Document, after: Element | null, slide: Element): void {
  const anchor = after ?? slideElements(doc).at(-1) ?? null;
  if (anchor) placeAfter(anchor, slide);
  else {
    doc.body.appendChild(slide);
    doc.body.appendChild(doc.createTextNode('\n'));
  }
}

/** Add `el` at the end of a slide's content: before its notes, unless `el` is the notes. */
function appendContent(slide: Element, el: Element, isNotesEl: boolean): void {
  const notes = isNotesEl ? null : notesOf(slide);
  if (notes) {
    placeBefore(notes, el);
    return;
  }
  const last = slide.lastElementChild;
  if (last) placeAfter(last, el);
  else slide.appendChild(el);
}
