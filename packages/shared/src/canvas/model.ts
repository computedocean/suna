/**
 * A canvas artifact: an infinite canvas of HTML artboards, stickies, text,
 * shapes, arrows, pen lines, images, sections and tasks. Its whole state is
 * one file, `canvas.json`, at the top of the artifact's folder; each artboard
 * is an ordinary `.html` page beside it (any framework, any CDN), drawn live
 * in a sandboxed frame. Nothing about the canvas lives anywhere else, so an
 * agent reads and writes it with the same tools as any file, and the ops in
 * `ops.ts` are the safe way to change it while people work on it.
 *
 * The shape follows Claude's Design canvas (`boards` keyed by file, `order`
 * back to front, `notes` keyed by id), with Kortix additions: text, sections,
 * arrows that join items, and tasks people and agents claim.
 */

export const CANVAS_ENTRY = 'canvas.json';
export const CANVAS_FORMAT_VERSION = 1;

/** Fills a sticky, a section or a shape takes. */
export const CANVAS_FILLS = ['yellow', 'orange', 'red', 'pink', 'purple', 'blue', 'teal', 'green', 'gray', 'white'] as const;
export type CanvasFill = (typeof CANVAS_FILLS)[number];

/** Colours for ink: text, lines, arrows, pen. */
export const CANVAS_INKS = ['ink', 'gray', 'red', 'orange', 'green', 'blue', 'purple'] as const;
export type CanvasInk = (typeof CANVAS_INKS)[number];

/** Named text sizes, in canvas px. A number is taken as px. */
export const CANVAS_SIZES = { s: 14, m: 16, l: 24, xl: 32, xxl: 48 } as const;
export type CanvasSizeName = keyof typeof CANVAS_SIZES;

