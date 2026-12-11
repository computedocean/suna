/**
 * Comments stored in the deck file: one `<template data-comments>` at the end of `<body>` whose
 * content is a JSON list. Framework-free. Reads never throw: a missing template, bad JSON or a bad
 * entry reads as no comment. `deck-sanitize` keeps this template (its content reduced to text),
 * and the kortix-slides skill tells agents to keep it unchanged.
 *
 * A comment is anchored to an element (`elId`; `x`, `y` are fractions 0–1 of its box) or to a
 * slide point (`elId: null`; `x`, `y` in slide pixels).
 */
import { newId } from './deck-ids';
import { parseDeck, serializeDeck, type Deck, type DeckOpResult, type DeckSource } from './deck-model';

/** The longest comment or reply text kept, in characters. */
export const COMMENT_MAX = 4000;

export interface CommentReply {
  id: string;
  author: string;
  /** The signed-in user who wrote it; null for Kortix. */
  authorId: string | null;
  text: string;
  createdAt: string;
}

export interface DeckComment {
  id: string;
  slideId: string;
  elId: string | null;
  x: number;
  y: number;
  author: string;
  authorId: string | null;
  text: string;
  createdAt: string;
  resolved: boolean;
  replies: CommentReply[];
}

export interface AuthorInput {
  author: string;
  authorId: string | null;
  now?: () => Date;
}

const SELECTOR = 'template[data-comments]';

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const cap = (text: string) => text.slice(0, COMMENT_MAX);

function toReply(raw: unknown): CommentReply | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  const text = str(r.text);
  if (!id || text === null) return null;
  return { id, author: str(r.author) ?? '', authorId: str(r.authorId), text: cap(text), createdAt: str(r.createdAt) ?? '' };
}

function toComment(raw: unknown): DeckComment | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const id = str(c.id);
  const slideId = str(c.slideId);
  const text = str(c.text);
  if (!id || !slideId || text === null) return null;
  return {
    id,
    slideId,
    elId: str(c.elId),
    x: num(c.x),
    y: num(c.y),
    author: str(c.author) ?? '',
    authorId: str(c.authorId),
    text: cap(text),
    createdAt: str(c.createdAt) ?? '',
    resolved: c.resolved === true,
    replies: Array.isArray(c.replies) ? c.replies.map(toReply).filter((r): r is CommentReply => !!r) : [],
  };
}

const deckOf = (src: DeckSource): Deck => (typeof src === 'string' ? parseDeck(src) : parseDeck(serializeDeck(src)));

function templateText(doc: Document): string | null {
  const el = doc.querySelector(SELECTOR) as HTMLTemplateElement | null;
  if (!el) return null;
  return el.content?.textContent ?? el.textContent ?? '';
}

/** Parse the template's text. Anything that is not a list of comments reads as none. */
export function parseComments(text: string | null): DeckComment[] {
  if (!text) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  return data.map(toComment).filter((c): c is DeckComment => !!c);
}

/** The deck's comments, in file order. */
export function readComments(src: DeckSource): DeckComment[] {
  const doc = typeof src === 'string' ? new DOMParser().parseFromString(src, 'text/html') : src.doc;
  return parseComments(templateText(doc));
}

/** The raw template text (for comparing two versions of a deck), or null with no template. */
export function commentsText(doc: Document): string | null {
  return templateText(doc);
}

/** Set the template of `doc` to `list` in place (an empty list removes it). */
export function setCommentsIn(doc: Document, list: readonly DeckComment[]): void {
  let el = doc.querySelector(SELECTOR) as HTMLTemplateElement | null;
  if (!list.length) {
    el?.remove();
    return;
  }
  if (!el) {
    el = doc.createElement('template') as HTMLTemplateElement;
    el.setAttribute('data-comments', '');
    doc.body.appendChild(el);
  }
  // `<` written as `\u003c` keeps a `</template>` in a comment from ending the template on any parser.
  const json = JSON.stringify(list).replace(/</g, '\\u003c');
  const content = el.content;
  while (content.firstChild) content.removeChild(content.firstChild);
  content.appendChild(doc.createTextNode(json));
}

/** Write `list` as the deck's comments. `slides` names the first comment's slide (or the first slide). */
export function writeComments(src: DeckSource, list: readonly DeckComment[], slideId?: string): DeckOpResult {
  const deck = deckOf(src);
  const before = typeof src === 'string' ? src : serializeDeck(src);
  setCommentsIn(deck.doc, list);
  const html = serializeDeck(deck);
  if (html === before) return { html: before, slides: [] };
  const slide = slideId ?? list[0]?.slideId ?? deck.slides()[0]?.id ?? '';
  return { html, slides: [slide] };
}

const unchanged = (src: DeckSource): DeckOpResult => ({
  html: typeof src === 'string' ? src : serializeDeck(src),
  slides: [],
});

/** Change one comment by id. `fn` returns null to leave the deck as it is. */
function update(
  src: DeckSource,
  id: string,
  fn: (comment: DeckComment, list: DeckComment[]) => DeckComment[] | null,
): DeckOpResult {
  const list = readComments(src);
  const comment = list.find((c) => c.id === id);
  if (!comment) return unchanged(src);
  const next = fn(comment, list);
  return next ? writeComments(src, next, comment.slideId) : unchanged(src);
}

