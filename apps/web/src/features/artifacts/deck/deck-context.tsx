'use client';

import { createContext, useContext } from 'react';
import { useStore } from 'zustand';

import type { DeckActions, DeckState, DeckStore } from './deck-store';

const DeckStoreContext = createContext<DeckStore | null>(null);

export const DeckStoreProvider = DeckStoreContext.Provider;

/** The store of the deck editor this component renders in. */
export function useDeckStore(): DeckStore {
  const store = useContext(DeckStoreContext);
  if (!store) throw new Error('useDeckStore outside DeckStoreProvider');
  return store;
}

/** Read a slice of the deck editor's state; re-renders when the slice changes. */
export function useDeck<T>(selector: (state: DeckState & DeckActions) => T): T {
  return useStore(useDeckStore(), selector);
}

/** Save now (⌘S): the editor's saver. A deck without one (read-only) gives null. */
export const DeckSaveContext = createContext<(() => void) | null>(null);

/**
 * The stage's frame, for panels outside the stage that read the rendered slide (computed
 * styles, measured boxes). `changed()` runs after the stage document matches the deck.
 */
export interface DeckStageBridge {
  frame(): HTMLIFrameElement | null;
  setFrame(frame: HTMLIFrameElement | null): void;
  changed(): void;
  subscribe(fn: () => void): () => void;
  /** Bumped by `changed`; a snapshot for `useSyncExternalStore`. */
  version(): number;
}

export function createStageBridge(): DeckStageBridge {
  let frame: HTMLIFrameElement | null = null;
  let version = 0;
  const listeners = new Set<() => void>();
  return {
    frame: () => frame,
    setFrame(next) {
      frame = next;
      this.changed();
    },
    changed() {
      version += 1;
      for (const fn of listeners) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    version: () => version,
  };
}

export const DeckStageContext = createContext<DeckStageBridge | null>(null);