export const NOTE_KINDS = ['sticky', 'title1', 'text', 'rect', 'oval', 'diamond', 'section', 'arrow', 'line', 'pen', 'image', 'task'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export const TASK_STATUSES = ['todo', 'doing', 'blocked', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const SIDES = ['top', 'right', 'bottom', 'left'] as const;
export type Side = (typeof SIDES)[number];

/** One artboard: an `.html` file of the artifact, framed on the canvas at x, y in CSS px. */
export interface CanvasBoard {
  x: number;
  y: number;
  w: number;
  h: number;
  /** The name strip above the frame. Default: the file's name. */
  title?: string;
  /** The page it is on. Default: the first. */
  page?: string;
  /** Its controls work: people get Play on it. */
  is_interactive?: boolean;
  locked?: boolean;
  /** Corner radius in px. */
  radius?: number;
}

/** Everything that is not an artboard. `kind` left out is a sticky, as in Claude's Design. */
export interface CanvasNote {
  kind?: NoteKind;
  x: number;
  y: number;
  w?: number;
  h?: number;
  /** A sticky's, shape's, text's or task's words; a section's title; an arrow's label. Light Markdown: **bold**, *italic*, `code`, [link](url), - lists. */
  text?: string;
  page?: string;
  locked?: boolean;
  /** Sticky, section and shape fill: a name from CANVAS_FILLS or #rrggbb. */
  fill?: string;
  /** Ink of text, lines, arrows and pen: a name from CANVAS_INKS or #rrggbb. */
  color?: string;
  /** A name from CANVAS_SIZES or px. */
  size?: CanvasSizeName | number;
  bold?: boolean;
  italic?: boolean;
  align?: 'left' | 'center' | 'right';
  /** title1: the widest it runs before it shrinks. */
  maxW?: number;
  /** arrow, line: the item each end is joined to (a note id or a board's file). */
  from?: string;
  to?: string;
  fromSide?: Side;
  toSide?: Side;
  /** pen, and arrow/line ends that are free: [x0, y0, x1, y1, …] relative to x, y. */
  points?: number[];
  /** arrow: which ends carry a head. Default end. */
  head?: 'end' | 'both' | 'none';
  dash?: boolean;
  /** Stroke width for pen, lines, arrows and shape outlines. */
  width?: number;
  /** image: a URL, or a path of a file in the artifact. */
  src?: string;
  alt?: string;
  /** task */
  status?: TaskStatus;
  /** Who has the task: a person's name or email, or an agent (`agent:<name>`). */
  owner?: string | null;
  /** ISO time a claim lasts until; past it, anyone may claim the task. */
  lease_until?: string | null;
  /** A link the task points at: a session, an artifact, a PR. */
  link?: string;
  /** More about the task than its title. */
  details?: string;
  due?: string;
  /** Who made the item, for people reading the canvas: `agent:<name>` or a person. */
  by?: string;
  /** Ids of groups it belongs to: a group moves together. */
  groups?: string[];
}

export interface CanvasPage {
  id: string;
  name: string;
}

export interface CanvasDoc {
  v: number;
  title: string;
  launch?: { view: 'canvas'; page?: string } | { view: 'focused'; file: string };
  pages: CanvasPage[];
  boards: Record<string, CanvasBoard>;
  /** Board files, back to front. */
  order: string[];
  notes: Record<string, CanvasNote>;
  /** Notes back to front; ids missing here draw after the listed ones, in key order. */
  noteOrder?: string[];
  /** Keys this version does not know: kept as they are. */
  [extra: string]: unknown;
}

export const LIMITS = {
  boards: 512,
  notes: 5000,
  bytes: 4 * 1024 * 1024,
  minBoard: 40,
  maxBoard: 8000,
  text: 20_000,
  points: 8000,
  pages: 40,
} as const;

export const ID_RE = /^[A-Za-z0-9_.~:@+-]{1,64}$/;
/** An artboard file: `Main.html`, `flows/Checkout.html`. Segments start with a letter, digit or `_`. */
export const BOARD_FILE_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.html$/;

export class CanvasError extends Error {
  constructor(message: string, readonly code: string = 'invalid_canvas') {
    super(message);
    this.name = 'CanvasError';
  }
}

export function emptyCanvas(title = 'Untitled canvas'): CanvasDoc {
  return { v: CANVAS_FORMAT_VERSION, title, launch: { view: 'canvas' }, pages: [], boards: {}, order: [], notes: {} };
}

/** The kind a note is drawn as. */
export function noteKind(note: CanvasNote): NoteKind {
  return note.kind && (NOTE_KINDS as readonly string[]).includes(note.kind) ? note.kind : 'sticky';
}

export function textSize(size: CanvasNote["size"], fallback: number = CANVAS_SIZES.m): number {
  if (typeof size === 'number' && Number.isFinite(size)) return Math.max(6, Math.min(400, size));
  if (typeof size === 'string' && size in CANVAS_SIZES) return CANVAS_SIZES[size as CanvasSizeName];
  return fallback;
}

/** Default box of a note kind, for a note that gives no w or h. */
export function defaultSize(kind: NoteKind): { w: number; h: number } {
  switch (kind) {
    case 'sticky': return { w: 240, h: 240 };
    case 'task': return { w: 280, h: 120 };
    case 'title1': return { w: 800, h: 96 };
    case 'text': return { w: 320, h: 40 };
    case 'section': return { w: 960, h: 640 };
    case 'image': return { w: 320, h: 240 };
    case 'rect':
    case 'oval':
    case 'diamond': return { w: 200, h: 120 };
    default: return { w: 0, h: 0 };
  }
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/**
 * Parse and check a canvas.json. Unknown keys are kept; what cannot be drawn
 * is refused with a message an agent can act on.
 */
export function parseCanvas(text: string): CanvasDoc {
  if (text.length > LIMITS.bytes) throw new CanvasError(`canvas.json is over ${LIMITS.bytes / 1024 / 1024} MB`, 'too_large');
  let raw: unknown;
  try {
    raw = text.trim() === '' ? emptyCanvas() : JSON.parse(text);
  } catch (err) {
    throw new CanvasError(`canvas.json is not JSON: ${(err as Error).message}`, 'not_json');
  }
  return normalizeCanvas(raw);
}

export function normalizeCanvas(raw: unknown): CanvasDoc {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CanvasError('canvas.json must be an object');
  const input = raw as Record<string, unknown>;
  const doc: CanvasDoc = { ...(input as object), v: CANVAS_FORMAT_VERSION } as CanvasDoc;
  doc.title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 200) : 'Untitled canvas';
  doc.pages = Array.isArray(input.pages)
    ? (input.pages as unknown[]).filter((p): p is CanvasPage => !!p && typeof (p as CanvasPage).id === 'string' && ID_RE.test((p as CanvasPage).id))
      .map((p) => ({ id: p.id, name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.id }))
      .slice(0, LIMITS.pages)
    : [];
  const boards = (input.boards && typeof input.boards === 'object' ? input.boards : {}) as Record<string, unknown>;
  doc.boards = {};
  for (const [file, value] of Object.entries(boards)) {
    if (!BOARD_FILE_RE.test(file) || file.includes('..')) throw new CanvasError(`Board "${file}" is not an .html path in the artifact (letters, digits, _ . - and /, ending .html)`, 'bad_board');
    const b = value as CanvasBoard;
    if (!b || !finite(b.x) || !finite(b.y) || !finite(b.w) || !finite(b.h)) throw new CanvasError(`Board "${file}" needs numbers x, y, w and h`, 'bad_board');
    doc.boards[file] = { ...b, w: clamp(b.w, LIMITS.minBoard, LIMITS.maxBoard), h: clamp(b.h, LIMITS.minBoard, LIMITS.maxBoard) };
  }
  if (Object.keys(doc.boards).length > LIMITS.boards) throw new CanvasError(`A canvas holds at most ${LIMITS.boards} boards`, 'too_many');
  const order = Array.isArray(input.order) ? (input.order as unknown[]).filter((f): f is string => typeof f === 'string' && f in doc.boards) : [];
  doc.order = [...new Set(order), ...Object.keys(doc.boards).filter((f) => !order.includes(f))];
  const notes = (input.notes && typeof input.notes === 'object' ? input.notes : {}) as Record<string, unknown>;
  doc.notes = {};
  for (const [id, value] of Object.entries(notes)) {
    if (!ID_RE.test(id)) throw new CanvasError(`Note id "${id}" must be 1–64 of A–Z a–z 0–9 _ . ~ : @ + -`, 'bad_note');
    const n = value as CanvasNote;
    if (!n || typeof n !== 'object') throw new CanvasError(`Note "${id}" must be an object`, 'bad_note');
    const kind = noteKind(n);
    const joined = (kind === 'arrow' || kind === 'line') && (n.from || n.to);
    if (!joined && (!finite(n.x) || !finite(n.y))) throw new CanvasError(`Note "${id}" needs numbers x and y`, 'bad_note');
    if (n.text && n.text.length > LIMITS.text) throw new CanvasError(`Note "${id}" text is over ${LIMITS.text} characters`, 'bad_note');
    if (n.points && (!Array.isArray(n.points) || n.points.length > LIMITS.points * 2 || n.points.some((p) => !finite(p)))) throw new CanvasError(`Note "${id}" points must be up to ${LIMITS.points} x, y pairs of numbers`, 'bad_note');
    if (n.status && !(TASK_STATUSES as readonly string[]).includes(n.status)) throw new CanvasError(`Task "${id}" status must be one of ${TASK_STATUSES.join(', ')}`, 'bad_note');
    doc.notes[id] = { ...n, x: finite(n.x) ? n.x : 0, y: finite(n.y) ? n.y : 0 };
  }
  if (Object.keys(doc.notes).length > LIMITS.notes) throw new CanvasError(`A canvas holds at most ${LIMITS.notes} notes`, 'too_many');
  if (Array.isArray(input.noteOrder)) {
    const listed = (input.noteOrder as unknown[]).filter((id): id is string => typeof id === 'string' && id in doc.notes);
    doc.noteOrder = [...new Set(listed)];
  } else delete doc.noteOrder;
  return doc;
}

/** canvas.json as written: stable key order, two-space indent, so diffs read well. */
export function serializeCanvas(doc: CanvasDoc): string {
  const { v, title, launch, pages, boards, order, notes, noteOrder, ...rest } = doc;
  return `${JSON.stringify({ v, title, launch, pages, boards, order, notes, ...(noteOrder ? { noteOrder } : {}), ...rest }, null, 2)}\n`;
}

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Notes back to front: those listed in noteOrder, then the rest. Sections always draw first. */
export function notesInOrder(doc: CanvasDoc): string[] {
  const listed = (doc.noteOrder ?? []).filter((id) => id in doc.notes);
  const rest = Object.keys(doc.notes).filter((id) => !listed.includes(id));
  const all = [...listed, ...rest];
  return [...all.filter((id) => noteKind(doc.notes[id]!) === 'section'), ...all.filter((id) => noteKind(doc.notes[id]!) !== 'section')];
}

export interface Box { x: number; y: number; w: number; h: number }

/** The box an item is drawn in: a board's frame, a note's box (arrows and lines: their ends' hull). */
export function itemBox(doc: CanvasDoc, id: string): Box | null {
  const board = doc.boards[id];
  if (board) return { x: board.x, y: board.y, w: board.w, h: board.h };
  const note = doc.notes[id];
  if (!note) return null;
  const kind = noteKind(note);
  if (kind === 'pen' || ((kind === 'arrow' || kind === 'line') && !note.from && !note.to)) {
    const pts = note.points ?? [];
    if (pts.length < 2) return { x: note.x, y: note.y, w: 0, h: 0 };
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i + 1 < pts.length; i += 2) {
      x0 = Math.min(x0, pts[i]!); x1 = Math.max(x1, pts[i]!);
      y0 = Math.min(y0, pts[i + 1]!); y1 = Math.max(y1, pts[i + 1]!);
    }
    return { x: note.x + x0, y: note.y + y0, w: x1 - x0, h: y1 - y0 };
  }
  if (kind === 'arrow' || kind === 'line') {
    const ends = arrowEnds(doc, note);
    if (!ends) return null;
    const [a, b] = ends;
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
  }
  const size = defaultSize(kind);
  const w = note.w ?? (kind === 'title1' && note.maxW ? note.maxW : size.w);
  return { x: note.x, y: note.y, w, h: note.h ?? (kind === 'text' ? estimateTextHeight(note) : size.h) };
}

export function estimateTextHeight(note: CanvasNote): number {
  const px = textSize(note.size);
  const w = note.w ?? 320;
  const perLine = Math.max(1, Math.floor(w / (px * 0.52)));
  const lines = (note.text ?? '').split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0);
  return Math.ceil(lines * px * 1.4);
}

