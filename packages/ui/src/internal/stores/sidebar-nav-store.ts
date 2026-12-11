import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { createSafeJSONStorage } from '../lib/storage/managed-storage';
import { registerPersistedStore, resetPersistedStore } from './persisted-store-registry';

/**
 * The project sidebar's nav rows, in the order and with the visibility the
 * person chose in "Customize sidebar" (`customize-sidebar-modal.tsx`). Per
 * account, across projects. localStorage is the instant first paint; the
 * account's `user_metadata.sidebar_nav_v2` is the source of truth. A row a
 * project does not offer (flag off, permission denied) keeps its place here
 * and renders nothing. The Bots section is not a row here: it stays last.
 */
export const SIDEBAR_NAV_ITEM_IDS = ['review', 'customize', 'files', 'apps', 'artifacts', 'goals', 'memory'] as const;
export type SidebarNavItemId = (typeof SIDEBAR_NAV_ITEM_IDS)[number];

/** `never` moves the row into the More menu, so its page stays one click away. */
export type SidebarNavVisibility = 'always' | 'never';

export interface SidebarNavEntry {
  id: SidebarNavItemId;
  visibility: SidebarNavVisibility;
}

/** The layout before anyone customizes it: every row in the sidebar. */
export const SIDEBAR_NAV_DEFAULTS: readonly SidebarNavEntry[] = SIDEBAR_NAV_ITEM_IDS.map((id) => ({
  id,
  visibility: 'always' as const,
}));

function isItemId(value: unknown): value is SidebarNavItemId {
  return (SIDEBAR_NAV_ITEM_IDS as readonly unknown[]).includes(value);
}

function isVisibility(value: unknown): value is SidebarNavVisibility {
  return value === 'always' || value === 'never';
}

/**
 * Saved layout → a complete, valid one. Unknown ids and duplicates drop, a bad
 * visibility falls back to the default, and a row added after the layout was
 * saved appears at its default position.
 */
export function normalizeSidebarNav(saved: unknown): SidebarNavEntry[] {
  const out: SidebarNavEntry[] = [];
  if (Array.isArray(saved)) {
    for (const entry of saved) {
      const id = (entry as Partial<SidebarNavEntry> | null)?.id;
      if (!isItemId(id) || out.some((e) => e.id === id)) continue;
      const visibility = (entry as Partial<SidebarNavEntry>).visibility;
      out.push({ id, visibility: isVisibility(visibility) ? visibility : 'always' });
    }
  }
  SIDEBAR_NAV_DEFAULTS.forEach((entry, index) => {
    if (!out.some((e) => e.id === entry.id)) out.splice(Math.min(index, out.length), 0, { ...entry });
  });
  return out;
}

/**
 * The `user_metadata` key that carries the layout to every device the account
 * signs in on. `_v2`: a layout saved before the More menu was removed
 * (2026-11-01) is not applied, so no row comes back hidden.
 */
export const SIDEBAR_NAV_METADATA_KEY = 'sidebar_nav_v2';

export const sidebarNavKey = (items: readonly SidebarNavEntry[]) => JSON.stringify(items);

/**
 * The account's saved layout wins. With none saved, keep the local one and
 * push it once if the person customized it before the layout synced.
 */
export function resolveSidebarNav(
  remote: unknown,
  local: readonly SidebarNavEntry[],
): { items: SidebarNavEntry[]; push: boolean } {
  if (Array.isArray(remote)) return { items: normalizeSidebarNav(remote), push: false };
  return {
    items: [...local],
    push: sidebarNavKey(local) !== sidebarNavKey(SIDEBAR_NAV_DEFAULTS),
  };
}

/** `kortix.` is an app prefix, so sign-out sweeps it. `V2`: see the metadata key. */
const STORAGE_KEY = 'kortix.sidebarNavV2';

interface SidebarNavState {
  items: SidebarNavEntry[];
  /** The Customize sidebar modal. Not persisted. */
  customizeOpen: boolean;
  /** Replaces the whole layout; normalized, so a partial or bad list is safe. */
  setItems: (items: SidebarNavEntry[]) => void;
  reset: () => void;
  setCustomizeOpen: (open: boolean) => void;
}

export const useSidebarNavStore = create<SidebarNavState>()(
  persist(
    (set) => ({
      items: normalizeSidebarNav(null),
      customizeOpen: false,
      setItems: (items) => set({ items: normalizeSidebarNav(items) }),
      reset: () => set({ items: normalizeSidebarNav(null) }),
      setCustomizeOpen: (customizeOpen) => set({ customizeOpen }),
    }),
    {
      name: STORAGE_KEY,
      storage: createSafeJSONStorage(),
      partialize: (state) => ({ items: state.items }),
      merge: (persisted, current) => ({
        ...current,
        items: normalizeSidebarNav((persisted as { items?: unknown } | undefined)?.items),
      }),
    },
  ),
);

registerPersistedStore(STORAGE_KEY, () => resetPersistedStore(useSidebarNavStore));

export function openCustomizeSidebar() {
  useSidebarNavStore.getState().setCustomizeOpen(true);
}
