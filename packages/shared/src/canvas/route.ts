/**
 * Where a joined arrow runs. It leaves one item and enters the other at the
 * middle of a side, in right angles, and goes around what lies between:
 * every pair of sides is tried (or the sides the arrow names), each with its
 * straight, L or Z route, and the one that crosses the fewest other items
 * wins, then the one with fewer turns, then the shortest.
 */
import { anchor, itemBox, noteKind, onPage, SIDES, type Box, type CanvasDoc, type CanvasNote, type Point, type Side } from './model';

const OUT: Record<Side, Point> = { top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 } };
const STUB = 20;

const horizontal = (s: Side) => s === 'left' || s === 'right';

/** Drop repeated and in-line middle points. */
function simplify(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < 0.5 && Math.abs(last.y - p.y) < 0.5) continue;
    out.push(p);
  }
  for (let i = out.length - 2; i >= 1; i--) {
    const a = out[i - 1]!, b = out[i]!, c = out[i + 1]!;
    if ((Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5) || (Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5)) out.splice(i, 1);
  }
  return out;
}

/** The right-angle routes from a (leaving on side sa) to b (entering on side sb). */
function candidates(a: Point, sa: Side, b: Point, sb: Side): Point[][] {
  const da = OUT[sa], db = OUT[sb];
  const a1 = { x: a.x + da.x * STUB, y: a.y + da.y * STUB };
  const b1 = { x: b.x + db.x * STUB, y: b.y + db.y * STUB };
  const routes: Point[][] = [];
  if (horizontal(sa) && horizontal(sb)) {
    // Between the two, or round the outside of both (the same side twice: right to right).
    for (const mx of [(a1.x + b1.x) / 2, Math.max(a1.x, b1.x), Math.min(a1.x, b1.x)]) routes.push([a, { x: mx, y: a.y }, { x: mx, y: b.y }, b]);
  } else if (!horizontal(sa) && !horizontal(sb)) {
    for (const my of [(a1.y + b1.y) / 2, Math.max(a1.y, b1.y), Math.min(a1.y, b1.y)]) routes.push([a, { x: a.x, y: my }, { x: b.x, y: my }, b]);
  } else if (horizontal(sa)) {
    routes.push([a, { x: b.x, y: a.y }, b]);
    routes.push([a, { x: a1.x, y: a.y }, { x: a1.x, y: b1.y }, { x: b.x, y: b1.y }, b]);
  } else {
    routes.push([a, { x: a.x, y: b.y }, b]);
    routes.push([a, { x: a.x, y: a1.y }, { x: b1.x, y: a1.y }, { x: b1.x, y: b.y }, b]);
  }
  return routes.map(simplify);
}

/** The route leaves along its side and enters against the other's: no doubling back into either item. */
function valid(route: Point[], sa: Side, sb: Side): boolean {
  if (route.length < 2) return false;
  const first = { x: route[1]!.x - route[0]!.x, y: route[1]!.y - route[0]!.y };
  const n = route.length;
  const last = { x: route[n - 1]!.x - route[n - 2]!.x, y: route[n - 1]!.y - route[n - 2]!.y };
  const da = OUT[sa], db = OUT[sb];
  const along = (v: Point, d: Point) => v.x * d.x + v.y * d.y;
  return along(first, da) > 0 && along(last, db) < 0;
}

function segmentHits(p: Point, q: Point, b: Box): boolean {
  const x0 = Math.min(p.x, q.x), x1 = Math.max(p.x, q.x), y0 = Math.min(p.y, q.y), y1 = Math.max(p.y, q.y);
  return x1 > b.x + 1 && x0 < b.x + b.w - 1 && y1 > b.y + 1 && y0 < b.y + b.h - 1;
}

function length(route: Point[]): number {
  let n = 0;
  for (let i = 1; i < route.length; i++) n += Math.abs(route[i]!.x - route[i - 1]!.x) + Math.abs(route[i]!.y - route[i - 1]!.y);
  return n;
}

/** The items an arrow should not run across: everything on its page but sections, ink and its own ends. */
function obstacles(doc: CanvasDoc, note: CanvasNote): Box[] {
  const skip = new Set([note.from, note.to]);
  // An item with no page is on the first page: only what shares that page is in the way.
  const page = (doc.boards[note.from ?? ''] ?? doc.notes[note.from ?? ''])?.page ?? doc.pages[0]?.id ?? null;
  const out: Box[] = [];
  for (const [file, b] of Object.entries(doc.boards)) if (!skip.has(file) && onPage(doc, b, page)) out.push({ x: b.x, y: b.y, w: b.w, h: b.h });
  for (const [id, n] of Object.entries(doc.notes)) {
    if (skip.has(id) || !onPage(doc, n, page)) continue;
    const kind = noteKind(n);
    if (kind === 'section' || kind === 'arrow' || kind === 'line' || kind === 'pen' || kind === 'title1' || kind === 'text') continue;
    const b = itemBox(doc, id);
    if (b) out.push(b);
  }
  return out;
}

