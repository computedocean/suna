'use client';

/**
 * Selection and direct manipulation on the stage. The overlay lies over the slide (same scale
 * as the stage iframe) and takes every pointer event; the iframe stays `pointer-events:none`.
 * Hit tests read the iframe's `elementsFromPoint`.
 *
 * Nothing here re-renders per pointer move: the outlines, handles, guides and chip are moved
 * through refs in one `requestAnimationFrame` paint, and a drag previews by patching the
 * element's inline style in the stage document. Pointer up commits once (`setElementBoxes`,
 * one undo step); Esc puts the inline styles back exactly.
 */

import { cn } from '@kortix/ui';
import { ContextMenu, ContextMenuTrigger } from '@kortix/ui/context-menu';
import { errorToast } from '@kortix/ui/toast';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { useShallow } from 'zustand/react/shallow';

import { useTranslations } from '@/i18n/use-translations';

import { decodeElements, encodeElements } from './deck-clipboard';
import { useDeck, useDeckStore } from './deck-context';
import { ElementContextMenu, type ElementActions } from './deck-context-menu';
import { cellOf, tableEdit, type Cell } from './deck-insert';
import { useDeckInsert } from './deck-insert-bar';
import { ACCEPT } from './deck-assets';
import {
  aabb,
  angleAt,
  boxCenter,
  constrainAxis,
  HANDLE_DIR,
  handleCursor,
  HANDLES,
  intersects,
  normalizeDeg,
  pickElement,
  rectFromPoints,
  resizeBox,
  resizeBoxes,
  resizeRect,
  ROTATE_GAP,
  rotateBoxes,
  snapAngle,
  toSlide,
  unionRects,
  type Handle,
  type Point,
  type Rect,
} from './deck-geometry';
import {
  duplicateElements as duplicateElementsOp,
  elementKind,
  placedMarkup,
  setBoxes as setBoxesOp,
  type BoxEntry,
  type ElementBox,
  type ReorderDirection,
  type StylePatch,
} from './deck-model';
import {
  distances,
  snapMove,
  snapResize,
  snapTargets,
  type Guide,
  type Measure,
  type SnapTargets,
  type Spacing,
} from './deck-snap';
import {
  containingBlock,
  detachStyle,
  frameOf,
  hitChain,
  isSelectable,
  levelElements,
  marginOf,
  measureBox,
  needsDetach,
  parentElId,
  previewBox,
  restoreStyle,
  stageElement,
  stageSlide,
  toLocal,
  topLevelElements,
  unclampStyle,
  type Frame,
} from './deck-stage-dom';
import { overflows } from './deck-text-edit';
import { SLIDE_H, SLIDE_W } from './deck-view';

/**
 * The inline style a gesture writes with the box: the detach style, and on a resize no size cap
 * (a moved element keeps the layout's measure, `max-width` included).
 */
function gestureStyle(el: Element, detach: boolean, resize: boolean): StylePatch | undefined {
  const patch = { ...(detach ? detachStyle(el) : {}), ...(resize ? unclampStyle(el) : {}) };
  return Object.keys(patch).length ? patch : undefined;
}

/** Screen px a press must travel before it becomes a drag. */
const DRAG_THRESHOLD = 3;
/** Screen px within which edges and centers snap. */
const SNAP_PX = 6;
/** The rotation handle sits this many screen px above the top center. */
const HANDLE = 8;
const GUIDE = '#ff2bd6';
const NUDGE_OFFSET = 16;

/** One element a drag moves, as it was when the drag started. */
interface Target {
  id: string;
  el: HTMLElement;
  /** Slide box at the start. */
  start: ElementBox;
  /** The inline style to restore on Esc. */
  style: string | null;
  /** In flow at the start: the commit places it absolute (`detach`). */
  detach: boolean;
  extra?: StylePatch;
  margin: { x: number; y: number };
  frame: Frame;
  /** A rider: an absolute child of a detached target, re-based on that target's new box. */
  owner?: number;
}

type Mods = { shift: boolean; alt: boolean; meta: boolean };

type Drag =
  | {
      kind: 'press';
      pointerId: number;
      start: Point;
      clicked: string | null;
      wasSelected: boolean;
      /** ⇧ on a selected element: it leaves the selection on release, unless the press drags. */
      toggleOff: boolean;
    }
  | { kind: 'marquee'; pointerId: number; start: Point; base: string[]; active: boolean }
  | {
      kind: 'move' | 'resize' | 'rotate';
      pointerId: number;
      start: Point;
      handle?: Handle;
      ids: string[];
      targets: Target[];
      bounds: Rect;
      snap: SnapTargets;
      /** ⌥ at the start of a move: the commit duplicates. */
      duplicate: boolean;
      clones: Element[];
      angle0: number;
      aspectDefault: boolean;
    };

interface Live {
  /** Slide boxes of the targets; none for a marquee. */
  boxes?: ElementBox[];
  /** The selection frame while rotating a multi-selection. */
  frame?: ElementBox;
  guides: Guide[];
  spacing: Spacing[];
  measures: Measure[];
  chip: string | null;
  marquee?: Rect;
}

type Clip = { slide: string | null; elements: string[] };

/** Elements edited in place: text, and a table (cell by cell). */
const isEditable = (el: Element) => {
  const kind = elementKind(el);
  return kind === 'text' || kind === 'table';
};

interface OverlayActions extends ElementActions {
  nudge(dx: number, dy: number): void;
  /** Paste decoded elements (+16 px per repeat, or in place). */
  pasteData(data: Clip | null, inPlace: boolean): void;
}

/** Elements copied in this tab: the paste fallback when the async clipboard is refused. */
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/** Deep select: ⌘ on macOS (Ctrl-click is the context menu there), Ctrl elsewhere. */
const deepKey = (e: { metaKey: boolean; ctrlKey: boolean }) =>
  IS_MAC ? e.metaKey : e.ctrlKey || e.metaKey;

let memoryClip: { slide: string | null; elements: string[] } | null = null;

