'use client';

/**
 * Drag to reorder slides in the rail and the grid, with pointer events (mouse and pen; touch
 * keeps scrolling). A press becomes a drag after 4px. While dragging, a 2px line shows the gap,
 * the scroller scrolls near its edges and Escape cancels. A drop is one `moveSlides` call, so
 * one undo step. `useReorderFlip` animates the thumbnails to their new places.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';

import {
  dropAt,
  dropLine,
  edgeScroll,
  insideRect,
  moveBlock,
  sameDrag,
  type DropAxis,
  type DropLine,
  type DropTarget,
  type Rect,
} from './deck-selection';

const ACTIVATE_PX = 4;
/** Each reorderable item carries its slide id; the drop math measures `[data-thumb]` inside it. */
export const DRAG_ITEM_ATTR = 'data-slide-id';

export interface SlideDrag {
  ids: string[];
  /** The indicator, in the scroller's content coordinates. */
  line: DropLine | null;
  /** The pointer, in viewport coordinates (for the count chip). */
  x: number;
  y: number;
}

interface Options {
  scroller: RefObject<HTMLElement | null>;
  axis: DropAxis;
  /** The space between two thumbnails in px: the line sits in its middle. */
  spacing: number;
  enabled: boolean;
  /** The slides a drag that starts on `id` carries. */
  idsFor: (id: string) => string[];
  /** The current order, to skip a drop that changes nothing. */
  order: () => string[];
  onDrop: (ids: string[], gap: number) => void;
}

function measure(scroller: HTMLElement): { ids: string[]; rects: Rect[] } {
  const ids: string[] = [];
  const rects: Rect[] = [];
  for (const item of scroller.querySelectorAll<HTMLElement>(`[${DRAG_ITEM_ATTR}]`)) {
    const box = (item.querySelector('[data-thumb]') ?? item).getBoundingClientRect();
    ids.push(item.getAttribute(DRAG_ITEM_ATTR)!);
    rects.push({ left: box.left, top: box.top, right: box.right, bottom: box.bottom });
  }
  return { ids, rects };
}