/** Two legs on one line that overlap: two arrows drawn as one. */
function overlapsLeg(p: Point, q: Point, r: Point, t: Point): boolean {
  if (Math.abs(p.x - q.x) < 1 && Math.abs(r.x - t.x) < 1 && Math.abs(p.x - r.x) < 1) {
    return Math.min(Math.max(p.y, q.y), Math.max(r.y, t.y)) - Math.max(Math.min(p.y, q.y), Math.min(r.y, t.y)) > 4;
  }
  if (Math.abs(p.y - q.y) < 1 && Math.abs(r.y - t.y) < 1 && Math.abs(p.y - r.y) < 1) {
    return Math.min(Math.max(p.x, q.x), Math.max(r.x, t.x)) - Math.max(Math.min(p.x, q.x), Math.min(r.x, t.x)) > 4;
  }
  return false;
}

const near = (a: Point, b: Point) => Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1;

// replica-local: memo per document object, freed with it.
const routed = new WeakMap<CanvasDoc, Map<string, Point[] | null>>();

/**
 * Every joined arrow of a canvas, routed in id order: each one also keeps off
 * the legs and the attachment points of the arrows routed before it, so two
 * arrows never run as one line.
 */
function routeAll(doc: CanvasDoc): Map<string, Point[] | null> {
  const known = routed.get(doc);
  if (known) return known;
  const out = new Map<string, Point[] | null>();
  const placed: Point[][] = [];
  for (const id of Object.keys(doc.notes).sort()) {
    const note = doc.notes[id]!;
    const kind = noteKind(note);
    if ((kind !== 'arrow' && kind !== 'line') || !note.from || !note.to) continue;
    const route = routeOne(doc, note, placed);
    out.set(id, route);
    if (route) placed.push(route);
  }
  routed.set(doc, out);
  return out;
}

/** The route of an arrow joined at both ends, as points on the canvas. */
export function routeArrow(doc: CanvasDoc, note: CanvasNote): Point[] | null {
  const id = Object.keys(doc.notes).find((k) => doc.notes[k] === note);
  if (id) {
    const all = routeAll(doc);
    if (all.has(id)) return all.get(id)!;
  }
  return routeOne(doc, note, []);
}

function routeOne(doc: CanvasDoc, note: CanvasNote, placed: Point[][]): Point[] | null {
  const fromBox = note.from ? itemBox(doc, note.from) : null;
  const toBox = note.to ? itemBox(doc, note.to) : null;
  if (!fromBox || !toBox) return null;
  const blocks = obstacles(doc, note);
  const fromSides = note.fromSide ? [note.fromSide] : [...SIDES];
  const toSides = note.toSide ? [note.toSide] : [...SIDES];
  let best: { route: Point[]; score: number } | null = null;
  for (const sa of fromSides) {
    for (const sb of toSides) {
      const a = anchor(fromBox, sa), b = anchor(toBox, sb);
      for (const route of candidates(a, sa, b, sb)) {
        if (route.length < 2) continue;
        // A route that doubles back into an end still beats a diagonal: it counts as a crossing.
        const backward = valid(route, sa, sb) ? 0 : 1;
        let hits = 0;
        for (let i = 1; i < route.length; i++) for (const box of blocks) if (segmentHits(route[i - 1]!, route[i]!, box)) hits++;
        // Never through either end's own item (beyond the point it leaves or enters).
        for (let i = 2; i < route.length; i++) if (segmentHits(route[i - 1]!, route[i]!, fromBox)) hits += 2;
        for (let i = 1; i < route.length - 1; i++) if (segmentHits(route[i - 1]!, route[i]!, toBox)) hits += 2;
        // Keep off other arrows: a shared leg or attachment point reads as one arrow.
        let shared = 0;
        for (const other of placed) {
          if (near(other[0]!, route[0]!) || near(other[other.length - 1]!, route[route.length - 1]!) || near(other[0]!, route[route.length - 1]!) || near(other[other.length - 1]!, route[0]!)) shared++;
          for (let i = 1; i < route.length; i++) for (let j = 1; j < other.length; j++) if (overlapsLeg(route[i - 1]!, route[i]!, other[j - 1]!, other[j]!)) shared++;
        }
        const score = backward * 1_000_000 + hits * 100_000 + shared * 20_000 + (route.length - 2) * 300 + length(route);
        if (!best || score < best.score) best = { route, score };
      }
    }
  }
  return best?.route ?? [anchor(fromBox, 'right'), anchor(toBox, 'left')];
}

/** Where a route's label goes: the middle of its longest leg. */
export function labelPoint(route: Point[]): Point {
  let at = 1, longest = -1;
  for (let i = 1; i < route.length; i++) {
    const len = Math.abs(route[i]!.x - route[i - 1]!.x) + Math.abs(route[i]!.y - route[i - 1]!.y);
    if (len > longest) { longest = len; at = i; }
  }
  return { x: (route[at - 1]!.x + route[at]!.x) / 2, y: (route[at - 1]!.y + route[at]!.y) / 2 };
}
