import { afterEach, beforeAll, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';
import type { SessionActionsContextValue } from './use-session-actions';

// A row's native context menu (iOS) has no screen-reader long press. The same
// actions are the row's named accessibility actions: enabled ones only, with
// the menu's verb-first titles, run through the menu's `run`. Real: the hook,
// its provider and the open-thread match (`session-actions`, pure). Every
// other import is a stub.

const source = readFileSync(`${import.meta.dir}/use-session-actions.tsx`, 'utf8');
const Empty = () => null;
for (const [, names, name] of source.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (name === 'react' || name === '@/lib/session/session-actions') continue;
  const values: Record<string, unknown> = {};
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key) values[key] = Empty;
  }
  mock.module(name, () => values);
}

let Actions: typeof import('./use-session-actions');
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Actions = await import('./use-session-actions');
});

let tree: any;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

const session = { session_id: 's-1', name: 'Plan' } as any;

/** The provider's store, by hand (`turn-row-store` is stubbed here). */
function storeOf(snapshot: any) {
  const listeners = new Set<() => void>();
  return {
    get: () => snapshot,
    set(next: any) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
const liveFor = (activeSessionId: string | null, busy = false, subAgents = { sessionId: null as string | null, count: 0 }) =>
  ({ activeSessionId, busy, compacting: false, changes: { pending: false, error: false, count: 0 }, subAgents }) as any;
const menu = [
  [
    { id: 'rename', title: 'Rename', systemImage: 'pencil' },
    { id: 'share', title: 'Share', systemImage: 'square.and.arrow.up', disabled: true },
  ],
  [{ id: 'delete', title: 'Delete', systemImage: 'trash', destructive: true }],
];

test('the menu actions are the row\'s named actions, and each runs through the menu', () => {
  const ran: string[] = [];
  const value = {
    menuFor: () => menu,
    run: (_: unknown, id: string) => ran.push(id),
    store: storeOf({ live: liveFor(null), activeSession: null }),
  } as any;
  let result: ReturnType<typeof Actions.useSessionContextMenu> = null;
  function Probe() {
    result = Actions.useSessionContextMenu(session);
    return null;
  }
  act(() => {
    tree = create(
      React.createElement(Actions.SessionActionsProvider, { value }, React.createElement(Probe))
    );
  });
  expect(result!.accessibilityActions).toEqual([
    { name: 'rename', label: 'Rename' },
    { name: 'delete', label: 'Delete' },
  ]);
  expect(result!.runAccessibilityAction('delete')).toBe(true);
  // A disabled action and a name outside the menu run nothing.
  expect(result!.runAccessibilityAction('share')).toBe(false);
  expect(result!.runAccessibilityAction('activate')).toBe(false);
  expect(ran).toEqual(['delete']);
});

test('outside a project screen there is no menu and no named action', () => {
  let result: unknown = 'unset';
  function Probe() {
    result = Actions.useSessionContextMenu(session);
    return null;
  }
  act(() => {
    tree = create(React.createElement(Probe));
  });
  expect(result).toBeNull();
});

test('a live change re-renders only the open thread\'s row', () => {
  const store = storeOf({ live: liveFor('s-open'), activeSession: null });
  const seen: Array<[string, unknown]> = [];
  const value = {
    menuFor: (row: any, live: unknown) => {
      seen.push([row.session_id, live]);
      return menu;
    },
    run: () => {},
    store,
  } as any;
  const renders: Record<string, number> = { 's-open': 0, 's-other': 0 };
  const Row = React.memo(function Row({ row }: { row: any }) {
    renders[row.session_id] += 1;
    Actions.useSessionContextMenu(row);
    return null;
  });
  const open = { session_id: 's-open' } as any;
  const other = { session_id: 's-other' } as any;
  act(() => {
    tree = create(
      React.createElement(
        Actions.SessionActionsProvider,
        { value },
        React.createElement(Row, { row: open }),
        React.createElement(Row, { row: other })
      )
    );
  });
  expect(renders).toEqual({ 's-open': 1, 's-other': 1 });
  // Another row's menu is built without the live state.
  expect(seen.find(([id]) => id === 's-other')?.[1]).toBeNull();

  // The open thread starts working: its row re-renders with the new state, the other does not.
  const busy = liveFor('s-open', true);
  act(() => store.set({ live: busy, activeSession: null }));
  expect(renders).toEqual({ 's-open': 2, 's-other': 1 });
  expect(seen.at(-1)).toEqual(['s-open', busy]);
});

test('a runtime sub-session on screen: its project session\'s row reads the live state, for its Subagents', () => {
  // KRTX-5564: the open thread is `r-child`, a runtime child of `session`'s
  // root; the sub-agents are `session`'s (ProjectScreen's `activeProjectSession`).
  const live = liveFor('r-child', false, { sessionId: session.session_id, count: 2 });
  const seen = new Map<string, unknown>();
  const value: SessionActionsContextValue = {
    menuFor: (row, rowLive) => {
      seen.set(row.session_id, rowLive);
      return [];
    },
    run: () => {},
    store: storeOf({ live, activeSession: null }),
  };
  const other = { ...session, session_id: 's-other' };
  function Row({ row }: { row: typeof session }) {
    Actions.useSessionContextMenu(row);
    return null;
  }
  act(() => {
    tree = create(
      React.createElement(
        Actions.SessionActionsProvider,
        { value },
        React.createElement(Row, { row: session }),
        React.createElement(Row, { row: other })
      )
    );
  });
  expect(seen.get(session.session_id)).toBe(live);
  expect(seen.get('s-other')).toBeNull();
});