export function DeckOverlay({
  frame,
  scale,
  loaded,
  paintRef,
}: {
  frame: RefObject<HTMLIFrameElement | null>;
  scale: number;
  loaded: boolean;
  /** The stage calls this after it patched the stage document. */
  paintRef: MutableRefObject<(() => void) | null>;
}) {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const editable = useDeck((s) => s.editable);
  const commentMode = useDeck((s) => s.commentMode);

  const root = useRef<HTMLDivElement>(null);
  const hoverRef = useRef<HTMLDivElement>(null);
  const outlinesRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const guidesRef = useRef<HTMLDivElement>(null);
  const marqueeRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLDivElement>(null);
  const overflowRef = useRef<HTMLDivElement>(null);

  const scaleRef = useRef(scale);
  const drag = useRef<Drag | null>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const live = useRef<Live | null>(null);
  const mods = useRef<Mods>({ shift: false, alt: false, meta: false });
  const lastPointer = useRef<Point | null>(null);
  const raf = useRef(0);
  const hoverRaf = useRef(0);
  const pasteCount = useRef(new Map<string, number>());

  const labels = useRef({ kind: (k: string) => k, many: (n: number) => String(n) });
  useEffect(() => {
    labels.current = {
      kind: (k: string) => t(`elementKind.${k}`),
      many: (n: number) => t('elementsSelected', { n }),
    };
  });

  const doc = () => frame.current?.contentDocument ?? null;
  /** The table cell under the last right-click: the table menu's row and column edits act there. */
  const menuCell = useRef<Cell | null>(null);
  const cellAtPoint = (p: Point): Cell | null => {
    const d = doc();
    for (const hit of d?.elementsFromPoint(p.x, p.y) ?? []) {
      const cell = hit.closest('td, th');
      if (cell) return cellOf(cell);
    }
    return null;
  };
  const slideOf = useCallback(() => {
    const d = frame.current?.contentDocument;
    return d ? stageSlide(d, store.getState().currentSlideId) : null;
  }, [frame, store]);

  // ── Paint ────────────────────────────────────────────────────────────────
  const paint = useCallback(() => {
    raf.current = 0;
    const s = store.getState();
    const slide = slideOf();
    const k = scaleRef.current;
    const L = live.current;
    const placeBox = (node: HTMLElement | null, box: ElementBox | null) => {
      if (!node) return;
      if (!box) {
        node.style.display = 'none';
        return;
      }
      const x = Math.round(box.x * k);
      const y = Math.round(box.y * k);
      node.style.display = 'block';
      node.style.left = `${x}px`;
      node.style.top = `${y}px`;
      node.style.width = `${Math.round((box.x + box.w) * k) - x}px`;
      node.style.height = `${Math.round((box.y + box.h) * k) - y}px`;
      node.style.transform = box.rotate ? `rotate(${box.rotate}deg)` : '';
    };

    const ids = s.selection.elements;
    // The selection, readable from outside (tests, the comment layer).
    if (root.current) root.current.dataset.selected = ids.join(' ');
    const boxes =
      L?.boxes ??
      (slide
        ? ids
            .map((id) => stageElement(slide, id))
            .filter((el): el is HTMLElement => !!el)
            .map((el) => measureBox(el, slide))
        : []);
    const active = drag.current && drag.current.kind !== 'press' && drag.current.kind !== 'marquee';

    // Hover: never on a selected element, never mid-drag.
    const hoverEl =
      slide && s.hoverId && !active && !ids.includes(s.hoverId)
        ? stageElement(slide, s.hoverId)
        : null;
    placeBox(hoverRef.current, hoverEl && slide ? measureBox(hoverEl, slide) : null);

    // One thin outline per element of a multi-selection.
    const outlines = outlinesRef.current;
    if (outlines) {
      const want = boxes.length > 1 ? boxes : [];
      while (outlines.children.length > want.length) outlines.lastChild!.remove();
      while (outlines.children.length < want.length) {
        const n = document.createElement('div');
        n.className = 'absolute origin-center outline outline-1 outline-ring';
        outlines.appendChild(n);
      }
      want.forEach((b, i) => placeBox(outlines.children[i] as HTMLElement, b));
    }

    // The frame: one box rotated with its element, or the bounds of several.
    let frameBox: ElementBox | null = null;
    if (L?.frame) frameBox = L.frame;
    else if (boxes.length === 1) frameBox = boxes[0];
    else if (boxes.length > 1) frameBox = { ...unionRects(boxes.map(aabb))!, rotate: 0 };
    placeBox(frameRef.current, frameBox);
    const fr = frameRef.current;
    if (fr && frameBox) {
      const w = parseFloat(fr.style.width);
      const h = parseFloat(fr.style.height);
      const showHandles = s.editable && !s.editingId && (!active || drag.current?.kind !== 'move');
      for (const node of fr.querySelectorAll<HTMLElement>('[data-handle]')) {
        const name = node.dataset.handle as Handle | 'rotate';
        node.style.display = showHandles ? 'block' : 'none';
        if (name === 'rotate') {
          node.style.left = `${Math.round(w / 2) - 5}px`;
          node.style.top = `${-ROTATE_GAP - 5}px`;
          continue;
        }
        const d = HANDLE_DIR[name];
        node.style.left = `${Math.round(((d.x + 1) / 2) * w) - HANDLE / 2}px`;
        node.style.top = `${Math.round(((d.y + 1) / 2) * h) - HANDLE / 2}px`;
        node.style.cursor = handleCursor(name, frameBox.rotate);
      }
      const stem = fr.querySelector<HTMLElement>('[data-stem]');
      if (stem) {
        stem.style.display = showHandles ? 'block' : 'none';
        stem.style.left = `${Math.round(w / 2)}px`;
      }
    }

    // Chip: the kind (or count), or the live values of a drag.
    const chip = chipRef.current;
    if (chip) {
      let text = L?.chip ?? null;
      if (text === null && ids.length === 1) {
        const el = s.deck.element(ids[0]);
        text = el ? labels.current.kind(elementKind(el)) : null;
      } else if (text === null && ids.length > 1) text = labels.current.many(ids.length);
      // Screen readers hear the selection, not the live numbers of a drag.
      const said = L
        ? (liveRef.current?.textContent ?? '')
        : frameBox && !s.editingId
          ? (text ?? '')
          : '';
      if (liveRef.current && liveRef.current.textContent !== said)
        liveRef.current.textContent = said;
      if (!frameBox || !text || s.editingId) chip.style.display = 'none';
      else {
        const r = aabb(frameBox);
        chip.style.display = 'block';
        chip.textContent = text;
        chip.style.left = `${Math.round((r.x + r.w / 2) * k)}px`;
        chip.style.top = `${Math.round((r.y + r.h) * k) + 8}px`;
      }
    }

    // Marquee.
    placeBox(marqueeRef.current, L?.marquee ? { ...L.marquee, rotate: 0 } : null);

    // Editing text: the element's box is a hole in the overlay and the frame takes the pointer
    // there (caret, drag-select, double-click a word). A press anywhere else ends the edit.
    const editingEl = s.editingId && slide ? stageElement(slide, s.editingId) : null;
    const rootEl = root.current;
    if (rootEl) {
      if (editingEl && slide) {
        const b = measureBox(editingEl, slide);
        const W = rootEl.clientWidth;
        const H = rootEl.clientHeight;
        const rad = (b.rotate * Math.PI) / 180;
        const cx = (b.x + b.w / 2) * k;
        const cy = (b.y + b.h / 2) * k;
        const corners = [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ].map(([sx, sy]) => {
          const dx = (sx * b.w * k) / 2;
          const dy = (sy * b.h * k) / 2;
          const x = cx + dx * Math.cos(rad) - dy * Math.sin(rad);
          const y = cy + dx * Math.sin(rad) + dy * Math.cos(rad);
          return `${x.toFixed(1)}px ${y.toFixed(1)}px`;
        });
        rootEl.style.clipPath = `polygon(evenodd, 0 0, ${W}px 0, ${W}px ${H}px, 0 ${H}px, 0 0, ${corners.join(', ')}, ${corners[0]})`;
      } else if (rootEl.style.clipPath) rootEl.style.clipPath = '';
    }
    const iframe = frame.current;
    if (iframe) iframe.style.pointerEvents = editingEl ? 'auto' : '';

    // A text element whose content is larger than its box: a warning dot at its corner.
    const dot = overflowRef.current;
    if (dot) {
      const one = !L && ids.length === 1 && frameBox && slide ? stageElement(slide, ids[0]) : null;
      const model = one ? s.deck.element(ids[0]) : null;
      if (one && frameBox && model && elementKind(model) === 'text' && overflows(one)) {
        const r = aabb(frameBox);
        dot.style.display = 'block';
        dot.style.left = `${Math.round((r.x + r.w) * k) + 6}px`;
        dot.style.top = `${Math.round((r.y + r.h) * k) + 6}px`;
      } else dot.style.display = 'none';
    }

    // Guides, equal-spacing marks and distances.
    const g = guidesRef.current;
    if (g) {
      g.textContent = '';
      const line = (x: number, y: number, w: number, h: number) => {
        const n = document.createElement('div');
        n.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${w}px;height:${h}px;background:${GUIDE}`;
        g.appendChild(n);
      };
      /** A value label: centered on (x, y), or starting at x beside a vertical segment. */
      const label = (x: number, y: number, text: string, beside = false) => {
        const n = document.createElement('div');
        n.className = `absolute ${beside ? '' : '-translate-x-1/2 '}-translate-y-1/2 rounded-sm px-1 text-[11px] leading-4 font-medium whitespace-nowrap text-white tabular-nums`;
        n.style.cssText += `left:${x}px;top:${y}px;background:${GUIDE}`;
        n.textContent = text;
        g.appendChild(n);
      };
      const px = (v: number) => Math.round(v * k);
      for (const gd of L?.guides ?? []) {
        if (gd.axis === 'x') line(px(gd.pos), px(gd.from), 1, px(gd.to) - px(gd.from));
        else line(px(gd.from), px(gd.pos), px(gd.to) - px(gd.from), 1);
      }
      const segment = (axis: 'x' | 'y', from: number, to: number, at: number, text: string) => {
        if (axis === 'x') {
          line(px(from), px(at), px(to) - px(from), 1);
          line(px(from), px(at) - 3, 1, 7);
          line(px(to) - 1, px(at) - 3, 1, 7);
          label((px(from) + px(to)) / 2, px(at) - 9, text);
        } else {
          line(px(at), px(from), 1, px(to) - px(from));
          line(px(at) - 3, px(from), 7, 1);
          line(px(at) - 3, px(to) - 1, 7, 1);
          label(px(at) + 6, (px(from) + px(to)) / 2, text, true);
        }
      };
      for (const sp of L?.spacing ?? []) {
        for (const gap of sp.gaps)
          segment(sp.axis, gap.from, gap.to, gap.at, String(Math.round(gap.to - gap.from)));
      }
      for (const m of L?.measures ?? []) segment(m.axis, m.from, m.to, m.at, String(m.value));
    }
  }, [store, slideOf, frame]);

  const schedule = useCallback(() => {
    if (!raf.current) raf.current = requestAnimationFrame(paint);
  }, [paint]);

  useEffect(() => {
    scaleRef.current = scale;
    schedule();
  }, [scale, schedule]);

  useEffect(() => {
    paintRef.current = paint;
    return () => {
      if (paintRef.current === paint) paintRef.current = null;
    };
  }, [paint, paintRef]);

  // Repaint on store changes that move outlines (selection, hover, edits, slide).
  useEffect(
    () =>
      store.subscribe((s, prev) => {
        if (
          s.selection.elements !== prev.selection.elements ||
          s.hoverId !== prev.hoverId ||
          s.editingId !== prev.editingId ||
          s.currentSlideId !== prev.currentSlideId ||
          s.html !== prev.html
        )
          schedule();
      }),
    [store, schedule],
  );

  // A right-click in a table being edited lands in the frame (the edited element takes the
  // pointer): the stage's menu opens there instead of the browser's, at that cell.
  const editingId = useDeck((s) => s.editingId);
  useEffect(() => {
    const d = loaded ? frame.current?.contentDocument : null;
    if (!d || !editingId) return;
    const onMenu = (e: MouseEvent) => {
      const target = e.target as Element | null;
      const table = target?.closest?.('table[data-el]');
      const iframe = frame.current;
      if (!table || table.getAttribute('data-el') !== editingId || !iframe || !root.current) return;
      e.preventDefault();
      const cell = target!.closest('td, th');
      menuCell.current = cell ? cellOf(cell) : null;
      const r = iframe.getBoundingClientRect();
      const k = scaleRef.current;
      root.current.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: r.left + e.clientX * k,
          clientY: r.top + e.clientY * k,
        }),
      );
    };
    d.addEventListener('contextmenu', onMenu);
    return () => d.removeEventListener('contextmenu', onMenu);
  }, [loaded, frame, editingId]);

  // Images and fonts that finish loading move the layout under the outlines.
  useEffect(() => {
    const d = loaded ? frame.current?.contentDocument : null;
    if (!d) return;
    d.addEventListener('load', schedule, true);
    d.fonts?.addEventListener?.('loadingdone', schedule);
    schedule();
    return () => {
      d.removeEventListener('load', schedule, true);
      d.fonts?.removeEventListener?.('loadingdone', schedule);
    };
  }, [loaded, frame, schedule]);

  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      cancelAnimationFrame(hoverRaf.current);
      // A gesture cut short by unmount must not keep undo and redo blocked.
      store.getState().setGesture(false);
    },
    [store],
  );

  // ── Geometry helpers ─────────────────────────────────────────────────────
  const slidePoint = (e: { clientX: number; clientY: number }): Point => {
    const r = root.current!.getBoundingClientRect();
    return toSlide({ x: e.clientX, y: e.clientY }, { x: r.left, y: r.top }, scaleRef.current);
  };

  /**
   * React events bubble through portals: a press or key in the context menu reaches these
   * handlers too. Only events from the overlay's own DOM count.
   */
  const own = (e: { target: EventTarget | null }) =>
    !!root.current && e.target instanceof Node && root.current.contains(e.target);

  const parentLookup = (slide: Element) => (id: string) => {
    const el = stageElement(slide, id);
    return el ? parentElId(el, slide) : null;
  };

  const pick = (slide: Element, p: Point, deep: boolean): string | null => {
    const d = doc();
    if (!d) return null;
    const chain = hitChain(d, slide, p.x, p.y);
    return pickElement(chain, parentLookup(slide), store.getState().selection.elements, deep);
  };

  /** The selection's targets for a drag, with riders, and the snap candidates around them. */
  const buildTargets = (slide: HTMLElement, ids: string[], resize = false) => {
    const targets: Target[] = [];
    // A selected element inside another selected one moves with it.
    const els = ids
      .map((id) => stageElement(slide, id))
      .filter((el): el is HTMLElement => !!el)
      .filter((el, _, all) => !all.some((o) => o !== el && o.contains(el)));
    for (const el of els) {
      const detach = needsDetach(el);
      const index = targets.length;
      targets.push({
        id: el.getAttribute('data-el')!,
        el,
        start: measureBox(el, slide),
        style: el.getAttribute('style'),
        detach,
        extra: gestureStyle(el, detach, resize),
        margin: detach ? { x: 0, y: 0 } : marginOf(el),
        frame: frameOf(containingBlock(el, slide), slide),
      });
      if (!detach) continue;
      // Absolute children placed against an ancestor outside `el` would re-anchor to `el`.
      for (const child of el.querySelectorAll<HTMLElement>('[data-el]')) {
        if (!isSelectable(child, slide) || needsDetach(child)) continue;
        const cb = containingBlock(child, slide);
        if (cb === el || el.contains(cb)) continue;
        targets.push({
          id: child.getAttribute('data-el')!,
          el: child,
          start: measureBox(child, slide),
          style: child.getAttribute('style'),
          detach: false,
          margin: marginOf(child),
          frame: frameOf(cb, slide),
          owner: index,
        });
      }
    }
    const moving = targets.filter((x) => x.owner === undefined).map((x) => x.el);
    const others = [...slide.querySelectorAll<HTMLElement>('[data-el]')]
      .filter((el) => isSelectable(el, slide))
      .filter((el) => !moving.some((m) => m === el || m.contains(el) || el.contains(m)))
      .map((el) => aabb(measureBox(el, slide)))
      .filter((r) => r.w > 0 && r.h > 0);
    const main = targets.filter((x) => x.owner === undefined);
    const bounds = unionRects(main.map((x) => aabb(x.start))) ?? { x: 0, y: 0, w: 0, h: 0 };
    return { targets, bounds, snap: snapTargets({ w: SLIDE_W, h: SLIDE_H }, others) };
  };

  /** The box `setBox` writes for a target whose slide box is `box`. */
  const localBox = (
    target: Target,
    box: ElementBox,
    boxes: ElementBox[],
    targets: Target[],
  ): ElementBox => {
    let frame = target.frame;
    if (target.owner !== undefined) {
      const owner = targets[target.owner];
      frame = {
        box: boxes[target.owner],
        inset: { x: owner.el.clientLeft, y: owner.el.clientTop },
      };
    }
    const local = toLocal(box, frame);
    const r = (v: number) => Math.round(v * 100) / 100;
    return {
      x: r(local.x - target.margin.x),
      y: r(local.y - target.margin.y),
      w: r(local.w),
      h: r(local.h),
      rotate: r(normalizeDeg(local.rotate)),
    };
  };

  const entriesFor = (
    targets: Target[],
    boxes: ElementBox[],
    idOf = (t: Target) => t.id,
  ): BoxEntry[] =>
    targets.map((target, i) => ({
      id: idOf(target),
      box: localBox(target, boxes[i], boxes, targets),
      style: target.extra,
    }));

  // ── Live drag ────────────────────────────────────────────────────────────
  const compute = (p: Point) => {
    const d = drag.current;
    if (!d || d.kind === 'press') return;
    const { shift, alt, meta } = mods.current;
    if (d.kind === 'marquee') {
      const rect = rectFromPoints(d.start, p);
      const slide = slideOf();
      const hit = slide
        ? topLevelElements(slide)
            .filter((el) => intersects(aabb(measureBox(el, slide)), rect))
            .map((el) => el.getAttribute('data-el')!)
        : [];
      const next = [...d.base, ...hit.filter((id) => !d.base.includes(id))];
      store.getState().selectElements(next);
      live.current = { guides: [], spacing: [], measures: [], chip: null, marquee: rect };
      return;
    }
    const k = scaleRef.current;
    const threshold = SNAP_PX / k;
    let dx = p.x - d.start.x;
    let dy = p.y - d.start.y;
    const starts = d.targets.map((x) => x.start);
    const main = d.targets.map((x) => x.owner === undefined);
    const next: Live & { boxes: ElementBox[] } = {
      boxes: [],
      guides: [],
      spacing: [],
      measures: [],
      chip: null,
    };
    if (d.kind === 'move') {
      if (shift) ({ dx, dy } = constrainAxis(dx, dy));
      const moved = { ...d.bounds, x: d.bounds.x + dx, y: d.bounds.y + dy };
      if (!meta) {
        const snap = snapMove(moved, d.snap, threshold);
        const keepX = !shift || dx !== 0;
        const keepY = !shift || dy !== 0;
        if (keepX) dx += snap.dx;
        if (keepY) dy += snap.dy;
        next.guides = snap.guides.filter((g) => (g.axis === 'x' ? keepX : keepY));
        next.spacing = snap.spacing.filter((sp) => (sp.axis === 'x' ? keepX : keepY));
      }
      dx = Math.round(d.bounds.x + dx) - d.bounds.x;
      dy = Math.round(d.bounds.y + dy) - d.bounds.y;
      next.boxes = starts.map((b) => ({ ...b, x: b.x + dx, y: b.y + dy }));
      const b = { ...d.bounds, x: d.bounds.x + dx, y: d.bounds.y + dy };
      if (alt) next.measures = distances(b, d.snap);
      next.chip = `${Math.round(b.x)}, ${Math.round(b.y)}`;
    } else if (d.kind === 'resize') {
      const handle = d.handle!;
      const aspect = shift !== d.aspectDefault;
      const center = alt;
      const single = main.filter(Boolean).length === 1 && d.ids.length === 1;
      const own = starts[0];
      if (single && own.rotate % 360 !== 0) {
        const b = resizeBox(own, handle, dx, dy, { aspect, center });
        next.boxes = starts.map((s0, i) => (i === 0 ? b : s0));
      } else {
        let rect = resizeRect(d.bounds, handle, dx, dy, { aspect, center });
        if (!aspect && !center && !meta) {
          const dir = HANDLE_DIR[handle];
          const snapped = snapResize(
            rect,
            { left: dir.x < 0, right: dir.x > 0, top: dir.y < 0, bottom: dir.y > 0 },
            d.snap,
            threshold,
          );
          rect = snapped.rect;
          next.guides = snapped.guides;
        }
        const x0 = Math.round(rect.x);
        const y0 = Math.round(rect.y);
        rect = {
          x: x0,
          y: y0,
          w: Math.max(1, Math.round(rect.x + rect.w) - x0),
          h: Math.max(1, Math.round(rect.y + rect.h) - y0),
        };
        const mainStarts = starts.filter((_, i) => main[i]);
        const mapped = single ? [{ ...rect, rotate: 0 }] : resizeBoxes(mainStarts, d.bounds, rect);
        let j = 0;
        next.boxes = starts.map((s0, i) => (main[i] ? mapped[j++] : s0));
      }
      const shown = single
        ? next.boxes[0]
        : unionRects(next.boxes.filter((_, i) => main[i]).map(aabb))!;
      next.chip = `${Math.round(shown.w)} × ${Math.round(shown.h)}`;
    } else {
      const single = d.ids.length === 1;
      const c = single ? boxCenter(starts[0]) : boxCenter(d.bounds);
      const turned = angleAt(c, p) - d.angle0;
      let delta: number;
      let shown: number;
      if (single) {
        let r = normalizeDeg(starts[0].rotate + turned);
        r = shift ? snapAngle(r) : Math.round(r * 10) / 10;
        delta = r - starts[0].rotate;
        shown = r;
      } else {
        delta = shift ? snapAngle(turned) : Math.round(turned * 10) / 10;
        shown = normalizeDeg(delta);
      }
      next.boxes = rotateBoxes(starts, c, delta);
      if (!single) next.frame = { ...d.bounds, rotate: normalizeDeg(delta) };
      next.chip = `${Math.round(shown)}°`;
    }
    live.current = next;
    // Preview: the stage element's inline style, as the commit will write it.
    d.targets.forEach((target, i) => {
      const local = localBox(target, next.boxes[i], next.boxes, d.targets);
      previewBox(target.el, local, target.extra);
    });
  };

  const onFrame = () => {
    raf.current = 0;
    if (lastPointer.current) compute(lastPointer.current);
    paint();
  };
  const scheduleDrag = () => {
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(onFrame);
  };

  const endDrag = (pointerId?: number) => {
    const el = root.current;
    if (el && pointerId !== undefined && el.hasPointerCapture?.(pointerId))
      el.releasePointerCapture(pointerId);
    drag.current = null;
    live.current = null;
    lastPointer.current = null;
    store.getState().setGesture(false);
    window.removeEventListener('keydown', onModKey, true);
    window.removeEventListener('keyup', onModKey, true);
    schedule();
  };

  const restoreAll = (d: Extract<Drag, { targets: Target[] }>) => {
    for (const target of d.targets) restoreStyle(target.el, target.style);
    for (const clone of d.clones) clone.remove();
  };

  /** Esc mid-drag: every patched style back as it was, nothing committed. */
  const cancelDrag = () => {
    const d = drag.current;
    if (!d) return false;
    if (d.kind === 'move' || d.kind === 'resize' || d.kind === 'rotate') restoreAll(d);
    if (d.kind === 'marquee') store.getState().selectElements(d.base);
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
    endDrag(d.pointerId);
    return true;
  };

  function onModKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && e.type === 'keydown') {
      e.preventDefault();
      e.stopPropagation();
      cancelDrag();
      return;
    }
    mods.current = { shift: e.shiftKey, alt: e.altKey, meta: deepKey(e) };
    if (drag.current && lastPointer.current) scheduleDrag();
  }

  const commit = () => {
    const d = drag.current;
    if (!d || (d.kind !== 'move' && d.kind !== 'resize' && d.kind !== 'rotate')) return;
    const L = live.current;
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
    if (!L?.boxes?.length) {
      restoreAll(d);
      return;
    }
    const s = store.getState();
    const before = s.html;
    if (d.duplicate) {
      // ⌥-drag: the copies land where the drag ends; the originals stay.
      for (const clone of d.clones) clone.remove();
      const roots = d.targets.filter((x) => x.owner === undefined);
      const dup = duplicateElementsOp(
        s.deck,
        roots.map((x) => x.id),
        0,
      );
      const copies = dup.elements ?? [];
      const copyDeck = dup.html;
      const idMap = new Map<string, string>();
      roots.forEach((target, i) => idMap.set(target.id, copies[i]));
      // Riders: the copy's descendants in the same order as the original's.
      const parsed = new DOMParser().parseFromString(copyDeck, 'text/html');
      roots.forEach((target, i) => {
        const orig = s.deck.element(target.id);
        const copy = parsed.querySelector(`[data-el="${copies[i]}"]`);
        if (!orig || !copy) return;
        const a = [...orig.querySelectorAll('[data-el]')];
        const b = [...copy.querySelectorAll('[data-el]')];
        a.forEach(
          (el, n) => b[n] && idMap.set(el.getAttribute('data-el')!, b[n].getAttribute('data-el')!),
        );
      });
      for (const target of d.targets) restoreStyle(target.el, target.style);
      const placed = setBoxesOp(
        copyDeck,
        entriesFor(d.targets, L.boxes, (x) => idMap.get(x.id) ?? x.id),
      );
      s.applyElements(
        { html: placed.html, slides: [...new Set([...dup.slides, ...placed.slides])] },
        copies,
      );
    } else {
      s.setElementBoxes(entriesFor(d.targets, L.boxes));
    }
    if (store.getState().html === before) restoreAll(d);
  };

  // ── Pointer ──────────────────────────────────────────────────────────────
  const beginTransform = (
    kind: 'move' | 'resize' | 'rotate',
    pointerId: number,
    start: Point,
    handle?: Handle,
  ) => {
    const slide = slideOf();
    const s = store.getState();
    if (!slide || !s.editable || !s.selection.elements.length) return false;
    const { targets, bounds, snap } = buildTargets(slide, s.selection.elements, kind === 'resize');
    if (!targets.length) return false;
    const ids = targets.filter((x) => x.owner === undefined).map((x) => x.id);
    const duplicate = kind === 'move' && mods.current.alt;
    const clones: Element[] = [];
    if (duplicate) {
      for (const target of targets) {
        if (target.owner !== undefined) continue;
        const clone = target.el.cloneNode(true) as Element;
        clone.removeAttribute('data-el');
        for (const n of clone.querySelectorAll('[data-el]')) n.removeAttribute('data-el');
        target.el.before(clone);
        clones.push(clone);
      }
    }
    const single = ids.length === 1 ? s.deck.element(ids[0]) : null;
    const c = ids.length === 1 ? boxCenter(targets[0].start) : boxCenter(bounds);
    drag.current = {
      kind,
      pointerId,
      start,
      handle,
      ids,
      targets,
      bounds,
      snap,
      duplicate,
      clones,
      angle0: angleAt(c, start),
      aspectDefault: !!single && elementKind(single) === 'image',
    };
    window.addEventListener('keydown', onModKey, true);
    window.addEventListener('keyup', onModKey, true);
    s.setGesture(true);
    return true;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = root.current;
    const slide = slideOf();
    if (!el || !slide || e.pointerType === 'touch' || !own(e)) return;
    mods.current = { shift: e.shiftKey, alt: e.altKey, meta: deepKey(e) };
    el.focus({ preventScroll: true });
    const s = store.getState();
    const p = slidePoint(e);
    if (s.commentMode) {
      // The Comment tool: this click places the comment.
      e.preventDefault();
      if (e.button === 0) s.placeComment(p);
      else s.setCommentMode(false);
      return;
    }
    if (e.button === 2) {
      // Right-click: the menu acts on the element under the pointer.
      menuCell.current = cellAtPoint(p);
      const id = pick(slide, p, deepKey(e));
      if (!id) s.selectElements([]);
      else if (!s.selection.elements.includes(id)) s.selectElements([id]);
      return;
    }
    if (e.button !== 0) return;
    if (drag.current) cancelDrag();
    const handle = (e.target as HTMLElement).closest<HTMLElement>('[data-handle]')?.dataset.handle;
    if (handle) {
      e.preventDefault();
      e.stopPropagation();
      if (
        beginTransform(
          handle === 'rotate' ? 'rotate' : 'resize',
          e.pointerId,
          p,
          handle === 'rotate' ? undefined : (handle as Handle),
        )
      ) {
        el.setPointerCapture(e.pointerId);
        lastPointer.current = p;
      }
      return;
    }
    const id = pick(slide, p, deepKey(e));
    const selected = s.selection.elements;
    el.setPointerCapture(e.pointerId);
    if (id) {
      const wasSelected = selected.includes(id);
      if (e.shiftKey && !wasSelected) s.selectElements([...selected, id]);
      else if (!e.shiftKey && !wasSelected) s.selectElements([id]);
      drag.current = {
        kind: 'press',
        pointerId: e.pointerId,
        start: p,
        clicked: id,
        wasSelected,
        toggleOff: e.shiftKey && wasSelected,
      };
    } else {
      if (!e.shiftKey) s.selectElements([]);
      drag.current = {
        kind: 'marquee',
        pointerId: e.pointerId,
        start: p,
        base: e.shiftKey ? selected : [],
        active: false,
      };
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d && !own(e)) return;
    const p = slidePoint(e);
    if (!d) {
      // Hover, one hit test per frame.
      if (e.buttons) return;
      const deep = deepKey(e);
      cancelAnimationFrame(hoverRaf.current);
      hoverRaf.current = requestAnimationFrame(() => {
        const slide = slideOf();
        store.getState().setHover(slide ? pick(slide, p, deep) : null);
      });
      return;
    }
    if (e.pointerId !== d.pointerId) return;
    mods.current = { shift: e.shiftKey, alt: e.altKey, meta: deepKey(e) };
    const k = scaleRef.current;
    const far = Math.hypot(p.x - d.start.x, p.y - d.start.y) * k >= DRAG_THRESHOLD;
    if (d.kind === 'press') {
      if (!far) return;
      store.getState().setHover(null);
      if (!beginTransform('move', d.pointerId, d.start)) {
        drag.current = null;
        return;
      }
    } else if (d.kind === 'marquee' && !d.active) {
      if (!far) return;
      d.active = true;
      store.getState().setHover(null);
      window.addEventListener('keydown', onModKey, true);
    }
    lastPointer.current = p;
    scheduleDrag();
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    if (d.kind === 'press') {
      // A click on one element of a multi-selection selects only it.
      const s = store.getState();
      if (d.toggleOff) s.selectElements(s.selection.elements.filter((x) => x !== d.clicked));
      else if (!e.shiftKey && d.wasSelected && d.clicked && s.selection.elements.length > 1)
        s.selectElements([d.clicked]);
      endDrag(d.pointerId);
      return;
    }
    if (d.kind === 'marquee') {
      if (d.active) compute(slidePoint(e));
      endDrag(d.pointerId);
      return;
    }
    lastPointer.current = slidePoint(e);
    compute(lastPointer.current);
    commit();
    endDrag(d.pointerId);
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const slide = slideOf();
    if (!slide || !own(e)) return;
    const s = store.getState();
    const id = pick(slide, slidePoint(e), true);
    if (!id) return;
    const el = s.deck.element(id);
    // The caret goes where the double-click was.
    if (el && isEditable(el)) s.startTextEdit(id, slidePoint(e));
    else s.selectElements([id]);
  };

  // ── Actions ──────────────────────────────────────────────────────────────
  const { replaceImage } = useDeckInsert();
  const replaceInput = useRef<HTMLInputElement>(null);
  const replaceId = useRef<string | null>(null);
  const actions = useMemo<OverlayActions>(() => {
    const ids = () => store.getState().selection.elements;
    const clipData = () => {
      const s = store.getState();
      const slide = slideOf();
      if (!slide) return null;
      const markups: string[] = [];
      for (const id of ids()) {
        const live = stageElement(slide, id);
        const source = s.deck.element(id);
        if (!live || !source) continue;
        const style: StylePatch = { margin: '0', ...detachStyle(live) };
        markups.push(placedMarkup(source, measureBox(live, slide), style));
      }
      return markups.length ? { slide: s.currentSlideId, elements: markups } : null;
    };
    const writeClip = async (data: { slide: string | null; elements: string[] }) => {
      memoryClip = data;
      // A new copy pastes at +16 px again.
      pasteCount.current.clear();
      const enc = encodeElements(data.elements, data.slide);
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([enc.html], { type: 'text/html' }),
            'text/plain': new Blob([enc.text], { type: 'text/plain' }),
          }),
        ]);
      } catch {
        // The in-tab copy above still pastes.
      }
    };
    const readClip = async () => {
      let items: ClipboardItems;
      try {
        items = await navigator.clipboard.read();
      } catch {
        // The clipboard cannot be read (refused or unsupported): use this tab's last copy.
        return memoryClip;
      }
      for (const item of items) {
        if (!item.types.includes('text/html')) continue;
        const decoded = decodeElements(await (await item.getType('text/html')).text());
        if (decoded) return decoded;
      }
      return null;
    };
    const pasteData = (
      data: { slide: string | null; elements: string[] } | null,
      inPlace: boolean,
    ) => {
      const s = store.getState();
      if (!data || !s.editable) return;
      const key = `${data.slide}:${data.elements.join('')}`;
      const n = (pasteCount.current.get(key) ?? 0) + 1;
      pasteCount.current.set(key, n);
      s.pasteElements(data.elements, inPlace ? 0 : NUDGE_OFFSET * n);
    };
    const groupPlan = () => {
      const slide = slideOf();
      const sel = ids();
      if (!slide || sel.length < 2) return null;
      const els = sel.map((id) => stageElement(slide, id)).filter((x): x is HTMLElement => !!x);
      const parent = els[0]?.parentElement;
      if (els.length < 2 || els.some((x) => x.parentElement !== parent)) return null;
      const flow = els.filter(needsDetach);
      // In-flow members are placed at their boxes first, so the group is placed. Every other
      // in-flow element on the level is pinned too: centered, flex-end and space-* layouts move
      // the elements before the freed space as well as after it.
      const pinned = flow.length
        ? ([...parent!.children] as HTMLElement[]).filter(
            (c) => c.hasAttribute('data-el') && !els.includes(c) && needsDetach(c),
          )
        : [];
      // Measure everything before any of it changes.
      const detach = [...flow, ...pinned].map((el) => ({
        id: el.getAttribute('data-el')!,
        box: toLocal(measureBox(el, slide), frameOf(containingBlock(el, slide), slide)),
        style: detachStyle(el),
      }));
      return { ids: sel, detach };
    };
    return {
      copy() {
        const data = clipData();
        if (data) void writeClip(data);
      },
      cut() {
        const data = clipData();
        if (!data || !store.getState().editable) return;
        void writeClip(data);
        store.getState().removeElements(ids());
      },
      paste(inPlace) {
        void readClip().then((data) => {
          if (data) pasteData(data, inPlace);
          else errorToast(t('pasteEmpty'));
        });
      },
      duplicate: () => store.getState().duplicateElements(ids(), NUDGE_OFFSET),
      remove: () => store.getState().removeElements(ids()),
      reorder(direction: ReorderDirection) {
        // What the model cannot see: siblings positioned by a class (they need no
        // position:relative) and siblings that stack through a class z-index.
        const slide = slideOf();
        const sel = ids();
        const placed: string[] = [];
        const z: Record<string, number> = {};
        for (const id of sel) {
          const parent = slide ? stageElement(slide, id)?.parentElement : null;
          for (const sib of parent ? (parent.children as HTMLCollectionOf<HTMLElement>) : []) {
            const sid = sib.getAttribute('data-el');
            const cs = sid ? sib.ownerDocument.defaultView?.getComputedStyle(sib) : null;
            if (!sid || !cs) continue;
            if (!sib.style.position && cs.position !== 'static') placed.push(sid);
            const cz = Number.parseInt(cs.zIndex, 10);
            if (!sib.style.zIndex && Number.isFinite(cz)) z[sid] = cz;
          }
        }
        store.getState().reorderElements(sel, direction, { placed, z });
      },
      group() {
        const plan = groupPlan();
        if (plan) store.getState().groupElements(plan.ids, plan.detach);
      },
      ungroup: () => store.getState().ungroupElements(ids()),
      ask() {
        const s = store.getState();
        s.requestAsk({ slideId: s.currentSlideId, elementIds: s.selection.elements });
      },
      replaceImage() {
        const id = ids()[0];
        if (!id || !store.getState().editable) return;
        replaceId.current = id;
        replaceInput.current?.click();
      },
      table(op) {
        const id = ids()[0];
        if (!id || !store.getState().editable) return;
        // The cell text being typed is committed first (one step), then the table edit.
        store.getState().stopTextEdit();
        const s = store.getState();
        if (op === 'delete') return s.removeElements([id]);
        s.applyElements(tableEdit(s.deck, id, op, menuCell.current ?? { row: 0, col: 0 }), [id]);
      },
      nudge(dx, dy) {
        const slide = slideOf();
        const s = store.getState();
        if (!slide || !s.editable || !ids().length) return;
        const { targets } = buildTargets(slide, ids());
        const boxes = targets.map((x) => ({ ...x.start, x: x.start.x + dx, y: x.start.y + dy }));
        s.setElementBoxes(entriesFor(targets, boxes), `nudge:${ids().join(',')}`);
      },
      pasteData,
    };
    // `buildTargets` and `entriesFor` read only refs and the store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, slideOf, t]);

  // ⌘C / ⌘X / ⌘V while the stage has the keyboard.
  useEffect(() => {
    const owns = () => !!root.current && root.current.contains(document.activeElement);
    const onCopy = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !owns() || !store.getState().selection.elements.length) return;
      e.preventDefault();
      if (e.type === 'cut') actions.cut();
      else actions.copy();
    };
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !owns() || !store.getState().editable) return;
      const decoded = e.clipboardData
        ? decodeElements(e.clipboardData.getData('text/html'))
        : memoryClip;
      if (!decoded) return;
      e.preventDefault();
      actions.pasteData(decoded, false);
    };
    document.addEventListener('copy', onCopy);
    document.addEventListener('cut', onCopy);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('cut', onCopy);
      document.removeEventListener('paste', onPaste);
    };
  }, [actions, store]);

  // ── Keyboard (the stage has the focus) ───────────────────────────────────
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || !own(e)) return;
    const s = store.getState();
    const sel = s.selection.elements;
    const mod = e.metaKey || e.ctrlKey;
    const run = (fn: () => void) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    };
    if (e.key === 'Escape') {
      if (s.commentMode) return run(() => s.setCommentMode(false));
      if (cancelDrag()) return run(() => {});
      if (s.editingId) return run(s.stopTextEdit);
      if (!sel.length) return;
      const slide = slideOf();
      const el = slide && sel.length === 1 ? stageElement(slide, sel[0]) : null;
      const parent = el && slide ? parentElId(el, slide) : null;
      return run(() => s.selectElements(parent ? [parent] : []));
    }
    if (s.editingId) return;
    // The keyboard way in: Enter with no selection selects the first element in Tab order.
    if (e.key === 'Enter' && !sel.length && !mod && !e.altKey && !e.shiftKey) {
      const slide = slideOf();
      const first = slide ? levelElements(slide, null)[0] : null;
      if (first) return run(() => s.selectElements([first.getAttribute('data-el')!]));
      return;
    }
    if (e.key === 'Tab' && !mod && !e.altKey) {
      const slide = slideOf();
      if (!slide) return;
      // No selection, or the end of the cycle: Tab leaves the stage like any other control.
      const first = sel.length ? stageElement(slide, sel[sel.length - 1]) : null;
      if (!first) return;
      const level = levelElements(slide, parentElId(first, slide));
      const next = level.indexOf(first) + (e.shiftKey ? -1 : 1);
      if (next < 0 || next >= level.length) return s.selectElements([]);
      return run(() => s.selectElements([level[next].getAttribute('data-el')!]));
    }
    if (mod && e.shiftKey && e.code === 'KeyV' && !e.altKey) return run(() => actions.paste(true));
    if (!sel.length) return;
    if (mod && !e.altKey && e.code === 'KeyC' && !e.shiftKey) return; // the copy event handles it
    if (!s.editable) return;
    if (!mod && !e.altKey && e.key.startsWith('Arrow')) {
      const n = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -n : e.key === 'ArrowRight' ? n : 0;
      const dy = e.key === 'ArrowUp' ? -n : e.key === 'ArrowDown' ? n : 0;
      return run(() => actions.nudge(dx, dy));
    }
    if (!mod && (e.key === 'Delete' || e.key === 'Backspace')) return run(actions.remove);
    if (!mod && e.key === 'Enter') {
      const el = sel.length === 1 ? s.deck.element(sel[0]) : null;
      if (el && isEditable(el)) return run(() => s.startTextEdit(sel[0]));
      return;
    }
    if (mod && e.code === 'KeyD' && !e.shiftKey && !e.altKey) return run(actions.duplicate);
    if (mod && e.code === 'KeyG' && !e.altKey)
      return run(e.shiftKey ? actions.ungroup : actions.group);
    if (mod && (e.code === 'BracketRight' || e.code === 'BracketLeft') && !e.shiftKey) {
      const up = e.code === 'BracketRight';
      const dir: ReorderDirection = e.altKey
        ? up
          ? 'front'
          : 'back'
        : up
          ? 'forward'
          : 'backward';
      return run(() => actions.reorder(dir));
    }
  };

  // ── Menu state ───────────────────────────────────────────────────────────
  const menuState = useDeck(
    useShallow((s) => {
      const sel = s.selection.elements;
      const els = sel.map((id) => s.deck.element(id));
      const parent = els[0]?.parentElement ?? null;
      return {
        any: sel.length > 0,
        canGroup: sel.length > 1 && els.every((el) => !!el && el.parentElement === parent),
        canUngroup: els.some((el) => !!el && elementKind(el) === 'group'),
        table: els.length === 1 && !!els[0] && elementKind(els[0]) === 'table',
        image: els.length === 1 && !!els[0] && elementKind(els[0]) === 'image',
        editable: s.editable,
      };
    }),
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={root}
          tabIndex={0}
          role="application"
          aria-label={t('stageLabel')}
          aria-describedby={hintId}
          data-deck-stage=""
          data-testid="deck-overlay"
          className={cn(
            'focus-visible:outline-ring absolute inset-0 touch-none outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid',
            commentMode && 'cursor-crosshair',
          )}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => cancelDrag()}
          onPointerLeave={() => {
            if (!drag.current) store.getState().setHover(null);
          }}
          onDoubleClick={onDoubleClick}
          onKeyDown={onKeyDown}
          onBlur={() => store.getState().setHover(null)}
        >
          <div
            ref={hoverRef}
            className="outline-ring pointer-events-none absolute hidden origin-center outline outline-1"
          />
          <div ref={outlinesRef} className="pointer-events-none absolute inset-0" />
          <div
            ref={frameRef}
            data-testid="deck-selection"
            className="pointer-events-none absolute hidden origin-center"
            style={{ outline: '1.5px solid var(--ring)' }}
          >
            <div
              data-stem=""
              className="bg-ring absolute w-px"
              style={{ top: -ROTATE_GAP, height: ROTATE_GAP }}
            />
            {editable
              ? HANDLES.map((h) => (
                  <div
                    key={h}
                    data-handle={h}
                    className="border-ring pointer-events-auto absolute box-border border bg-white"
                    style={{ width: HANDLE, height: HANDLE }}
                  />
                ))
              : null}
            {editable ? (
              <div
                data-handle="rotate"
                className="border-ring pointer-events-auto absolute box-border cursor-grab rounded-full border bg-white"
                style={{ width: 10, height: 10 }}
              />
            ) : null}
          </div>
          <div ref={guidesRef} className="pointer-events-none absolute inset-0" />
          <div
            ref={marqueeRef}
            className="border-ring bg-ring/10 pointer-events-none absolute hidden border"
          />
          <div
            ref={chipRef}
            data-testid="deck-chip"
            aria-hidden
            className="bg-ring pointer-events-none absolute hidden -translate-x-1/2 rounded-sm px-1.5 py-0.5 text-[11px] leading-4 font-medium whitespace-nowrap text-white tabular-nums"
          />
          <div
            ref={overflowRef}
            data-testid="deck-overflow"
            aria-hidden
            className="bg-kortix-orange ring-background pointer-events-none absolute hidden size-2 rounded-full ring-2"
          />
          <div ref={liveRef} aria-live="polite" data-testid="deck-live" className="sr-only" />
          <div id={hintId} hidden>
            {t('stageHint')}
          </div>
        </div>
      </ContextMenuTrigger>
      <ElementContextMenu actions={actions} state={menuState} />
      <input
        ref={replaceInput}
        type="file"
        accept={ACCEPT.image}
        hidden
        data-testid="deck-replace-input"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const id = replaceId.current;
          e.target.value = '';
          replaceId.current = null;
          if (file && id) void replaceImage(id, file);
        }}
      />
    </ContextMenu>
  );
}
