/**
 * The three-way merge after an agent wrote the deck during an Ask turn. Framework-free.
 *
 * `base` is the deck when the Ask was sent (or when the last agent write of that turn loaded),
 * `mine` is the deck on screen now, `theirs` is the file the agent wrote. Per `data-el`:
 *
 * - the person did not change it: the agent's version;
 * - the person changed it and the agent did not: the person's version;
 * - both changed it differently: the agent's version, and its id is in `conflicts`
 *   (`slide:<id>` / `notes:<id>` for a slide's attributes / notes, `deck-theme` for the theme).
 *
 * An element is compared whole when it holds no other element, and by its own attributes when
 * it does (a group: its box), so a moved group and an agent edit inside it both stay. Elements
 * and slides the person added stay; ones the person deleted go unless the agent changed them.
 * Placement is a second property with the same rule: the parent (slide or group) and the
 * previous sibling among the ids all three decks share. So a slide reorder, an element moved
 * to another slide or within one, and an ungroup (children lifted out, group deleted) stay.
 * A slide's attributes, its speaker notes (two units), `#deck-theme`, the `<html>` attributes and
 * `<title>` follow the same rule; the comments template is merged per comment id.
 */
import { commentsText, parseComments, setCommentsIn, type DeckComment } from './deck-comments-model';
import { parseDeck, serializeDeck, type DeckOpResult } from './deck-model';

export interface MergeResult {
  /** The deck to show: `theirs` unchanged when the person had nothing to keep. */
  html: string;
  /** Elements both sides changed: the agent's version won. */
  conflicts: string[];
}

const EL = '[data-el]';

const isLeaf = (el: Element) => !el.querySelector(EL);

/** The element's own attributes, in a stable order. */
function ownSig(el: Element): string {
  return [...el.attributes]
    .map((a) => `${a.name}=${a.value}`)
    .sort()
    .join('\u0000');
}

const elSig = (el: Element) => (isLeaf(el) ? el.outerHTML : ownSig(el));

const notesOf = (slide: Element) => slide.querySelector(':scope > aside.notes');
/** A slide's speaker notes as one unit: absent and empty differ. */
const notesSig = (slide: Element) => {
  const notes = notesOf(slide);
  return notes ? `1${notes.textContent ?? ''}` : '0';
};

/** The conflict id for a slide's own attributes (its class, layout, background). */
export const slideConflict = (slideId: string) => `slide:${slideId}`;
/** The conflict id for a slide's speaker notes. */
export const notesConflict = (slideId: string) => `notes:${slideId}`;

/** Put `from`'s speaker notes on `to` (or take `to`'s away when `from` has none). */
function copyNotes(from: Element, to: Element, doc: Document) {
  const mNotes = notesOf(from);
  const tNotes = notesOf(to);
  if (mNotes && tNotes) tNotes.textContent = mNotes.textContent;
  else if (mNotes) to.appendChild(doc.importNode(mNotes, true));
  else tNotes?.remove();
}

const slidesOf = (doc: Document) =>
  [...doc.body.children].filter((c) => c.localName === 'section' && c.classList.contains('slide'));

function byId(doc: Document, attr: 'data-el' | 'data-slide'): Map<string, Element> {
  const map = new Map<string, Element>();
  for (const el of doc.querySelectorAll(`[${attr}]`)) {
    const id = el.getAttribute(attr)!;
    if (!map.has(id)) map.set(id, el);
  }
  return map;
}

function copyAttributes(from: Element, to: Element) {
  for (const name of to.getAttributeNames()) if (!from.hasAttribute(name)) to.removeAttribute(name);
  for (const a of [...from.attributes]) to.setAttribute(a.name, a.value);
}

/** Where a node goes in `parent` of the target: after its previous kept sibling, else before the next. */
function insertLike(source: Element, clone: Element, parent: Element, find: (id: string) => Element | null, attr: string) {
  let prev = source.previousElementSibling;
  while (prev) {
    const id = prev.getAttribute(attr);
    const at = id ? find(id) : null;
    if (at && at.parentElement === parent) {
      at.after(clone);
      return;
    }
    prev = prev.previousElementSibling;
  }
  let next = source.nextElementSibling;
  while (next) {
    const id = next.getAttribute(attr);
    const at = id ? find(id) : null;
    if (at && at.parentElement === parent) {
      at.before(clone);
      return;
    }
    next = next.nextElementSibling;
  }
  // Last: before a slide's notes, or before the comments at the end of the body.
  const last = parent.matches('section.slide')
    ? notesOf(parent)
    : parent.querySelector(':scope > template[data-comments]');
  if (last) last.before(clone);
  else parent.appendChild(clone);
}

type Attr = 'data-el' | 'data-slide';