export interface Point { x: number; y: number }

/** Where an arrow or line starts and ends on the canvas: joined ends sit on the side of their item that faces the other end. */
export function arrowEnds(doc: CanvasDoc, note: CanvasNote): [Point, Point] | null {
  const pts = note.points ?? [];
  const free = (i: number): Point | null => (pts.length >= i * 2 + 2 ? { x: note.x + pts[i * 2]!, y: note.y + pts[i * 2 + 1]! } : null);
  const fromBox = note.from ? itemBox(doc, note.from) : null;
  const toBox = note.to ? itemBox(doc, note.to) : null;
  const lastFree = free(Math.max(0, pts.length / 2 - 1));
  const center = (b: Box): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
  const aGuess = fromBox ? center(fromBox) : free(0);
  const bGuess = toBox ? center(toBox) : lastFree;
  if (!aGuess || !bGuess) return null;
  const a = fromBox ? anchor(fromBox, note.fromSide ?? facing(fromBox, bGuess)) : aGuess;
  const b = toBox ? anchor(toBox, note.toSide ?? facing(toBox, a)) : bGuess;
  return [a, b];
}

export function facing(box: Box, toward: Point): Side {
  const c = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const dx = (toward.x - c.x) / Math.max(1, box.w);
  const dy = (toward.y - c.y) / Math.max(1, box.h);
  return Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'bottom' : 'top');
}

