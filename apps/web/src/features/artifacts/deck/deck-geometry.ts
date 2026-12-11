/**
 * Box math of the deck editor in slide pixels (1920 × 1080). Framework-free.
 *
 * A box is `{ x, y, w, h, rotate }`: the unrotated rectangle and a clockwise rotation in
 * degrees about its center, exactly as `setBox` writes it (`transform: rotate()`). Hit tests and
 * snapping use the rotated box's axis-aligned bounds (`aabb`).
 */
import type { ElementBox } from './deck-model';

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export const HANDLES: readonly Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** The unit direction of a handle: -1 left/top, 0 middle, 1 right/bottom. */
export const HANDLE_DIR: Record<Handle, { x: -1 | 0 | 1; y: -1 | 0 | 1 }> = {
  nw: { x: -1, y: -1 },
  n: { x: 0, y: -1 },
  ne: { x: 1, y: -1 },
  e: { x: 1, y: 0 },
  se: { x: 1, y: 1 },
  s: { x: 0, y: 1 },
  sw: { x: -1, y: 1 },
  w: { x: -1, y: 0 },
};

export const MIN_SIZE = 1;
/** Screen px from a selection frame's top edge to its rotate handle's center line. */
export const ROTATE_GAP = 24;

const RAD = Math.PI / 180;

export const boxCenter = (b: Rect): Point => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** `p` turned `deg` clockwise (screen axes: y down) about `c`. */
export function rotatePoint(p: Point, c: Point, deg: number): Point {
  if (!deg) return { x: p.x, y: p.y };
  const cos = Math.cos(deg * RAD);
  const sin = Math.sin(deg * RAD);
  const dx = p.x - c.x;
  const dy = p.y - c.y;
  return { x: c.x + dx * cos - dy * sin, y: c.y + dx * sin + dy * cos };
}

/** The axis-aligned bounds of a rotated box. */
export function aabb(box: ElementBox): Rect {
  if (!box.rotate || box.rotate % 360 === 0) return { x: box.x, y: box.y, w: box.w, h: box.h };
  const cos = Math.abs(Math.cos(box.rotate * RAD));
  const sin = Math.abs(Math.sin(box.rotate * RAD));
  const w = box.w * cos + box.h * sin;
  const h = box.w * sin + box.h * cos;
  const c = boxCenter(box);
  return { x: c.x - w / 2, y: c.y - h / 2, w, h };
}

