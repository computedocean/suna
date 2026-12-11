/**
 * Slide selection and reorder math for the rail and the grid. Framework-free: no React, no DOM.
 *
 * An `order` is the deck's slide ids, first to last. A `gap` is a place between slides:
 * gap 0 is before the first slide, gap `order.length` is after the last.
 */

/** The rail's and the grid's list: slide keys (⌘D, Delete, ⌘C…) act while it has the keyboard. */
export const RAIL_ATTR = 'data-deck-rail';

export interface PickInput {
  order: readonly string[];
  current: string | null;
  selection: readonly string[];
}

export interface PickResult {
  current: string | null;
  selection: string[];
}

const inOrder = (order: readonly string[], ids: Iterable<string>) => {
  const set = new Set(ids);
  return order.filter((id) => set.has(id));
};

/**
 * A click on a thumbnail. Plain: that slide alone, and it becomes current. ⇧: the range from
 * the current slide to it. ⌘ (or Ctrl): it is added to or removed from the selection.
 */
export function pickSlide(
  { order, current, selection }: PickInput,
  id: string,
  { shift = false, mod = false }: { shift?: boolean; mod?: boolean },
): PickResult {
  if (shift && current && order.includes(current)) {
    const a = order.indexOf(current);
    const b = order.indexOf(id);
    const [from, to] = a < b ? [a, b] : [b, a];
    return { current, selection: order.slice(from, to + 1) };
  }
  if (mod) {
    const base = selection.length ? selection : current ? [current] : [];
    const next = base.includes(id) ? base.filter((x) => x !== id) : [...base, id];
    return { current, selection: inOrder(order, next) };
  }
  return { current: id, selection: [id] };
}

/**
 * The slides an action from `slideId`'s menu (or a key on it) acts on: the whole selection
 * when the slide is part of it, else that slide alone. In deck order.
 */
export function actionTargets(
  order: readonly string[],
  selection: readonly string[],
  slideId: string | null,
): string[] {
  if (!slideId) return [];
  return selection.includes(slideId) ? inOrder(order, selection) : [slideId];
}

/** The order once `moving` (kept in deck order) is dropped at `gap` of the old order. */
export function moveBlock(order: readonly string[], moving: readonly string[], gap: number): string[] {
  const block = inOrder(order, moving);
  if (!block.length) return [...order];
  const set = new Set(block);
  const at = Math.max(0, Math.min(order.length, Math.trunc(gap)));
  const before = order.slice(0, at).filter((id) => !set.has(id)).length;
  const rest = order.filter((id) => !set.has(id));
  return [...rest.slice(0, before), ...block, ...rest.slice(before)];
}

/**
 * Move each slide of `moving` one place up (-1) or down (1). A slide at the end, or one held
 * by a moving slide next to it, stays.
 */
export function stepBlock(order: readonly string[], moving: readonly string[], delta: -1 | 1): string[] {
  const next = [...order];
  const set = new Set(moving);
  const indexes = next.map((_, i) => i);
  if (delta > 0) indexes.reverse();
  for (const i of indexes) {
    const j = i + delta;
    if (!set.has(next[i]) || j < 0 || j >= next.length || set.has(next[j])) continue;
    [next[i], next[j]] = [next[j], next[i]];
  }
  return next;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Where a drop lands: the `gap`, and the slide the indicator sits beside. */
export interface DropTarget {
  gap: number;
  /** The slide the indicator line is drawn beside; -1 when there are no slides. */
  index: number;
  side: 'before' | 'after';
}

export type DropAxis = 'column' | 'grid';

/**
 * The drop target for a pointer at (`x`, `y`) over slides laid out at `rects` (deck order).
 * Column: before the first slide whose middle is below the pointer. Grid: the nearest row,
 * then the nearest slide in it; its left half is "before", its right half "after".
 */
export function dropAt(rects: readonly Rect[], x: number, y: number, axis: DropAxis): DropTarget {
  if (!rects.length) return { gap: 0, index: -1, side: 'before' };
  if (axis === 'column') {
    const i = rects.findIndex((r) => y < (r.top + r.bottom) / 2);
    return i < 0
      ? { gap: rects.length, index: rects.length - 1, side: 'after' }
      : { gap: i, index: i, side: 'before' };
  }
  const distance = (lo: number, hi: number, v: number) => (v < lo ? lo - v : v > hi ? v - hi : 0);
  // The row: the slides that share a top with the slide nearest to the pointer vertically.
  let best = 0;
  for (let i = 1; i < rects.length; i++) {
    if (distance(rects[i].top, rects[i].bottom, y) < distance(rects[best].top, rects[best].bottom, y)) best = i;
  }
  const row = rects
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => Math.abs(r.top - rects[best].top) < 1);
  let pick = row[0];
  for (const cell of row) {
    if (distance(cell.r.left, cell.r.right, x) < distance(pick.r.left, pick.r.right, x)) pick = cell;
  }
  const after = x > (pick.r.left + pick.r.right) / 2;
  return after
    ? { gap: pick.i + 1, index: pick.i, side: 'after' }
    : { gap: pick.i, index: pick.i, side: 'before' };
}

export interface DropLine {
  x: number;
  y: number;
  length: number;
  vertical: boolean;
}

/**
 * The indicator for `target`: in the middle of the `spacing` between slides. A horizontal
 * line across the column, or a vertical line beside a grid cell.
 */
export function dropLine(
  rects: readonly Rect[],
  target: DropTarget,
  axis: DropAxis,
  spacing: number,
): DropLine | null {
  const r = rects[target.index];
  if (!r) return null;
  const half = spacing / 2;
  if (axis === 'column') {
    return {
      x: r.left,
      y: target.side === 'before' ? r.top - half : r.bottom + half,
      length: r.right - r.left,
      vertical: false,
    };
  }
  return {
    x: target.side === 'before' ? r.left - half : r.right + half,
    y: r.top,
    length: r.bottom - r.top,
    vertical: true,
  };
}

/**
 * Auto-scroll speed in px per frame for a pointer at `pos` in a scroller spanning
 * `start`–`end`: negative within `zone` of the start, positive within `zone` of the end,
 * faster nearer the edge, at most `max`.
 */
export function edgeScroll(pos: number, start: number, end: number, zone = 48, max = 16): number {
  const ramp = (d: number) => Math.round(max * Math.min(1, Math.max(0, 1 - d / zone)));
  if (pos < start + zone) return -ramp(pos - start);
  if (pos > end - zone) return ramp(end - pos);
  return 0;
}

/** True when (`x`, `y`) is inside `r`, edges included. A drop outside the list is cancelled. */
export function insideRect(r: Rect, x: number, y: number): boolean {
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

/** What a drag draws: the slides it carries, the drop line, and the pointer for the count chip. */
export interface DragView {
  ids: readonly string[];
  line: DropLine | null;
  x: number;
  y: number;
}

/**
 * True when `b` draws the same as `a`: the same line, and for a multi-slide drag the same
 * pointer (the count chip follows it). A drag re-renders only when this is false.
 */
export function sameDrag(a: DragView | null, b: DragView): boolean {
  if (!a || a.ids.length !== b.ids.length) return false;
  const la = a.line;
  const lb = b.line;
  const line =
    la === lb ||
    (!!la && !!lb && la.x === lb.x && la.y === lb.y && la.length === lb.length && la.vertical === lb.vertical);
  if (!line) return false;
  return b.ids.length === 1 || (a.x === b.x && a.y === b.y);
}
