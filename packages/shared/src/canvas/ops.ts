/**
 * The canvas action space: a list of ops applied to canvas.json as one change.
 * The API applies them server-side (`POST …/artifacts/:id/canvas`) against the
 * newest version and retries on a conflict, so an agent never overwrites what
 * a person did meanwhile; the web editor applies the same ops locally.
 *
 * The verbs mirror what whiteboard agents use elsewhere (Miro's item tools,
 * tldraw's agent actions): add, update, move, remove, arrange, align, order,
 * connect, plus pages and task claims. Every op refers to items by id: a note's
 * id, or a board's file (`Main.html`).
 */
import {
  BOARD_FILE_RE,
  CanvasError,
  claimLive,
  contentBounds,
  defaultSize,
  ID_RE,
  itemBox,
  itemsOnPage,
  LIMITS,
  nextId,
  noteKind,
  NOTE_KINDS,
  overlaps,
  TASK_STATUSES,
  type Box,
  type CanvasBoard,
  type CanvasDoc,
  type CanvasNote,
  type NoteKind,
  type Side,
  type TaskStatus,
} from './model';

/** Place a new item next to another instead of at x, y. */
export interface Near {
  of: string;
  side?: 'right' | 'left' | 'below' | 'above';
  /** Default 80 (120 below/above a board). */
  gap?: number;
  align?: 'start' | 'center' | 'end';
}

export type AddBoard = Partial<CanvasBoard> & {
  type: 'board';
  /** The artboard's file, e.g. `Pricing.html`. Default: from the title. */
  file?: string;
  /** The page's whole HTML. Written as the file; leave out to frame a file the artifact already has. */
  html?: string;
  near?: Near;
};

export type AddNote = Partial<CanvasNote> & {
  type: NoteKind;
  /** Default: the next free `n<number>`. */
  id?: string;
  near?: Near;
};

export type CanvasOp =
  | { op: 'add'; item: AddBoard | AddNote }
  | { op: 'update'; id: string; set: Record<string, unknown>; unset?: string[]; html?: string }
  | { op: 'move'; ids: string[]; dx?: number; dy?: number; x?: number; y?: number }
  | { op: 'remove'; ids: string[] }
  | { op: 'arrange'; ids: string[]; layout: 'row' | 'column' | 'grid'; gap?: number; cols?: number; x?: number; y?: number }
  | { op: 'align'; ids: string[]; edge: 'left' | 'right' | 'top' | 'bottom' | 'center' | 'middle' }
  | { op: 'order'; ids: string[]; to: 'front' | 'back' }
  | { op: 'connect'; from: string; to: string; id?: string; label?: string; fromSide?: Side; toSide?: Side; head?: 'end' | 'both' | 'none'; dash?: boolean; color?: string }
  | { op: 'title'; title: string }
  | { op: 'page.add'; id?: string; name: string }
  | { op: 'page.rename'; id: string; name: string }
  | { op: 'page.remove'; id: string }
  | { op: 'task.claim'; id: string; by: string; lease_s?: number }
  | { op: 'task.renew'; id: string; by: string; lease_s?: number }
  | { op: 'task.release'; id: string; by: string }
  | { op: 'task.status'; id: string; status: TaskStatus; by?: string; note?: string };

export interface OpResult {
  op: string;
  /** The ids the op made or changed. */
  ids: string[];
}

export interface ApplyResult {
  doc: CanvasDoc;
  /** Artboard files to write (path → HTML). */
  files: Record<string, string>;
  results: OpResult[];
}

export const DEFAULT_LEASE_S = 15 * 60;
const MAX_LEASE_S = 24 * 60 * 60;
const BOARD_GAP = 80;
const ROW_GAP = 120;

/** Fields an `update` may set, by item: anything else is refused, so a typo is not saved silently. */
const BOARD_FIELDS = new Set(['x', 'y', 'w', 'h', 'title', 'page', 'is_interactive', 'locked', 'radius']);
const NOTE_FIELDS = new Set([
  'kind', 'x', 'y', 'w', 'h', 'text', 'page', 'locked', 'fill', 'color', 'size', 'bold', 'italic', 'align', 'maxW',
  'from', 'to', 'fromSide', 'toSide', 'points', 'head', 'dash', 'width', 'src', 'alt',
  'status', 'owner', 'lease_until', 'link', 'details', 'due', 'by', 'groups',
]);

function clone(doc: CanvasDoc): CanvasDoc {
  return structuredClone(doc);
}

