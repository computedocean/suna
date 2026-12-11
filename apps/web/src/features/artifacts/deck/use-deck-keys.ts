'use client';

import { useEffect, useRef, type RefObject } from 'react';

import { RAIL_ATTR } from './deck-selection';
import type { DeckStore } from './deck-store';

const isTyping = (el: Element | null) =>
  !!el &&
  (el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]') ||
    el.closest('[contenteditable="true"]') !== null);

/**
 * True when a key press belongs to the deck: focus is inside the editor root or its header
 * controls. The body (a removed control, a closed menu) counts only when the last focus before
 * it was inside the deck; never by default, so the chat beside the deck keeps its keys.
 */
export function deckOwnsFocus({
  focused,
  body,
  root,
  header,
  lastInside,
}: {
  focused: Element | null;
  body: HTMLElement;
  root: HTMLElement;
  header: HTMLElement | null;
  lastInside: boolean;
}): boolean {
  if (!focused) return false;
  if (root.contains(focused) || (header?.contains(focused) ?? false)) return true;
  return focused === body && lastInside;
}

/**
 * True when the focus sits in a menu or dialog the editor opened: it keeps its own keys. A dialog
 * that holds the deck (the session panel's detail card is `role="dialog"`) does not.
 */
export function layerKeepsKeys(focused: Element, root: HTMLElement): boolean {
  const layer = focused.closest('[role="menu"], [role="dialog"]');
  return !!layer && !layer.contains(root);
}

/**
 * Whether the deck had the user's attention last: the last focus that was not the body, or a
 * press outside the deck since then (on text that takes no focus, such as a chat message).
 */
export function createFocusTracker(
  getRoot: () => HTMLElement | null,
  getHeader: () => HTMLElement | null,
  body: HTMLElement,
) {
  let inside = false;
  const within = (target: Node) => {
    const root = getRoot();
    const header = getHeader();
    return (!!root && root.contains(target)) || (!!header && header.contains(target));
  };
  return {
    onFocusIn(target: Node | null) {
      if (target && target !== body) inside = within(target);
    },
    onPointerDown(target: Node | null) {
      if (target) inside = within(target);
    },
    lastInside: () => inside,
  };
}

/** The slides a key acts on: the selection in deck order, else the current slide. */
function targets(s: ReturnType<DeckStore['getState']>): string[] {
  if (!s.selection.slides.length) return s.currentSlideId ? [s.currentSlideId] : [];
  const set = new Set(s.selection.slides);
  return s.slides.filter((x) => set.has(x.id)).map((x) => x.id);
}

/**
 * The deck editor's keyboard. Keys act only while the deck owns the focus (`deckOwnsFocus`).
 * Slide keys wait while text is being typed or an element is selected.
 */
export function useDeckKeys(
  root: RefObject<HTMLElement | null>,
  store: DeckStore | null,
  header: HTMLElement | null = null,
  /** ⌥⌘L: copy a link to this slide. */
  onCopyLink?: (slideId: string) => void,
  /** ⌘⇧Enter / ⇧F5 open the presenter window with the notes. False: they present without it. */
  presenterView = true,
) {
  const copyLink = useRef(onCopyLink);
  useEffect(() => {
    copyLink.current = onCopyLink;
  });
  useEffect(() => {
    if (!store) return;
    const tracker = createFocusTracker(
      () => root.current,
      () => header,
      document.body,
    );
    const onFocusIn = (e: FocusEvent) => tracker.onFocusIn(e.target as Node | null);
    const onPointerDown = (e: PointerEvent) => tracker.onPointerDown(e.target as Node | null);
    const onKey = (e: KeyboardEvent) => {
      const el = root.current;
      const focused = document.activeElement;
      if (!el || !focused || e.defaultPrevented || e.isComposing) return;
      if (
        !deckOwnsFocus({
          focused,
          body: document.body,
          root: el,
          header,
          lastInside: tracker.lastInside(),
        })
      )
        return;
      // A menu or dialog opened from the editor keeps its own keys.
      if (layerKeepsKeys(focused, el)) return;
      const s = store.getState();
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key;
      const typing = isTyping(focused);
      // Slide keys act on the slide list: only while it has the focus, never while typing.
      const inList = !typing && !!focused.closest(`[${RAIL_ATTR}]`);
      const run = (fn: () => void) => {
        e.preventDefault();
        fn();
      };

      if (mod && !e.altKey) {
        const lower = key.toLowerCase();
        if (lower === 'z') return run(e.shiftKey ? s.redo : s.undo);
        if (lower === 'y' && !e.shiftKey) return run(s.redo);
        if (key === '+' || key === '=') return run(s.zoomIn);
        if (key === '-' || key === '_') return run(s.zoomOut);
        if (key === '0') return run(() => s.setZoom('fit'));
        if (key === 'Enter') return run(() => s.requestPresent(presenterView && e.shiftKey));
        if (lower === 'd' && inList && s.editable) {
          return run(() => s.duplicateSlides(targets(s)));
        }
        return;
      }
      // ⌥⌘P: the properties panel. `code`, since ⌥ changes the key's character on a Mac.
      if (mod && e.altKey && e.code === 'KeyP' && s.editable)
        return run(() => s.setPropertiesOpen(!s.propertiesOpen));
      // ⌥⌘L: a link to the current slide. `code`, since ⌥ changes the key's character on a Mac.
      if (mod && e.altKey && e.code === 'KeyL' && inList && s.currentSlideId) {
        const id = s.currentSlideId;
        return run(() => copyLink.current?.(id));
      }
      if (key === 'F5') return run(() => s.requestPresent(presenterView && e.shiftKey));
      if (typing) return;
      // ⌥↑ / ⌥↓: move the selected slides. No animation for a keyboard move.
      if (e.altKey && !mod && (key === 'ArrowUp' || key === 'ArrowDown')) {
        if (!inList || !s.editable) return;
        return run(() => s.stepSlides(targets(s), key === 'ArrowUp' ? -1 : 1));
      }
      if (e.altKey) return;

      if ((key === 'Delete' || key === 'Backspace') && inList && s.editable) {
        const ids = targets(s);
        const rail = focused.closest<HTMLElement>(`[${RAIL_ATTR}]`);
        return run(() => {
          // The focused thumbnail goes away with its slide: the keyboard stays in the rail.
          if (s.deleteSlides(ids)) rail?.focus({ preventScroll: true });
        });
      }
      if (s.selection.elements.length) return;
      if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp')
        return run(() => s.step(-1));
      if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'PageDown')
        return run(() => s.step(1));
      if (key === 'Home') return run(() => s.goToIndex(0));
      if (key === 'End') return run(() => s.goToIndex(s.slides.length - 1));
    };
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [root, store, header, presenterView]);
}