export function addComment(
  src: DeckSource,
  input: { slideId: string; elId: string | null; x: number; y: number; text: string } & AuthorInput,
): { result: DeckOpResult; comment: DeckComment } {
  const text = cap(input.text.trim());
  const comment: DeckComment = {
    id: newId(),
    slideId: input.slideId,
    elId: input.elId,
    x: input.x,
    y: input.y,
    author: input.author,
    authorId: input.authorId,
    text,
    createdAt: (input.now?.() ?? new Date()).toISOString(),
    resolved: false,
    replies: [],
  };
  if (!text) return { result: unchanged(src), comment };
  return { result: writeComments(src, [...readComments(src), comment], comment.slideId), comment };
}

export function replyTo(src: DeckSource, id: string, input: { text: string } & AuthorInput): DeckOpResult {
  const text = cap(input.text.trim());
  if (!text) return unchanged(src);
  return update(src, id, (comment, list) => {
    const reply: CommentReply = {
      id: newId(),
      author: input.author,
      authorId: input.authorId,
      text,
      createdAt: (input.now?.() ?? new Date()).toISOString(),
    };
    return list.map((c) => (c === comment ? { ...c, replies: [...c.replies, reply] } : c));
  });
}

export function setResolved(src: DeckSource, id: string, resolved: boolean): DeckOpResult {
  return update(src, id, (comment, list) =>
    comment.resolved === resolved ? null : list.map((c) => (c === comment ? { ...c, resolved } : c)),
  );
}

export function deleteComment(src: DeckSource, id: string): DeckOpResult {
  return update(src, id, (comment, list) => list.filter((c) => c !== comment));
}

export function deleteReply(src: DeckSource, id: string, replyId: string): DeckOpResult {
  return update(src, id, (comment, list) =>
    comment.replies.some((r) => r.id === replyId)
      ? list.map((c) => (c === comment ? { ...c, replies: c.replies.filter((r) => r.id !== replyId) } : c))
      : null,
  );
}

// ---------------------------------------------------------------------------
// Pin placement on the stage

/** A pin's size on screen, in CSS pixels (avatar, number and padding). */
export const PIN_H = 24;
export const PIN_W = 48;
/** Slide pixels between an element's edge and its pin. */
export const PIN_GAP = 4;

/**
 * Where a pin goes, in screen pixels from the slide's top-left. An element pin (`box` given,
 * `at` as fractions of it) sits above the element's top edge at the clicked x, so it never
 * covers the element's text; with no room above it flips below the element. A point pin
 * (`box` null, `at` in slide pixels) sits on its point. Either one stays inside the slide.
 */
export function pinPlace(
  at: { x: number; y: number },
  box: { x: number; y: number; w: number; h: number } | null,
  slide: { w: number; h: number },
  scale: number,
): { left: number; top: number; below: boolean } {
  const clamp = (v: number, max: number) => Math.round(Math.min(Math.max(0, v), Math.max(0, max)));
  let x: number;
  let top: number;
  let below = false;
  if (box) {
    x = (box.x + Math.min(1, Math.max(0, at.x)) * box.w) * scale;
    top = (box.y - PIN_GAP) * scale - PIN_H;
    if (top < 0) {
      top = (box.y + box.h + PIN_GAP) * scale;
      below = true;
    }
  } else {
    x = at.x * scale;
    top = at.y * scale - PIN_H;
  }
  return { left: clamp(x, slide.w * scale - PIN_W), top: clamp(top, slide.h * scale - PIN_H), below };
}

type Rect = { left: number; top: number; w: number; h: number };

/**
 * The top for a floating bar (the text toolbar) that covers no comment pin. Going `up`, it moves
 * above each pin it meets, `gap` clear, and `limit` is the lowest allowed top; going `down`, it
 * moves below each pin, and `limit` is the highest allowed bottom. Null when that would leave the
 * view: the caller puts it elsewhere.
 */
export function clearOfPins(
  bar: Rect,
  pins: readonly Rect[],
  limit: number,
  gap: number,
  dir: 'up' | 'down' = 'up',
): number | null {
  const hits = (top: number) =>
    pins.filter(
      (p) => p.left < bar.left + bar.w && p.left + p.w > bar.left && p.top < top + bar.h && p.top + p.h > top,
    );
  let top = bar.top;
  for (let i = 0; i <= pins.length; i++) {
    const over = hits(top);
    if (!over.length) return top;
    top = dir === 'up'
      ? Math.min(...over.map((p) => p.top)) - gap - bar.h
      : Math.max(...over.map((p) => p.top + p.h)) + gap;
    if (dir === 'up' ? top < limit : top + bar.h > limit) return null;
  }
  return null;
}

/** A project member as the roster lists them. */
export interface RosterPerson {
  name: string | null;
  email: string | null;
}

/** The author a comment shows. `verified` is false when the deck file alone names them. */
export interface ShownAuthor {
  name: string;
  email: string;
  verified: boolean;
}

/**
 * The author to show for a stored comment or reply. The deck file is writable by every editor,
 * so its `author` and `authorId` are claims. A stored user id that is the signed-in person or a
 * project member shows that person's own name; the stored name is never used for them. Any other
 * entry (no id, an unknown id, and replies that name Kortix) shows its stored name, unverified.
 */
export function resolveAuthor(
  stored: { author: string; authorId: string | null },
  me: { author: string; authorId: string | null; email: string },
  roster: ReadonlyMap<string, RosterPerson>,
): ShownAuthor {
  const id = stored.authorId;
  if (id && me.authorId === id) return { name: me.author, email: me.email, verified: true };
  const person = id ? roster.get(id) : undefined;
  if (person) {
    const email = person.email ?? '';
    return { name: person.name?.trim() || email, email, verified: true };
  }
  return { name: stored.author, email: '', verified: false };
}
