/**
 * Smart guides for moving and resizing elements, in slide pixels. Framework-free.
 *
 * Candidates are the slide's edges and center lines and the edges and centers of every other
 * element's bounds. A moving rect snaps its left, center or right (top, middle or bottom) to the
 * nearest candidate within the threshold; equal spacing between three or more aligned rects
 * snaps too. The result is the correction to apply and the guides to draw.
 */
import type { Rect } from './deck-geometry';

export type Axis = 'x' | 'y';

/** A candidate line: `pos` on its axis, spanning `from`..`to` on the other axis. */
export interface SnapLine {
  pos: number;
  from: number;
  to: number;
}

export interface SnapTargets {
  /** Vertical lines (x positions). */
  x: SnapLine[];
  /** Horizontal lines (y positions). */
  y: SnapLine[];
  rects: Rect[];
  slide: { w: number; h: number };
}

/** A guide to draw: a line at `pos` on `axis` from `from` to `to` on the other axis. */
export interface Guide {
  axis: Axis;
  pos: number;
  from: number;
  to: number;
}

/** Equal gaps on `axis`, each drawn at `at` on the other axis. */
export interface Spacing {
  axis: Axis;
  gaps: { from: number; to: number; at: number }[];
}

export interface SnapResult {
  dx: number;
  dy: number;
  guides: Guide[];
  spacing: Spacing[];
}

export function snapTargets(slide: { w: number; h: number }, others: readonly Rect[]): SnapTargets {
  const x: SnapLine[] = [0, slide.w / 2, slide.w].map((pos) => ({ pos, from: 0, to: slide.h }));
  const y: SnapLine[] = [0, slide.h / 2, slide.h].map((pos) => ({ pos, from: 0, to: slide.w }));
  for (const r of others) {
    for (const pos of [r.x, r.x + r.w / 2, r.x + r.w]) x.push({ pos, from: r.y, to: r.y + r.h });
    for (const pos of [r.y, r.y + r.h / 2, r.y + r.h]) y.push({ pos, from: r.x, to: r.x + r.w });
  }
  return { x, y, rects: [...others], slide };
}

const EPS = 0.5;

/** The smallest correction that puts one of `points` on a line, within `threshold`. */
function nearest(points: readonly number[], lines: readonly SnapLine[], threshold: number): number | null {
  let best: number | null = null;
  for (const p of points) {
    for (const l of lines) {
      const d = l.pos - p;
      if (Math.abs(d) <= threshold && (best === null || Math.abs(d) < Math.abs(best))) best = d;
    }
  }
  return best;
}

/** Guides for every line one of `points` sits on, spanning the line and the rect. */
function guidesFor(axis: Axis, points: readonly number[], lines: readonly SnapLine[], rect: Rect): Guide[] {
  const out: Guide[] = [];
  const from = axis === 'x' ? rect.y : rect.x;
  const to = axis === 'x' ? rect.y + rect.h : rect.x + rect.w;
  const seen = new Map<number, Guide>();
  for (const l of lines) {
    if (!points.some((p) => Math.abs(p - l.pos) < EPS)) continue;
    const key = Math.round(l.pos * 2) / 2;
    const g = seen.get(key);
    if (g) {
      g.from = Math.min(g.from, l.from);
      g.to = Math.max(g.to, l.to);
    } else {
      const ng: Guide = { axis, pos: l.pos, from: Math.min(from, l.from), to: Math.max(to, l.to) };
      seen.set(key, ng);
      out.push(ng);
    }
  }
  return out;
}

const xs = (r: Rect) => [r.x, r.x + r.w / 2, r.x + r.w];
const ys = (r: Rect) => [r.y, r.y + r.h / 2, r.y + r.h];

interface Spot {
  d: number;
  spacing: Spacing;
}

/**
 * Equal spacing along `axis`: the rect between two neighbors with equal gaps, or one existing
 * gap repeated after the nearest neighbor on either side.
 */