function requireItem(doc: CanvasDoc, id: string): void {
  if (!(id in doc.boards) && !(id in doc.notes)) throw new CanvasError(`No item "${id}" on the canvas. Read it again (kortix canvas get) for the current ids.`, 'not_found');
}

function requireUnlocked(doc: CanvasDoc, id: string): void {
  const item = doc.boards[id] ?? doc.notes[id];
  if (item?.locked) throw new CanvasError(`"${id}" is locked: a person unlocks it on the canvas`, 'locked');
}

function requireTask(doc: CanvasDoc, id: string): CanvasNote {
  const note = doc.notes[id];
  if (!note || noteKind(note) !== 'task') throw new CanvasError(`"${id}" is not a task`, 'not_a_task');
  return note;
}

function boardFileFrom(doc: CanvasDoc, title: string | undefined, taken: Set<string>): string {
  const stem = (title ?? 'Board').normalize('NFKD').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1)).join('').slice(0, 48) || 'Board';
  let file = `${stem}.html`;
  for (let i = 2; file in doc.boards || taken.has(file); i++) file = `${stem}${i}.html`;
  return file;
}

/**
 * Where an item of size w × h goes next to `near`: on that side, then further
 * along it past anything already there, so it never lands on someone's work.
 */
function placeNear(doc: CanvasDoc, near: Near, w: number, h: number): { x: number; y: number } {
  const at = besideNear(doc, near, w, h);
  const page = (doc.boards[near.of] ?? doc.notes[near.of])?.page ?? null;
  const boxes = itemsOnPage(doc, page).map((id) => itemBox(doc, id)).filter((b): b is Box => !!b && b.w > 0 && b.h > 0);
  const side = near.side ?? 'right';
  const gap = near.gap ?? 24;
  for (let i = 0; i < 100; i++) {
    const hit = boxes.find((b) => overlaps(b, { x: at.x, y: at.y, w: Math.max(1, w), h: Math.max(1, h) }));
    if (!hit) break;
    if (side === 'right') at.x = hit.x + hit.w + gap;
    else if (side === 'left') at.x = hit.x - gap - w;
    else if (side === 'below') at.y = hit.y + hit.h + gap;
    else at.y = hit.y - gap - h;
  }
  return { x: Math.round(at.x), y: Math.round(at.y) };
}

function besideNear(doc: CanvasDoc, near: Near, w: number, h: number): { x: number; y: number } {
  const box = itemBox(doc, near.of);
  if (!box) throw new CanvasError(`near.of: no item "${near.of}"`, 'not_found');
  const side = near.side ?? 'right';
  const vertical = side === 'below' || side === 'above';
  const gap = near.gap ?? (vertical && doc.boards[near.of] ? ROW_GAP : BOARD_GAP);
  const align = near.align ?? 'start';
  const across = (start: number, span: number, size: number) => (align === 'center' ? start + (span - size) / 2 : align === 'end' ? start + span - size : start);
  switch (side) {
    case 'right': return { x: box.x + box.w + gap, y: across(box.y, box.h, h) };
    case 'left': return { x: box.x - gap - w, y: across(box.y, box.h, h) };
    case 'below': return { x: across(box.x, box.w, w), y: box.y + box.h + gap };
    case 'above': return { x: across(box.x, box.w, w), y: box.y - gap - h };
  }
}

/** A free spot for a new item: to the right of what the page holds, on its top row. */
function freeSpot(doc: CanvasDoc, page: string | null, w: number, h: number, isBoard: boolean): { x: number; y: number } {
  const bounds = contentBounds(doc, page);
  if (!bounds) return { x: 0, y: 0 };
  const boxes = itemsOnPage(doc, page).map((id) => itemBox(doc, id)).filter((b): b is Box => !!b);
  let x = bounds.x + bounds.w + (isBoard ? BOARD_GAP : 48);
  const y = bounds.y + (isBoard ? 28 : 0);
  // Step right past anything in the way.
  for (let i = 0; i < 200 && boxes.some((b) => overlaps(b, { x, y, w, h }, 24)); i++) x += 120;
  return { x: Math.round(x), y: Math.round(y) };
}

function checkPage(doc: CanvasDoc, page: unknown): void {
  if (page === undefined || page === null) return;
  if (typeof page !== 'string' || !doc.pages.some((p) => p.id === page)) throw new CanvasError(`No page "${String(page)}". Pages: ${doc.pages.map((p) => p.id).join(', ') || 'none (the canvas has one page)'}`, 'not_found');
}

