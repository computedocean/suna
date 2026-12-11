'use client';

/**
 * Slides to and from the system clipboard. ⌘C, ⌘X and ⌘V act while the rail or the grid has
 * the keyboard (their `copy`, `cut` and `paste` events); the slide menu's Copy writes through
 * `navigator.clipboard`, with a one-shot `copy` event as the fallback.
 */

import { useEffect, type RefObject } from 'react';

import { decodeSlides, encodeSlides, slideTitle } from './deck-clipboard';
import { RAIL_ATTR } from './deck-selection';
import type { DeckStore } from './deck-store';

export interface ClipData {
  html: string;
  text: string;
}

/** The clipboard data of `ids` (deck order kept). `fallback(n)` names a slide with no title. */
export function slidesClipData(store: DeckStore, ids: string[], fallback: (n: number) => string): ClipData | null {
  const { deck, slides } = store.getState();
  const set = new Set(ids);
  const picked = slides
    .filter((s) => set.has(s.id))
    .map((s) => {
      const el = deck.slide(s.id)!;
      return { html: el.outerHTML, title: slideTitle(el) || fallback(s.index + 1) };
    });
  return picked.length ? encodeSlides(picked) : null;
}

/** Write through a `copy` event: works inside a user gesture where the async API is refused. */
function writeByEvent(data: Partial<ClipData>): boolean {
  let done = false;
  const onCopy = (e: ClipboardEvent) => {
    if (!e.clipboardData) return;
    if (data.html) e.clipboardData.setData('text/html', data.html);
    if (data.text !== undefined) e.clipboardData.setData('text/plain', data.text);
    e.preventDefault();
    e.stopImmediatePropagation();
    done = true;
  };
  document.addEventListener('copy', onCopy, true);
  try {
    document.execCommand('copy');
  } catch {
    // Reported below as not copied.
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
  return done;
}

/** Write `text/html` and `text/plain` (or only text). True when the clipboard took it. */
export async function writeClipboard(data: Partial<ClipData>): Promise<boolean> {
  // The fallback must run inside the gesture: try it first when the async API is missing.
  const asyncApi = typeof navigator !== 'undefined' && navigator.clipboard;
  if (!asyncApi) return writeByEvent(data);
  try {
    if (data.html && typeof ClipboardItem !== 'undefined' && asyncApi.write) {
      await asyncApi.write([
        new ClipboardItem({
          'text/html': new Blob([data.html], { type: 'text/html' }),
          'text/plain': new Blob([data.text ?? ''], { type: 'text/plain' }),
        }),
      ]);
    } else {
      await asyncApi.writeText(data.text ?? '');
    }
    return true;
  } catch {
    return writeByEvent(data);
  }
}

/** The slides a clipboard key acts on: the selection, else the current slide. */
function keyTargets(store: DeckStore): string[] {
  const s = store.getState();
  if (!s.selection.slides.length) return s.currentSlideId ? [s.currentSlideId] : [];
  const set = new Set(s.selection.slides);
  return s.slides.filter((x) => set.has(x.id)).map((x) => x.id);
}

/**
 * ⌘C / ⌘X / ⌘V on the rail and the grid. `onCutAll` runs instead of a cut that would leave the
 * deck empty: that cut copies nothing, and the event keeps its default.
 */
export function useDeckClipboard(
  root: RefObject<HTMLElement | null>,
  store: DeckStore | null,
  fallback: (n: number) => string,
  onCutAll: () => void,
) {
  useEffect(() => {
    if (!store) return;
    const owns = () => {
      const focused = document.activeElement;
      return !!focused && !!root.current?.contains(focused) && !!focused.closest(`[${RAIL_ATTR}]`);
    };
    const copy = (e: ClipboardEvent, cut: boolean) => {
      if (e.defaultPrevented || !owns() || !e.clipboardData) return;
      const ids = keyTargets(store);
      const s = store.getState();
      if (cut && !s.editable) return;
      if (cut && ids.length >= s.slides.length) return onCutAll();
      const data = slidesClipData(store, ids, fallback);
      if (!data) return;
      e.preventDefault();
      e.clipboardData.setData('text/html', data.html);
      e.clipboardData.setData('text/plain', data.text);
      if (cut) s.deleteSlides(ids);
    };
    const onCopy = (e: ClipboardEvent) => copy(e, false);
    const onCut = (e: ClipboardEvent) => copy(e, true);
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !owns() || !store.getState().editable) return;
      const slides = decodeSlides(e.clipboardData?.getData('text/html') ?? '');
      if (!slides) return;
      e.preventDefault();
      const after = keyTargets(store).at(-1) ?? null;
      store.getState().pasteSlides(slides, after);
    };
    document.addEventListener('copy', onCopy);
    document.addEventListener('cut', onCut);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('cut', onCut);
      document.removeEventListener('paste', onPaste);
    };
  }, [root, store, fallback, onCutAll]);
}
