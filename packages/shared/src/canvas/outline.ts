/**
 * Read views of a canvas for agents, and the three-way merge the editor uses
 * when an agent and a person change the canvas at the same time.
 */
import {
  claimLive,
  contentBounds,
  itemBox,
  itemsOnPage,
  noteKind,
  onPage,
  type CanvasDoc,
  type CanvasNote,
} from './model';

const short = (text: string | undefined, n = 90) => {
  const one = (text ?? '').replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

const round = (n: number) => Math.round(n);

function leaseLeft(note: CanvasNote, now: number): string {
  if (!note.lease_until) return '';
  const ms = Date.parse(note.lease_until) - now;
  if (ms <= 0) return ' (lease expired)';
  const m = Math.round(ms / 60_000);
  return m >= 60 ? ` (lease ${Math.round(m / 60)}h left)` : ` (lease ${m}m left)`;
}

/**
 * A compact, line-per-item outline: what an agent needs to place and change
 * things without reading every board's HTML. Ids come first on each line.
 */
export function canvasOutline(doc: CanvasDoc, opts: { page?: string | null; now?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const pages = doc.pages.length ? doc.pages : [{ id: '', name: 'Page 1' }];
  const lines: string[] = [`# ${doc.title}`];
  for (const page of pages) {
    const pageId = page.id || null;
    if (opts.page !== undefined && opts.page !== null && opts.page !== pageId) continue;
    const ids = itemsOnPage(doc, pageId);
    const bounds = contentBounds(doc, pageId);
    lines.push('', `## Page ${page.id ? `${page.id} ` : ''}"${page.name}": ${ids.length} items${bounds ? `, x ${round(bounds.x)}…${round(bounds.x + bounds.w)}, y ${round(bounds.y)}…${round(bounds.y + bounds.h)}` : ''}`);
    const boards = doc.order.filter((f) => onPage(doc, doc.boards[f]!, pageId));
    if (boards.length) {
      lines.push('', 'Boards (back to front):');
      for (const file of boards) {
        const b = doc.boards[file]!;
        lines.push(`- ${file} @${round(b.x)},${round(b.y)} ${round(b.w)}×${round(b.h)}${b.title ? ` "${short(b.title)}"` : ''}${b.is_interactive ? ' interactive' : ''}${b.locked ? ' locked' : ''}`);
      }
    }
    const notes = ids.filter((id) => id in doc.notes);
    const tasks = notes.filter((id) => noteKind(doc.notes[id]!) === 'task');
    const joins = notes.filter((id) => ['arrow', 'line'].includes(noteKind(doc.notes[id]!)));
    const rest = notes.filter((id) => !tasks.includes(id) && !joins.includes(id));
    if (rest.length) {
      lines.push('', 'Notes:');
      for (const id of rest) {
        const n = doc.notes[id]!;
        const box = itemBox(doc, id)!;
        const kind = noteKind(n);
        const look = [n.fill, n.color, n.size !== undefined ? `size ${n.size}` : ''].filter(Boolean).join(' ');
        lines.push(`- ${id} ${kind} @${round(box.x)},${round(box.y)} ${round(box.w)}×${round(box.h)}${look ? ` ${look}` : ''}${n.locked ? ' locked' : ''}${kind === 'pen' ? '' : ` "${short(n.text ?? n.alt)}"`}`);
      }
    }
    if (tasks.length) {
      lines.push('', 'Tasks:');
      for (const id of tasks) {
        const n = doc.notes[id]!;
        // An owner with no lease is an assignment (a person's work); with a lease, a claim.
        const owner = !n.owner ? ' unclaimed' : !n.lease_until && n.status !== 'doing' ? ` assigned to ${n.owner}` : ` ${claimLive(n, now) ? 'claimed by' : 'was'} ${n.owner}${leaseLeft(n, now)}`;
        lines.push(`- ${id} [${n.status ?? 'todo'}]${owner} @${round(n.x)},${round(n.y)} "${short(n.text)}"${n.due ? ` due ${n.due}` : ''}${n.link ? ` → ${n.link}` : ''}`);
      }
    }
    if (joins.length) {
      lines.push('', 'Arrows and lines:');
      for (const id of joins) {
        const n = doc.notes[id]!;
        const ends = `${n.from ?? 'point'} → ${n.to ?? 'point'}`;
        lines.push(`- ${id} ${noteKind(n)} ${ends}${n.text ? ` "${short(n.text)}"` : ''}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function mergeRecord<T extends object>(base: Record<string, T>, mine: Record<string, T>, theirs: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  const ids = new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)]);
  for (const id of ids) {
    const b = base[id], m = mine[id], t = theirs[id];
    if (!b) {
      // Added on one side (or both: mine wins).
      if (m || t) out[id] = (m ?? t)!;
      continue;
    }
    // Removed on a side that did not otherwise change it: gone. A change beats a removal.
    if (!m && !t) continue;
    if (!m) { if (!same(b, t)) out[id] = t!; continue; }
    if (!t) { if (!same(b, m)) out[id] = m; continue; }
    // Both kept it: field by field, mine wins where both changed the same field.
    const merged: Record<string, unknown> = {};
    const keys = new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)]);
    for (const key of keys) {
      const bv = (b as Record<string, unknown>)[key], mv = (m as Record<string, unknown>)[key], tv = (t as Record<string, unknown>)[key];
      const value = !same(mv, bv) ? mv : tv;
      if (value !== undefined) merged[key] = value;
    }
    out[id] = merged as T;
  }
  return out;
}

function mergeOrder(base: string[], mine: string[], theirs: string[], keep: Set<string>): string[] {
  const order = same(mine, base) ? theirs : mine;
  const out = order.filter((id) => keep.has(id));
  for (const id of [...mine, ...theirs]) if (keep.has(id) && !out.includes(id)) out.push(id);
  return out;
}

/**
 * Three-way merge of a canvas: what this editor changed since `base` on top of
 * what someone else saved (`theirs`). Items merge field by field; where both
 * sides changed the same field, `mine` wins.
 */
export function mergeCanvas(base: CanvasDoc, mine: CanvasDoc, theirs: CanvasDoc): CanvasDoc {
  const boards = mergeRecord(base.boards, mine.boards, theirs.boards);
  const notes = mergeRecord(base.notes, mine.notes, theirs.notes);
  const top = (key: string) => (!same((mine as Record<string, unknown>)[key], (base as Record<string, unknown>)[key]) ? (mine as Record<string, unknown>)[key] : (theirs as Record<string, unknown>)[key]);
  const doc: CanvasDoc = { ...theirs, ...Object.fromEntries(Object.keys(mine).filter((k) => !same((mine as Record<string, unknown>)[k], (base as Record<string, unknown>)[k])).map((k) => [k, (mine as Record<string, unknown>)[k]])) } as CanvasDoc;
  doc.title = top('title') as string;
  doc.pages = top('pages') as CanvasDoc['pages'];
  doc.launch = top('launch') as CanvasDoc['launch'];
  doc.boards = boards;
  doc.notes = notes;
  doc.order = mergeOrder(base.order, mine.order, theirs.order, new Set(Object.keys(boards)));
  if (mine.noteOrder || theirs.noteOrder) doc.noteOrder = mergeOrder(base.noteOrder ?? [], mine.noteOrder ?? [], theirs.noteOrder ?? [], new Set(Object.keys(notes)));
  else delete doc.noteOrder;
  return doc;
}