export function useSlideDrag({ scroller, axis, spacing, enabled, idsFor, order, onDrop }: Options) {
  const [drag, setDrag] = useState<SlideDrag | null>(null);
  const opts = useRef({ idsFor, order, onDrop, axis, spacing });
  useEffect(() => {
    opts.current = { idsFor, order, onDrop, axis, spacing };
  });
  const suppressClick = useRef(false);
  const cleanup = useRef<(() => void) | null>(null);

  useEffect(() => () => cleanup.current?.(), []);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent, id: string) => {
      if (!enabled || e.button !== 0 || e.pointerType === 'touch' || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const el = scroller.current;
      if (!el) return;
      cleanup.current?.();
      // Pointer capture keeps pointermove and pointerup coming when the pointer leaves the
      // page's document (the stage is an iframe: without capture it swallows the release).
      const grip = e.currentTarget as HTMLElement;
      const pointerId = e.pointerId;
      let last: SlideDrag | null = null;
      const start = { x: e.clientX, y: e.clientY };
      let active: string[] | null = null;
      let target: DropTarget | null = null;
      let pointer = start;
      let frame = 0;

      const update = () => {
        if (!active) return;
        const { rects } = measure(el);
        const { axis: ax, spacing: sp } = opts.current;
        target = dropAt(rects, pointer.x, pointer.y, ax);
        const line = dropLine(rects, target, ax, sp);
        const box = el.getBoundingClientRect();
        // Outside the list there is no drop: no line, and a release there cancels.
        if (!insideRect(box, pointer.x, pointer.y)) target = null;
        const next: SlideDrag = {
          ids: active,
          x: pointer.x,
          y: pointer.y,
          line:
            target && line
              ? { ...line, x: line.x - box.left + el.scrollLeft, y: line.y - box.top + el.scrollTop }
              : null,
        };
        // Re-render only when the line moves (or the count chip, which follows the pointer).
        if (sameDrag(last, next)) return;
        last = next;
        setDrag(next);
      };

      // Auto-scroll: every frame while the pointer is near the top or bottom edge.
      const tick = () => {
        frame = 0;
        if (!active) return;
        const box = el.getBoundingClientRect();
        const speed = edgeScroll(pointer.y, box.top, box.bottom);
        if (speed) {
          const before = el.scrollTop;
          el.scrollTop += speed;
          if (el.scrollTop !== before) update();
          frame = requestAnimationFrame(tick);
        }
      };

      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return;
        // The button came up where no pointerup reached us: end the drag as a release.
        if (ev.buttons === 0) return finish(true);
        pointer = { x: ev.clientX, y: ev.clientY };
        if (!active) {
          if (Math.hypot(pointer.x - start.x, pointer.y - start.y) < ACTIVATE_PX) return;
          active = opts.current.idsFor(id);
          document.body.style.cursor = 'grabbing';
          window.getSelection()?.removeAllRanges();
          try {
            grip.setPointerCapture(pointerId);
          } catch {
            // The element left the DOM: the window listeners still see the pointer.
          }
        }
        ev.preventDefault();
        update();
        if (!frame) frame = requestAnimationFrame(tick);
      };

      const finish = (commit: boolean) => {
        const ids = active;
        const at = target;
        if (ids) {
          // The click after a drag must not select the slide under the pointer.
          suppressClick.current = true;
          setTimeout(() => (suppressClick.current = false), 0);
        }
        stop();
        if (!commit || !ids || !at) return;
        const before = opts.current.order();
        const after = moveBlock(before, ids, at.gap);
        if (after.every((x, i) => x === before[i])) return;
        opts.current.onDrop(ids, at.gap);
      };
      const up = (ev: PointerEvent) => {
        if (ev.pointerId === pointerId) finish(true);
      };
      const cancel = () => finish(false);
      const key = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape' || !active) return;
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      };
      const stop = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', cancel);
        window.removeEventListener('keydown', key, true);
        window.removeEventListener('blur', cancel);
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        if (active) document.body.style.cursor = '';
        if (grip.hasPointerCapture?.(pointerId)) grip.releasePointerCapture(pointerId);
        active = null;
        last = null;
        cleanup.current = null;
        setDrag(null);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', cancel);
      window.addEventListener('keydown', key, true);
      window.addEventListener('blur', cancel);
      cleanup.current = stop;
    },
    [enabled, scroller],
  );

  /** True once for the click that ends a drag: the caller ignores that click. */
  const takeClick = useCallback(() => {
    if (!suppressClick.current) return false;
    suppressClick.current = false;
    return true;
  }, []);

  return { drag, onPointerDown, takeClick };
}

// ── Reorder animation ─────────────────────────────────────────────────────────

const EASE = 'cubic-bezier(0.23, 1, 0.32, 1)';
const DURATION = 180;

/** `capture()` before a reorder by pointer (a drop, a menu move): the thumbnails then glide. */
export const ReorderFlipContext = createContext<() => void>(() => {});
export const useReorderFlipCapture = () => useContext(ReorderFlipContext);

/**
 * FLIP for the items under `container`: `capture` records each item's box; after the next
 * order change the items animate from the old box to the new with `transform` only. Keyboard
 * moves do not capture, so they jump. Nothing animates under `prefers-reduced-motion`.
 */
export function useReorderFlip(container: RefObject<HTMLElement | null>, orderKey: string) {
  const before = useRef<Map<string, DOMRect> | null>(null);

  const capture = useCallback(() => {
    const el = container.current;
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const boxes = new Map<string, DOMRect>();
    for (const item of el.querySelectorAll<HTMLElement>(`[${DRAG_ITEM_ATTR}]`))
      boxes.set(item.getAttribute(DRAG_ITEM_ATTR)!, item.getBoundingClientRect());
    before.current = boxes;
  }, [container]);

  useLayoutEffect(() => {
    const boxes = before.current;
    before.current = null;
    const el = container.current;
    if (!boxes || !el) return;
    for (const item of el.querySelectorAll<HTMLElement>(`[${DRAG_ITEM_ATTR}]`)) {
      const old = boxes.get(item.getAttribute(DRAG_ITEM_ATTR)!);
      if (!old) continue;
      const now = item.getBoundingClientRect();
      const dx = old.left - now.left;
      const dy = old.top - now.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      item.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: DURATION,
        easing: EASE,
      });
    }
  }, [orderKey, container]);

  return capture;
}