export function anchor(box: Box, side: Side): Point {
  switch (side) {
    case 'top': return { x: box.x + box.w / 2, y: box.y };
    case 'bottom': return { x: box.x + box.w / 2, y: box.y + box.h };
    case 'left': return { x: box.x, y: box.y + box.h / 2 };
    case 'right': return { x: box.x + box.w, y: box.y + box.h / 2 };
  }
}

export function onPage(doc: CanvasDoc, item: { page?: string }, page: string | null): boolean {
  const first = doc.pages[0]?.id ?? null;
  const its = item.page ?? first;
  return page === null || its === page || (!its && !page);
}

/** Every item id on a page (boards by file, then notes), back to front. */
export function itemsOnPage(doc: CanvasDoc, page: string | null): string[] {
  return [
    ...notesInOrder(doc).filter((id) => noteKind(doc.notes[id]!) === 'section' && onPage(doc, doc.notes[id]!, page)),
    ...doc.order.filter((f) => onPage(doc, doc.boards[f]!, page)),
    ...notesInOrder(doc).filter((id) => noteKind(doc.notes[id]!) !== 'section' && onPage(doc, doc.notes[id]!, page)),
  ];
}

/** The box around everything on a page, or null when it is empty. */
export function contentBounds(doc: CanvasDoc, page: string | null, ids?: string[]): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of ids ?? itemsOnPage(doc, page)) {
    const b = itemBox(doc, id);
    if (!b) continue;
    const pad = doc.boards[id] ? 28 : 0; // a board's name strip
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y - pad);
    x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function overlaps(a: Box, b: Box, gap = 0): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

/** The next free id with a prefix: n1, n2, … above the highest taken. */
export function nextId(doc: CanvasDoc, prefix = 'n', taken: Set<string> = new Set()): string {
  let max = 0;
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)$`);
  for (const id of [...Object.keys(doc.notes), ...taken]) {
    const m = re.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}${max + 1}`;
}

/** A canvas title from canvas.json text, or null when it has none. */
export function canvasTitle(text: string): string | null {
  try {
    const raw = JSON.parse(text) as { title?: unknown };
    return typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : null;
  } catch {
    return null;
  }
}

/** A task's claim is live: someone holds it and its lease has not run out. */
export function claimLive(note: CanvasNote, now = Date.now()): boolean {
  if (!note.owner) return false;
  if (!note.lease_until) return note.status === 'doing';
  return Date.parse(note.lease_until) > now;
}
