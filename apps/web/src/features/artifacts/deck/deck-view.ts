/**
 * View math of the deck editor: stage zoom and the `#slide-<id>` deep link. Framework-free.
 */

/** A slide is 1920 × 1080 px. */
export const SLIDE_W = 1920;
export const SLIDE_H = 1080;
/** Fit leaves this many px between the slide and each stage edge. */
export const FIT_MARGIN = 48;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
/** The fixed zoom steps of ⌘+ and ⌘−. */
export const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
/** The percentages the zoom menu offers. */
export const ZOOM_PRESETS = [0.25, 0.5, 0.75, 1, 1.5, 2] as const;

export type Zoom = 'fit' | number;

export const clampZoom = (z: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z));

/** The scale that contains the slide in a `width` × `height` stage with `margin` on every side. */
export function fitScale(width: number, height: number, margin = FIT_MARGIN): number {
  const w = Math.max(0, width - 2 * margin);
  const h = Math.max(0, height - 2 * margin);
  if (w === 0 || h === 0) return MIN_ZOOM;
  return clampZoom(Math.min(w / SLIDE_W, h / SLIDE_H));
}

/** The scale the stage draws: the fit scale for `fit`, else the zoom itself. */
export const effectiveScale = (zoom: Zoom, fit: number) => (zoom === 'fit' ? fit : zoom);

/** ⌘+: the next step above the scale on screen now. */
export function zoomIn(zoom: Zoom, fit: number): number {
  const now = effectiveScale(zoom, fit);
  return ZOOM_STEPS.find((s) => s > now + 1e-3) ?? MAX_ZOOM;
}

/** ⌘−: the next step below the scale on screen now. */
export function zoomOut(zoom: Zoom, fit: number): number {
  const now = effectiveScale(zoom, fit);
  return [...ZOOM_STEPS].reverse().find((s) => s < now - 1e-3) ?? MIN_ZOOM;
}

/** `0.75` → `75%`. */
export const zoomLabel = (scale: number) => `${Math.round(scale * 100)}%`;

const HASH = /^#slide-([a-z0-9]{7,})$/;

/** The slide id of a `#slide-<id>` hash, else null. */
export function parseSlideHash(hash: string): string | null {
  const m = HASH.exec(hash.trim());
  return m ? m[1] : null;
}

export const slideHash = (id: string) => `#slide-${id}`;

/** A touch swipe turns the slide when it is at least this long (px). */
export const SWIPE_MIN = 48;

/**
 * The slide step of a touch swipe that moved `dx` × `dy` px: a swipe to the left shows the next
 * slide (1), to the right the previous one (-1). A short or mostly vertical move turns nothing (0).
 */
export function swipeStep(dx: number, dy: number, min = SWIPE_MIN): -1 | 0 | 1 {
  if (Math.abs(dx) < min || Math.abs(dx) < Math.abs(dy) * 1.5) return 0;
  return dx < 0 ? 1 : -1;
}