function addItem(doc: CanvasDoc, item: AddBoard | AddNote, files: Record<string, string>, ctx: { by?: string }): string {
  if (item.type === 'board') {
    const { type: _t, html, near, file: wanted, ...rest } = item;
    const file = wanted ?? boardFileFrom(doc, rest.title, new Set(Object.keys(files)));
    if (!BOARD_FILE_RE.test(file) || file.includes('..')) throw new CanvasError(`Board file "${file}" must be a path ending .html (letters, digits, _ . - /)`, 'bad_board');
    if (file in doc.boards) throw new CanvasError(`A board "${file}" is already on the canvas: update it instead`, 'exists');
    if (Object.keys(doc.boards).length >= LIMITS.boards) throw new CanvasError(`A canvas holds at most ${LIMITS.boards} boards`, 'too_many');
    checkPage(doc, rest.page);
    const w = rest.w ?? 1440;
    const h = rest.h ?? 900;
    const at = rest.x !== undefined && rest.y !== undefined ? { x: rest.x, y: rest.y } : near ? placeNear(doc, near, w, h) : freeSpot(doc, rest.page ?? null, w, h, true);
    doc.boards[file] = { ...rest, ...at, w, h };
    doc.order.push(file);
    if (html !== undefined) files[file] = html;
    return file;
  }
  const { type, id: wanted, near, ...rest } = item;
  if (!(NOTE_KINDS as readonly string[]).includes(type)) throw new CanvasError(`Unknown item type "${type}". Types: board, ${NOTE_KINDS.join(', ')}`, 'bad_note');
  const id = wanted ?? nextId(doc);
  if (!ID_RE.test(id)) throw new CanvasError(`Id "${id}" must be 1–64 of A–Z a–z 0–9 _ . ~ : @ + -`, 'bad_note');
  if (id in doc.notes || id in doc.boards) throw new CanvasError(`Id "${id}" is taken`, 'exists');
  if (Object.keys(doc.notes).length >= LIMITS.notes) throw new CanvasError(`A canvas holds at most ${LIMITS.notes} notes`, 'too_many');
  checkPage(doc, rest.page);
  const size = defaultSize(type);
  const w = rest.w ?? (size.w || undefined);
  const h = rest.h ?? (size.h || undefined);
  for (const end of [rest.from, rest.to]) if (end !== undefined) requireItem(doc, end);
  let at: { x: number; y: number };
  if (rest.x !== undefined && rest.y !== undefined) at = { x: rest.x, y: rest.y };
  else if (near) at = placeNear(doc, near, w ?? 0, h ?? 0);
  else if ((type === 'arrow' || type === 'line') && (rest.from || rest.to)) at = { x: 0, y: 0 };
  else at = freeSpot(doc, rest.page ?? null, w ?? 200, h ?? 100, false);
  const note: CanvasNote = { ...rest, ...at };
  if (type !== 'sticky') note.kind = type;
  // A title is as wide as its maxW and as tall as its words: it keeps only the sizes it was given.
  const sized = type !== 'arrow' && type !== 'line' && type !== 'pen' && type !== 'title1';
  if (sized && w !== undefined) note.w = w;
  else if (type === 'title1' && rest.w !== undefined) note.w = rest.w;
  if (sized && type !== 'text' && h !== undefined) note.h = h;
  if (type === 'task') note.status = rest.status ?? 'todo';
  if (ctx.by && !note.by) note.by = ctx.by;
  doc.notes[id] = note;
  if (doc.noteOrder) doc.noteOrder.push(id);
  return id;
}

function moveIds(doc: CanvasDoc, ids: string[], dx: number, dy: number): void {
  for (const id of ids) {
    const board = doc.boards[id];
    if (board) { board.x += dx; board.y += dy; continue; }
    const note = doc.notes[id]!;
    note.x += dx; note.y += dy;
  }
}

/** What a section holds: items whose box lies inside it. Moving a section moves them. */
export function sectionContents(doc: CanvasDoc, id: string): string[] {
  const section = itemBox(doc, id);
  const note = doc.notes[id];
  if (!section || !note || noteKind(note) !== 'section') return [];
  // A section carries only what is on its own page (no page: the first).
  return itemsOnPage(doc, note.page ?? doc.pages[0]?.id ?? null).filter((other) => {
    if (other === id) return false;
    const otherNote = doc.notes[other];
    if (otherNote && (noteKind(otherNote) === 'arrow' || noteKind(otherNote) === 'line') && (otherNote.from || otherNote.to)) return false;
    const b = itemBox(doc, other);
    return !!b && b.x >= section.x && b.y >= section.y && b.x + b.w <= section.x + section.w && b.y + b.h <= section.y + section.h;
  });
}