function spacingSpot(rect: Rect, rects: readonly Rect[], axis: Axis, threshold: number): Spot | null {
  const lo = (r: Rect) => (axis === 'x' ? r.x : r.y);
  const size = (r: Rect) => (axis === 'x' ? r.w : r.h);
  const hi = (r: Rect) => lo(r) + size(r);
  const olo = (r: Rect) => (axis === 'x' ? r.y : r.x);
  const ohi = (r: Rect) => olo(r) + (axis === 'x' ? r.h : r.w);
  // The row (or column): rects overlapping the moving rect on the other axis.
  const row = rects
    .filter((r) => olo(r) < ohi(rect) && olo(rect) < ohi(r))
    .sort((a, b) => lo(a) - lo(b));
  if (!row.length) return null;
  const mid = lo(rect) + size(rect) / 2;
  const before = row.filter((r) => hi(r) <= mid && hi(r) <= lo(rect) + threshold);
  const after = row.filter((r) => lo(r) >= mid && lo(r) >= hi(rect) - threshold);
  const left = before.reduce<Rect | null>((m, r) => (!m || hi(r) > hi(m) ? r : m), null);
  const right = after.reduce<Rect | null>((m, r) => (!m || lo(r) < lo(m) ? r : m), null);
  const at = (a: Rect, b: Rect) => {
    const top = Math.max(olo(a), olo(b));
    const bottom = Math.min(ohi(a), ohi(b));
    return top <= bottom ? (top + bottom) / 2 : (olo(a) + ohi(a)) / 2;
  };
  const spots: { pos: number; gaps: [Rect, Rect][] }[] = [];
  const moved = (pos: number): Rect =>
    axis === 'x' ? { ...rect, x: pos } : { ...rect, y: pos };
  if (left && right) {
    const pos = (hi(left) + lo(right) - size(rect)) / 2;
    if (pos >= hi(left)) spots.push({ pos, gaps: [[left, moved(pos)], [moved(pos), right]] });
  }
  if (left) {
    const prev = before.filter((r) => r !== left && hi(r) <= lo(left)).reduce<Rect | null>((m, r) => (!m || hi(r) > hi(m) ? r : m), null);
    if (prev) {
      const pos = hi(left) + (lo(left) - hi(prev));
      spots.push({ pos, gaps: [[prev, left], [left, moved(pos)]] });
    }
  }
  if (right) {
    const next = after.filter((r) => r !== right && lo(r) >= hi(right)).reduce<Rect | null>((m, r) => (!m || lo(r) < lo(m) ? r : m), null);
    if (next) {
      const pos = lo(right) - (lo(next) - hi(right)) - size(rect);
      spots.push({ pos, gaps: [[moved(pos), right], [right, next]] });
    }
  }
  let best: Spot | null = null;
  for (const s of spots) {
    const d = s.pos - lo(rect);
    if (Math.abs(d) > threshold || (best && Math.abs(d) >= Math.abs(best.d))) continue;
    best = {
      d,
      spacing: {
        axis,
        gaps: s.gaps.map(([a, b]) => ({ from: hi(a), to: lo(b), at: at(a, b) })),
      },
    };
  }
  return best;
}

/** Snap a moved rect. `threshold` is in slide pixels (6 screen px / scale). */
export function snapMove(rect: Rect, t: SnapTargets, threshold: number): SnapResult {
  const edgeX = nearest(xs(rect), t.x, threshold);
  const edgeY = nearest(ys(rect), t.y, threshold);
  const spaceX = spacingSpot(rect, t.rects, 'x', threshold);
  const spaceY = spacingSpot(rect, t.rects, 'y', threshold);
  const useSpaceX = !!spaceX && (edgeX === null || Math.abs(spaceX.d) < Math.abs(edgeX));
  const useSpaceY = !!spaceY && (edgeY === null || Math.abs(spaceY.d) < Math.abs(edgeY));
  const dx = useSpaceX ? spaceX!.d : (edgeX ?? 0);
  const dy = useSpaceY ? spaceY!.d : (edgeY ?? 0);
  const snapped = { x: rect.x + dx, y: rect.y + dy, w: rect.w, h: rect.h };
  const guides: Guide[] = [];
  if (edgeX !== null || useSpaceX) guides.push(...guidesFor('x', xs(snapped), t.x, snapped));
  if (edgeY !== null || useSpaceY) guides.push(...guidesFor('y', ys(snapped), t.y, snapped));
  const spacing: Spacing[] = [];
  if (useSpaceX) spacing.push(spaceX!.spacing);
  if (useSpaceY) spacing.push(spaceY!.spacing);
  return { dx: dx || 0, dy: dy || 0, guides, spacing };
}