/** The parent key of a node: `s:<slide>` / `e:<element>` for elements, `body` for slides. */
function parentKey(el: Element, attr: Attr): string {
  if (attr === 'data-slide') return 'body';
  const p = el.parentElement?.closest('[data-el], section.slide');
  if (!p) return '';
  return p.hasAttribute('data-el') ? `e:${p.getAttribute('data-el')}` : `s:${p.getAttribute('data-slide')}`;
}

/** The nearest previous sibling (same parent) whose id is in `shared`, or ''. */
function prevShared(el: Element, attr: Attr, shared: Set<string>): string {
  let prev = el.previousElementSibling;
  while (prev) {
    const id = prev.getAttribute(attr);
    if (id && shared.has(id)) return id;
    prev = prev.previousElementSibling;
  }
  return '';
}

const placeSig = (el: Element, attr: Attr, shared: Set<string>) => `${parentKey(el, attr)}|${prevShared(el, attr, shared)}`;

/** The parent in `doc` for a parent key, or null. */
function parentIn(doc: Document, key: string): Element | null {
  if (key === 'body') return doc.body;
  if (key.startsWith('e:')) return byId(doc, 'data-el').get(key.slice(2)) ?? null;
  if (key.startsWith('s:')) return byId(doc, 'data-slide').get(key.slice(2)) ?? null;
  return null;
}

/** The end of a parent's content: before a slide's notes, or the comments at the end of the body. */
function appendInto(parent: Element, node: Element) {
  const last = parent.matches('section.slide')
    ? notesOf(parent)
    : parent.querySelector(':scope > template[data-comments]');
  if (last) last.before(node);
  else parent.appendChild(node);
}

/** Put `node` into `parent` right after the sibling `prevId`, or first among the ids of `attr`. */
function placeAt(node: Element, parent: Element, prevId: string, attr: Attr) {
  const prev = prevId
    ? [...parent.children].find((c) => c !== node && c.getAttribute(attr) === prevId)
    : null;
  if (prev) {
    prev.after(node);
    return;
  }
  const first = [...parent.children].find((c) => c !== node && c.hasAttribute(attr));
  if (first) first.before(node);
  else appendInto(parent, node);
}

const shared = (a: Map<string, Element>, b: Map<string, Element>, c: Map<string, Element>) =>
  new Set([...a.keys()].filter((id) => b.has(id) && c.has(id)));

/** Three-way merge of one unit: `null` when the agent's version stands. */
const pick = (b: string, m: string, t: string) => (m !== b && t === b ? m : null);

/** The conflict id for `#deck-theme`: both sides changed it and the agent's version won. */
export const THEME_CONFLICT = 'deck-theme';

function mergeHead(B: Document, M: Document, T: Document, conflicts: string[]): boolean {
  let changed = false;
  // `#deck-theme`, whole.
  const theme = (d: Document) => d.querySelector('style#deck-theme');
  const [bt, mt, tt] = [B, M, T].map((d) => theme(d)?.outerHTML ?? '');
  if (mt !== bt && tt !== bt && mt !== tt) conflicts.push(THEME_CONFLICT);
  const mTheme = pick(bt, mt, tt);
  if (mTheme !== null) {
    const mine = theme(M);
    const t = theme(T);
    if (mine && t) t.textContent = mine.textContent;
    else if (mine) T.head.appendChild(T.importNode(mine, true));
    else t?.remove();
    changed = true;
  }
  // The `<html>` attributes.
  if (pick(ownSig(B.documentElement), ownSig(M.documentElement), ownSig(T.documentElement)) !== null) {
    copyAttributes(M.documentElement, T.documentElement);
    changed = true;
  }
  // `<title>`.
  const title = pick(B.title, M.title, T.title);
  if (title !== null) {
    T.title = title;
    changed = true;
  }
  return changed;
}

const commentKey = (c: DeckComment) => JSON.stringify(c);

/** Per comment id: a side's change stands over an unchanged copy; both changed, the person's. */
function mergeComments(bText: string | null, mText: string | null, tText: string | null): DeckComment[] {
  const b = new Map(parseComments(bText).map((c) => [c.id, c]));
  const m = new Map(parseComments(mText).map((c) => [c.id, c]));
  const t = new Map(parseComments(tText).map((c) => [c.id, c]));
  const out: DeckComment[] = [];
  const keep = (id: string) => {
    const bc = b.get(id);
    const mc = m.get(id);
    const tc = t.get(id);
    const same = (x?: DeckComment, y?: DeckComment) => !!x && !!y && commentKey(x) === commentKey(y);
    if (!bc) return mc ?? tc ?? null;
    if (!mc) return tc && !same(tc, bc) ? tc : null; // the person deleted it
    if (!tc) return same(mc, bc) ? null : mc; // the agent deleted it
    return same(mc, bc) ? tc : mc;
  };
  const seen = new Set<string>();
  for (const id of [...t.keys(), ...m.keys()]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const c = keep(id);
    if (c) out.push(c);
  }
  return out;
}