function leaseUntil(now: number, seconds: number | undefined): string {
  const s = Math.max(30, Math.min(MAX_LEASE_S, Math.round(seconds ?? DEFAULT_LEASE_S)));
  return new Date(now + s * 1000).toISOString();
}

function applyOne(doc: CanvasDoc, op: CanvasOp, files: Record<string, string>, ctx: { by?: string; now: number }): OpResult {
  switch (op.op) {
    case 'add':
      return { op: op.op, ids: [addItem(doc, op.item, files, ctx)] };
    case 'update': {
      requireItem(doc, op.id);
      const board = doc.boards[op.id];
      const allowed = board ? BOARD_FIELDS : NOTE_FIELDS;
      const bad = [...Object.keys(op.set ?? {}), ...(op.unset ?? [])].filter((k) => !allowed.has(k));
      if (bad.length) throw new CanvasError(`"${op.id}" has no field ${bad.join(', ')}. Fields: ${[...allowed].join(', ')}`, 'bad_field');
      const touchesPlace = Object.keys(op.set ?? {}).some((k) => ['x', 'y', 'w', 'h', 'page'].includes(k)) || (op.unset ?? []).length > 0;
      if (touchesPlace) requireUnlocked(doc, op.id);
      if ('page' in (op.set ?? {})) checkPage(doc, op.set.page);
      for (const end of ['from', 'to'] as const) if (typeof op.set?.[end] === 'string') requireItem(doc, op.set[end] as string);
      if ('status' in (op.set ?? {}) && !(TASK_STATUSES as readonly string[]).includes(op.set.status as string)) throw new CanvasError(`status must be one of ${TASK_STATUSES.join(', ')}`, 'bad_field');
      const target = (board ?? doc.notes[op.id]!) as unknown as Record<string, unknown>;
      Object.assign(target, op.set ?? {});
      for (const key of op.unset ?? []) delete target[key];
      if (board && op.html !== undefined) files[op.id] = op.html;
      else if (!board && op.html !== undefined) throw new CanvasError('html is for boards only', 'bad_field');
      return { op: op.op, ids: [op.id] };
    }
    case 'move': {
      for (const id of op.ids) { requireItem(doc, id); requireUnlocked(doc, id); }
      // A section carries what lies on it.
      const ids = [...new Set(op.ids.flatMap((id) => [id, ...sectionContents(doc, id)]))];
      if (op.x !== undefined || op.y !== undefined) {
        const bounds = contentBounds(doc, null, op.ids);
        if (!bounds) return { op: op.op, ids: [] };
        moveIds(doc, ids, (op.x ?? bounds.x) - bounds.x, (op.y ?? bounds.y) - bounds.y);
      } else moveIds(doc, ids, op.dx ?? 0, op.dy ?? 0);
      return { op: op.op, ids };
    }
    case 'remove': {
      for (const id of op.ids) { requireItem(doc, id); requireUnlocked(doc, id); }
      const gone = new Set(op.ids);
      // An arrow joined to a removed item goes with it.
      for (const [id, note] of Object.entries(doc.notes)) if ((note.from && gone.has(note.from)) || (note.to && gone.has(note.to))) gone.add(id);
      for (const id of gone) {
        if (id in doc.boards) { delete doc.boards[id]; doc.order = doc.order.filter((f) => f !== id); }
        else delete doc.notes[id];
      }
      if (doc.noteOrder) doc.noteOrder = doc.noteOrder.filter((id) => !gone.has(id));
      if (doc.launch?.view === 'focused' && gone.has(doc.launch.file)) doc.launch = { view: 'canvas' };
      return { op: op.op, ids: [...gone] };
    }
    case 'arrange': {
      for (const id of op.ids) { requireItem(doc, id); requireUnlocked(doc, id); }
      const boxes = op.ids.map((id) => ({ id, box: itemBox(doc, id)! })).filter((b) => b.box);
      if (!boxes.length) return { op: op.op, ids: [] };
      const anyBoard = boxes.some((b) => doc.boards[b.id]);
      const gap = op.gap ?? (anyBoard ? BOARD_GAP : 24);
      const start = contentBounds(doc, null, op.ids)!;
      const ox = op.x ?? start.x;
      const oy = op.y ?? start.y;
      const cols = op.layout === 'row' ? boxes.length : op.layout === 'column' ? 1 : Math.max(1, op.cols ?? Math.ceil(Math.sqrt(boxes.length)));
      const colW = Math.max(...boxes.map((b) => b.box.w));
      const rowGap = anyBoard && op.gap === undefined ? ROW_GAP : gap;
      let x = ox, y = oy, rowH = 0;
      boxes.forEach((b, i) => {
        if (i > 0 && i % cols === 0) { x = ox; y += rowH + rowGap; rowH = 0; }
        const items = [b.id, ...sectionContents(doc, b.id)];
        moveIds(doc, items, x - b.box.x, y - b.box.y);
        x += (op.layout === 'grid' ? colW : b.box.w) + gap;
        rowH = Math.max(rowH, b.box.h);
      });
      return { op: op.op, ids: op.ids };
    }
    case 'align': {
      for (const id of op.ids) { requireItem(doc, id); requireUnlocked(doc, id); }
      const bounds = contentBounds(doc, null, op.ids);
      if (!bounds) return { op: op.op, ids: [] };
      for (const id of op.ids) {
        const b = itemBox(doc, id)!;
        const dx = op.edge === 'left' ? bounds.x - b.x : op.edge === 'right' ? bounds.x + bounds.w - (b.x + b.w) : op.edge === 'center' ? bounds.x + bounds.w / 2 - (b.x + b.w / 2) : 0;
        const dy = op.edge === 'top' ? bounds.y - b.y : op.edge === 'bottom' ? bounds.y + bounds.h - (b.y + b.h) : op.edge === 'middle' ? bounds.y + bounds.h / 2 - (b.y + b.h / 2) : 0;
        moveIds(doc, [id], dx, dy);
      }
      return { op: op.op, ids: op.ids };
    }
    case 'order': {
      for (const id of op.ids) requireItem(doc, id);
      const boards = op.ids.filter((id) => id in doc.boards);
      const notes = op.ids.filter((id) => id in doc.notes);
      const rest = doc.order.filter((f) => !boards.includes(f));
      doc.order = op.to === 'front' ? [...rest, ...boards] : [...boards, ...rest];
      if (notes.length) {
        const current = [...(doc.noteOrder ?? []), ...Object.keys(doc.notes).filter((id) => !(doc.noteOrder ?? []).includes(id))].filter((id) => !notes.includes(id));
        doc.noteOrder = op.to === 'front' ? [...current, ...notes] : [...notes, ...current];
      }
      return { op: op.op, ids: op.ids };
    }
    case 'connect': {
      requireItem(doc, op.from);
      requireItem(doc, op.to);
      const id = addItem(doc, { type: 'arrow', id: op.id, from: op.from, to: op.to, text: op.label, fromSide: op.fromSide, toSide: op.toSide, head: op.head, dash: op.dash, color: op.color, page: (doc.boards[op.from] ?? doc.notes[op.from])?.page }, files, ctx);
      const note = doc.notes[id]!;
      for (const key of Object.keys(note) as (keyof CanvasNote)[]) if (note[key] === undefined) delete note[key];
      return { op: op.op, ids: [id] };
    }
    case 'title': {
      const title = op.title.trim();
      if (!title) throw new CanvasError('title is empty', 'bad_field');
      doc.title = title.slice(0, 200);
      return { op: op.op, ids: [] };
    }
    case 'page.add': {
      if (doc.pages.length >= LIMITS.pages) throw new CanvasError(`A canvas holds at most ${LIMITS.pages} pages`, 'too_many');
      // The first page added names the page the canvas already had.
      if (!doc.pages.length) doc.pages.push({ id: 'p1', name: 'Page 1' });
      let id = op.id;
      if (!id) { let n = doc.pages.length + 1; while (doc.pages.some((p) => p.id === `p${n}`)) n++; id = `p${n}`; }
      if (!ID_RE.test(id) || doc.pages.some((p) => p.id === id)) throw new CanvasError(`Page id "${id}" is taken or invalid`, 'exists');
      doc.pages.push({ id, name: op.name.trim() || id });
      return { op: op.op, ids: [id] };
    }
    case 'page.rename': {
      const page = doc.pages.find((p) => p.id === op.id);
      if (!page) throw new CanvasError(`No page "${op.id}"`, 'not_found');
      page.name = op.name.trim() || page.name;
      return { op: op.op, ids: [op.id] };
    }
    case 'page.remove': {
      const index = doc.pages.findIndex((p) => p.id === op.id);
      if (index === -1) throw new CanvasError(`No page "${op.id}"`, 'not_found');
      if (doc.pages.length === 1) throw new CanvasError('A canvas keeps at least one page', 'last_page');
      const first = index === 0;
      const ids = [...Object.entries(doc.boards), ...Object.entries(doc.notes)]
        .filter(([, item]) => item.page === op.id || (first && !item.page)).map(([id]) => id);
      doc.pages.splice(index, 1);
      const removed = applyOne(doc, { op: 'remove', ids }, files, ctx);
      return { op: op.op, ids: [op.id, ...removed.ids] };
    }
    case 'task.claim':
    case 'task.renew': {
      const task = requireTask(doc, op.id);
      if (!op.by) throw new CanvasError('by: who claims the task', 'bad_field');
      if (task.status === 'done') throw new CanvasError(`Task "${op.id}" is done`, 'task_done');
      if (claimLive(task, ctx.now) && task.owner !== op.by) throw new CanvasError(`Task "${op.id}" is claimed by ${task.owner} until ${task.lease_until ?? 'they release it'}`, 'task_claimed');
      if (op.op === 'task.renew' && task.owner !== op.by) throw new CanvasError(`Task "${op.id}" is not claimed by ${op.by}: claim it first`, 'task_not_yours');
      task.owner = op.by;
      task.lease_until = leaseUntil(ctx.now, op.lease_s);
      task.status = 'doing';
      return { op: op.op, ids: [op.id] };
    }
    case 'task.release': {
      const task = requireTask(doc, op.id);
      if (task.owner && task.owner !== op.by && claimLive(task, ctx.now)) throw new CanvasError(`Task "${op.id}" is claimed by ${task.owner}`, 'task_claimed');
      task.owner = null;
      task.lease_until = null;
      if (task.status === 'doing') task.status = 'todo';
      return { op: op.op, ids: [op.id] };
    }
    case 'task.status': {
      const task = requireTask(doc, op.id);
      if (!(TASK_STATUSES as readonly string[]).includes(op.status)) throw new CanvasError(`status must be one of ${TASK_STATUSES.join(', ')}`, 'bad_field');
      if (op.by && claimLive(task, ctx.now) && task.owner && task.owner !== op.by) throw new CanvasError(`Task "${op.id}" is claimed by ${task.owner}`, 'task_claimed');
      task.status = op.status;
      if (op.status === 'done' || op.status === 'todo') task.lease_until = null;
      if (op.status === 'todo') task.owner = null;
      if (op.status === 'doing' && op.by && !task.owner) { task.owner = op.by; task.lease_until = leaseUntil(ctx.now, undefined); }
      // Whoever finishes or blocks an unheld task is named on it: the card says who did the work.
      if ((op.status === 'done' || op.status === 'blocked') && op.by && !task.owner) task.owner = op.by;
      if (op.note) task.details = task.details ? `${task.details}\n${op.note}` : op.note;
      return { op: op.op, ids: [op.id] };
    }
    default:
      throw new CanvasError(`Unknown op "${(op as { op?: string }).op}". Ops: add, update, move, remove, arrange, align, order, connect, title, page.add, page.rename, page.remove, task.claim, task.renew, task.release, task.status`, 'bad_op');
  }
}

/**
 * Apply ops in order to a copy of `doc`: all of them or none. The error names
 * the op that failed (`ops[2]: …`).
 */
export function applyOps(doc: CanvasDoc, ops: CanvasOp[], ctx: { by?: string; now?: number } = {}): ApplyResult {
  if (!Array.isArray(ops) || ops.length === 0) throw new CanvasError('ops: give at least one op', 'bad_op');
  if (ops.length > 500) throw new CanvasError('ops: at most 500 a call', 'bad_op');
  const next = clone(doc);
  const files: Record<string, string> = {};
  const results: OpResult[] = [];
  const now = ctx.now ?? Date.now();
  ops.forEach((op, i) => {
    try {
      results.push(applyOne(next, op, files, { by: ctx.by, now }));
    } catch (err) {
      if (err instanceof CanvasError) throw new CanvasError(`ops[${i}] (${(op as { op?: string })?.op ?? '?'}): ${err.message}`, err.code);
      throw err;
    }
  });
  return { doc: next, files, results };
}