export interface MovingEdges {
  left?: boolean;
  right?: boolean;
  top?: boolean;
  bottom?: boolean;
}

/** Snap the moving edges of a resized rect; fixed edges stay. */
export function snapResize(
  rect: Rect,
  edges: MovingEdges,
  t: SnapTargets,
  threshold: number,
): { rect: Rect; guides: Guide[] } {
  let { x, y, w, h } = rect;
  const guides: Guide[] = [];
  if (edges.left || edges.right) {
    const p = edges.left ? x : x + w;
    const d = nearest([p], t.x, threshold);
    if (d !== null) {
      if (edges.left) {
        x += d;
        w -= d;
      } else w += d;
    }
  }
  if (edges.top || edges.bottom) {
    const p = edges.top ? y : y + h;
    const d = nearest([p], t.y, threshold);
    if (d !== null) {
      if (edges.top) {
        y += d;
        h -= d;
      } else h += d;
    }
  }
  const out = { x, y, w, h };
  if (edges.left || edges.right) guides.push(...guidesFor('x', [edges.left ? x : x + w], t.x, out));
  if (edges.top || edges.bottom) guides.push(...guidesFor('y', [edges.top ? y : y + h], t.y, out));
  return { rect: out, guides };
}

export type Side = 'left' | 'right' | 'top' | 'bottom';

/** A distance label: `value` px along `axis`, drawn from `from` to `to` at `at` on the other axis. */
export interface Measure {
  side: Side;
  axis: Axis;
  from: number;
  to: number;
  at: number;
  value: number;
}

/** The free distance from `rect` to the nearest rect (or the slide edge) on each side. */
export function distances(rect: Rect, t: SnapTargets): Measure[] {
  const midX = rect.x + rect.w / 2;
  const midY = rect.y + rect.h / 2;
  const overlapY = (r: Rect) => r.y < rect.y + rect.h && rect.y < r.y + r.h;
  const overlapX = (r: Rect) => r.x < rect.x + rect.w && rect.x < r.x + r.w;
  let left = 0;
  let right = t.slide.w;
  let top = 0;
  let bottom = t.slide.h;
  for (const r of t.rects) {
    if (overlapY(r)) {
      if (r.x + r.w <= rect.x) left = Math.max(left, r.x + r.w);
      if (r.x >= rect.x + rect.w) right = Math.min(right, r.x);
    }
    if (overlapX(r)) {
      if (r.y + r.h <= rect.y) top = Math.max(top, r.y + r.h);
      if (r.y >= rect.y + rect.h) bottom = Math.min(bottom, r.y);
    }
  }
  const out: Measure[] = [
    { side: 'left', axis: 'x', from: left, to: rect.x, at: midY, value: rect.x - left },
    { side: 'right', axis: 'x', from: rect.x + rect.w, to: right, at: midY, value: right - rect.x - rect.w },
    { side: 'top', axis: 'y', from: top, to: rect.y, at: midX, value: rect.y - top },
    { side: 'bottom', axis: 'y', from: rect.y + rect.h, to: bottom, at: midX, value: bottom - rect.y - rect.h },
  ];
  return out
    .filter((m) => m.value > 0)
    .map((m) => ({ ...m, value: Math.round(m.value) }));
}