export function mergeAgentEdit(base: string, mine: string, theirs: string): MergeResult {
  if (mine === base || mine === theirs) return { html: theirs, conflicts: [] };
  const B = parseDeck(base).doc;
  const M = parseDeck(mine).doc;
  const T = parseDeck(theirs).doc;
  const conflicts: string[] = [];
  let changed = mergeHead(B, M, T, conflicts);

  // ── Slides ──
  const bSlides = byId(B, 'data-slide');
  const mSlides = byId(M, 'data-slide');
  const tSlides = () => byId(T, 'data-slide');
  const sharedSlides = shared(bSlides, mSlides, tSlides());
  // The agent's slides as written, before this merge moves or deletes anything inside them.
  const tSlideHtml = new Map([...tSlides()].map(([id, el]) => [id, el.outerHTML]));
  const tSlidePlaces = new Map([...tSlides()].map(([id, el]) => [id, placeSig(el, 'data-slide', sharedSlides)]));
  for (const m of slidesOf(M)) {
    const id = m.getAttribute('data-slide');
    if (!id) continue;
    const b = bSlides.get(id);
    const t = tSlides().get(id);
    if (!b) {
      if (t) continue;
      const clone = T.importNode(m, true) as Element;
      // Its elements may have moved here from other slides: one copy of each id.
      for (const inner of clone.querySelectorAll(EL)) {
        const other = byId(T, 'data-el').get(inner.getAttribute('data-el')!);
        other?.remove();
      }
      insertLike(m, clone, T.body, (sid) => tSlides().get(sid) ?? null, 'data-slide');
      changed = true;
      continue;
    }
    if (!t) continue;
    // Order: the person moved it and the agent did not.
    const mPlace = placeSig(m, 'data-slide', sharedSlides);
    if (pick(placeSig(b, 'data-slide', sharedSlides), mPlace, tSlidePlaces.get(id) ?? '') !== null) {
      placeAt(t, T.body, prevShared(m, 'data-slide', sharedSlides), 'data-slide');
      changed = true;
    }
    // The slide's own attributes and its notes: two units, each with the element rule.
    const [ba, ma, ta] = [b, m, t].map(ownSig);
    if (ma !== ba) {
      if (ta === ba) {
        copyAttributes(m, t);
        changed = true;
      } else if (ta !== ma) conflicts.push(slideConflict(id));
    }
    const [bn, mn, tn] = [b, m, t].map(notesSig);
    if (mn !== bn) {
      if (tn === bn) {
        copyNotes(m, t, T);
        changed = true;
      } else if (tn !== mn) conflicts.push(notesConflict(id));
    }
  }

  // ── Elements ──
  const bEls = byId(B, 'data-el');
  const mEls = byId(M, 'data-el');
  const tEls = () => byId(T, 'data-el');
  const sharedEls = shared(bEls, mEls, tEls());
  // The agent's placements before this merge moves anything.
  const tPlaces = new Map([...tEls()].map(([id, el]) => [id, placeSig(el, 'data-el', sharedEls)]));
  const handled = new Set<string>();
  for (const m of M.querySelectorAll(EL)) {
    const id = m.getAttribute('data-el')!;
    if (handled.has(id)) continue;
    const b = bEls.get(id);
    const t = tEls().get(id);
    if (!b) {
      if (t) continue;
      // Added by the person: placed in the same parent, next to the same sibling.
      const parent = parentIn(T, parentKey(m, 'data-el'));
      if (!parent) continue;
      const clone = T.importNode(m, true) as Element;
      for (const inner of clone.querySelectorAll(EL)) {
        const innerId = inner.getAttribute('data-el')!;
        handled.add(innerId);
        tEls().get(innerId)?.remove();
      }
      insertLike(m, clone, parent, (eid) => tEls().get(eid) ?? null, 'data-el');
      changed = true;
      continue;
    }
    const contentChanged = !(elSig(m) === elSig(b) && isLeaf(m) === isLeaf(b));
    if (!t) {
      if (contentChanged) conflicts.push(id);
      continue;
    }
    // Placement: the parent and the previous shared sibling.
    const bPlace = placeSig(b, 'data-el', sharedEls);
    const mPlace = placeSig(m, 'data-el', sharedEls);
    const tPlace = tPlaces.get(id) ?? '';
    if (pick(bPlace, mPlace, tPlace) !== null) {
      const parent = parentIn(T, parentKey(m, 'data-el'));
      if (parent && !t.contains(parent)) {
        placeAt(t, parent, prevShared(m, 'data-el', sharedEls), 'data-el');
        changed = true;
      }
    } else if (mPlace !== bPlace && tPlace !== bPlace && mPlace !== tPlace) conflicts.push(id);
    if (!contentChanged) continue;
    if (elSig(t) === elSig(m)) continue;
    if (elSig(t) !== elSig(b) || isLeaf(t) !== isLeaf(b)) {
      if (!conflicts.includes(id)) conflicts.push(id);
      continue;
    }
    if (isLeaf(m)) t.replaceWith(T.importNode(m, true));
    else copyAttributes(m, t);
    changed = true;
  }
  // Deleted by the person: gone unless the agent changed it. A container's descendants that
  // still exist (kept by the person, or new from the agent) are lifted out first.
  for (const [id, b] of bEls) {
    if (mEls.has(id)) continue;
    // In a slide the person deleted: the slide pass below decides for the whole slide.
    const bSlide = b.closest('section.slide')?.getAttribute('data-slide');
    if (bSlide && !mSlides.has(bSlide)) continue;
    const t = tEls().get(id);
    if (!t) continue;
    // A container compares by its own attributes: its children may have moved out already.
    if (isLeaf(b) ? t.outerHTML !== b.outerHTML : ownSig(t) !== ownSig(b)) {
      conflicts.push(id);
      continue;
    }
    for (const child of [...t.children]) {
      const cid = child.getAttribute('data-el');
      if (cid && (mEls.has(cid) || !bEls.has(cid))) t.before(child);
    }
    t.remove();
    changed = true;
  }
  // Slides deleted by the person: gone unless the agent changed them.
  for (const [id, b] of bSlides) {
    if (mSlides.has(id)) continue;
    const t = tSlides().get(id);
    if (t && tSlideHtml.get(id) === b.outerHTML) {
      t.remove();
      changed = true;
    }
  }

  // ── Comments ──
  const bText = commentsText(B);
  const mText = commentsText(M);
  const tText = commentsText(T);
  if (mText !== bText && mText !== tText) {
    setCommentsIn(T, tText === bText ? parseComments(mText) : mergeComments(bText, mText, tText));
    changed = true;
  }

  return { html: changed ? serializeDeck(T) : theirs, conflicts };
}