export function unionRects(rects: readonly Rect[]): Rect | null {
  if (!rects.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** True when the rects share area (touching edges do not count). */
export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** The rect between two corners, dragged in any direction (a marquee). */
export function rectFromPoints(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

/** A screen point to slide pixels: `origin` is the slide's top-left on screen. */
export const toSlide = (p: Point, origin: Point, scale: number): Point => ({
  x: (p.x - origin.x) / scale,
  y: (p.y - origin.y) / scale,
});

export const toScreen = (p: Point, origin: Point, scale: number): Point => ({
  x: origin.x + p.x * scale,
  y: origin.y + p.y * scale,
});

/** ⇧ while moving: keep only the axis that moved more. */
export function constrainAxis(dx: number, dy: number): { dx: number; dy: number } {
  return Math.abs(dx) >= Math.abs(dy) ? { dx, dy: 0 } : { dx: 0, dy };
}

export interface ResizeOptions {
  /** Keep the width : height ratio. */
  aspect?: boolean;
  /** Resize about the center (⌥). */
  center?: boolean;
}

/**
 * Resize `start` by dragging `handle` by (`dx`, `dy`) slide pixels. A rotated box resizes in its
 * own frame; the opposite handle (or the center with `center`) keeps its place on the slide.
 */
export function resizeBox(
  start: ElementBox,
  handle: Handle,
  dx: number,
  dy: number,
  { aspect = false, center = false }: ResizeOptions = {},
): ElementBox {
  const dir = HANDLE_DIR[handle];
  const cos = Math.cos(start.rotate * RAD);
  const sin = Math.sin(start.rotate * RAD);
  // The pointer move in the box's own (unrotated) frame.
  const lx = dx * cos + dy * sin;
  const ly = -dx * sin + dy * cos;
  const k = center ? 2 : 1;
  let w = start.w + dir.x * lx * k;
  let h = start.h + dir.y * ly * k;
  if (aspect && start.w > 0 && start.h > 0) {
    const ratio = start.w / start.h;
    if (dir.x && dir.y) {
      if (Math.abs(w / start.w) >= Math.abs(h / start.h)) h = w / ratio;
      else w = h * ratio;
    } else if (dir.x) h = w / ratio;
    else w = h * ratio;
  }
  w = Math.max(MIN_SIZE, w);
  h = Math.max(MIN_SIZE, h);
  const c = boxCenter(start);
  let nc = c;
  if (!center) {
    // The anchor (the opposite side) stays put: the center moves by half the growth along the handle.
    const ox = (dir.x * (w - start.w)) / 2;
    const oy = (dir.y * (h - start.h)) / 2;
    nc = { x: c.x + ox * cos - oy * sin, y: c.y + ox * sin + oy * cos };
  }
  return { x: nc.x - w / 2, y: nc.y - h / 2, w, h, rotate: start.rotate };
}

/**
 * Map every box from the `from` bounds into the `to` bounds (a multi-selection resize): centers
 * scale with the bounds; an unrotated box scales per axis, a rotated one uniformly (its shape kept).
 */
export function resizeBoxes(starts: readonly ElementBox[], from: Rect, to: Rect): ElementBox[] {
  const sx = from.w > 0 ? to.w / from.w : 1;
  const sy = from.h > 0 ? to.h / from.h : 1;
  // A rotated member cannot stretch along the slide axes without shearing: it scales uniformly.
  const uniform = Math.sqrt(sx * sy);
  return starts.map((b) => {
    const c = boxCenter(b);
    const turned = b.rotate % 180 !== 0;
    const w = Math.max(MIN_SIZE, b.w * (turned ? uniform : sx));
    const h = Math.max(MIN_SIZE, b.h * (turned ? uniform : sy));
    const nx = to.x + (c.x - from.x) * sx;
    const ny = to.y + (c.y - from.y) * sy;
    return { x: nx - w / 2, y: ny - h / 2, w, h, rotate: b.rotate };
  });
}

/** Resize a plain rect (a multi-selection's bounds) by a handle: `resizeBox` at 0deg. */
export function resizeRect(
  start: Rect,
  handle: Handle,
  dx: number,
  dy: number,
  options?: ResizeOptions,
): Rect {
  const b = resizeBox({ ...start, rotate: 0 }, handle, dx, dy, options);
  return { x: b.x, y: b.y, w: b.w, h: b.h };
}

/** The direction from `c` to `p` in degrees: 0 straight up, clockwise positive, (-180, 180]. */
export function angleAt(c: Point, p: Point): number {
  return Math.atan2(p.x - c.x, -(p.y - c.y)) / RAD;
}

export function normalizeDeg(deg: number): number {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d === 0 ? 0 : d;
}

export const snapAngle = (deg: number, step = 15) =>
  normalizeDeg(Math.round(deg / step) * step) || 0;

/** Turn every box `delta` degrees about `c`: each center moves on the circle, each box turns. */
export function rotateBoxes(starts: readonly ElementBox[], c: Point, delta: number): ElementBox[] {
  return starts.map((b) => {
    const nc = rotatePoint(boxCenter(b), c, delta);
    return {
      x: nc.x - b.w / 2,
      y: nc.y - b.h / 2,
      w: b.w,
      h: b.h,
      rotate: normalizeDeg(b.rotate + delta),
    };
  });
}

/** The rotation of a computed `transform` (`none` or `matrix(a, b, c, d, e, f)`), in degrees. */
export function rotationOfMatrix(transform: string): number {
  const m = /^matrix\(([^)]+)\)$/.exec(transform.trim());
  if (!m) return 0;
  const [a, b] = m[1].split(',').map(Number);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const deg = Math.round((Math.atan2(b, a) / RAD) * 1000) / 1000;
  return normalizeDeg(deg);
}

/** The CSS cursor of a handle on a box rotated `deg`: the nearest of the four resize cursors. */
export function handleCursor(handle: Handle, deg: number): string {
  const base: Record<Handle, number> = {
    n: 0,
    ne: 45,
    e: 90,
    se: 135,
    s: 180,
    sw: 225,
    w: 270,
    nw: 315,
  };
  const a = (((base[handle] + deg) % 180) + 180) % 180;
  const step = Math.round(a / 45) % 4;
  return ['ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize'][step];
}

/**
 * The element a click selects, from the `data-el` chain under the pointer (deepest first):
 * - `deep` (⌘): the deepest element;
 * - a selected element in the chain with a child under the pointer: that child (into a group);
 * - an element at the level of the selection (a sibling of a selected element): that one;
 * - else the outermost element.
 */
export function pickElement(
  chain: readonly string[],
  parentOf: (id: string) => string | null,
  selected: readonly string[],
  deep: boolean,
): string | null {
  if (!chain.length) return null;
  if (deep) return chain[0];
  for (let i = chain.length - 1; i > 0; i--) if (selected.includes(chain[i])) return chain[i - 1];
  const levels = new Set(selected.map((id) => parentOf(id)));
  for (const id of chain) {
    const parent = parentOf(id);
    if (parent !== null && levels.has(parent)) return id;
  }
  return chain[chain.length - 1];
}