/**
 * Put `mine`'s version of `ids` back into `current` (the conflict toast's Undo): each element as
 * the person had it, at the person's parent and sibling; removed where the person deleted it.
 * `THEME_CONFLICT` puts the person's `#deck-theme` back; `slide:<id>` a slide's own attributes and
 * `notes:<id>` its speaker notes.
 */
export function restoreElements(current: string, mine: string, ids: readonly string[]): DeckOpResult {
  const C = parseDeck(current).doc;
  const M = parseDeck(mine).doc;
  const mEls = byId(M, 'data-el');
  const slides = new Set<string>();
  const slideOf = (el: Element) => el.closest('section.slide')?.getAttribute('data-slide');
  let theme = false;
  for (const id of ids) {
    const slideUnit = /^(slide|notes):(.+)$/.exec(id);
    if (slideUnit) {
      const [, unit, slideId] = slideUnit;
      const c = byId(C, 'data-slide').get(slideId!);
      const m = byId(M, 'data-slide').get(slideId!);
      if (!c || !m) continue;
      if (unit === 'slide') copyAttributes(m, c);
      else copyNotes(m, c, C);
      slides.add(slideId!);
      continue;
    }
    if (id === THEME_CONFLICT) {
      const mt = M.querySelector('style#deck-theme');
      const ct = C.querySelector('style#deck-theme');
      if (mt && ct) ct.textContent = mt.textContent;
      else if (mt) C.head.appendChild(C.importNode(mt, true));
      else ct?.remove();
      theme = true;
      continue;
    }
    const c = byId(C, 'data-el').get(id);
    const m = mEls.get(id);
    if (c) {
      const slide = slideOf(c);
      if (slide) slides.add(slide);
      c.remove();
    }
    if (!m) continue;
    // The person's version, at the person's parent and next to the person's sibling.
    const parent = parentIn(C, parentKey(m, 'data-el'));
    if (!parent) continue;
    const clone = C.importNode(m, true) as Element;
    // One copy of each id: the person's inner elements replace any the agent kept elsewhere.
    for (const inner of clone.querySelectorAll(EL)) byId(C, 'data-el').get(inner.getAttribute('data-el')!)?.remove();
    insertLike(m, clone, parent, (eid) => byId(C, 'data-el').get(eid) ?? null, 'data-el');
    const slide = slideOf(clone);
    if (slide) slides.add(slide);
  }
  // The theme reaches every slide: all of them change.
  if (theme) for (const sl of slidesOf(C)) slides.add(sl.getAttribute('data-slide') ?? '');
  if (!slides.size) return { html: current, slides: [] };
  return { html: serializeDeck(C), slides: [...slides] };
}
