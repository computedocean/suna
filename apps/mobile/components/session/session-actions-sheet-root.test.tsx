/**
 * SessionActionsSheet opened straight on a page by an iOS menu
 * (`present(session, { page })`): that page is the sheet's root. It shows the
 * close button, never Back to the options list. Back from a file's diff
 * still returns to View changes. The string form keeps Back to the options.
 * KRTX-5564: the options list leads with Subagents and its count while the
 * open thread has sub-agents; it closes the sheet, then opens their list.
 * Real: the sheet and `lib/session/session-actions`. Stubbed: the rest.
 */
import { afterEach, expect, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { mockGraph } from '@/lib/testing/mock-graph';

const host =
  (name: string) =>
  ({ children, ...props }: { children?: React.ReactNode }) =>
    React.createElement(name, props, children);

let sheetProps: { title?: string; titleLeading?: React.ReactElement<{ onPress: () => void }>; onDismiss?: () => void } = {};
let dismissed = 0;
// `useCloseThen`'s one slot: set before the sheet closes, taken once it has.
let afterClose: string | null = null;
let openFile: ((file: unknown) => void) | undefined;

// The open thread's state, as `SessionActionsLiveBridge` writes it to the provider's store.
const live = {
  activeSessionId: 'r-1',
  sandboxUrl: 'https://sandbox.invalid',
  canOpenChangeRequest: false,
  canCompact: false,
  busy: false,
  compacting: false,
  changes: { pending: false, error: false, count: 1 },
  // The open thread's project session's sub-agents (ProjectScreen's `subAgentsOf`).
  subAgents: { sessionId: 's-1', count: 2 },
};

await mockGraph(['@/components/session/SessionActionsSheet'], ['@/lib/session/session-actions'], {
  'components/session/use-session-actions': {
    NO_SESSION_ACTIONS_LIVE: null,
    SESSION_DELETE_MESSAGE: '',
    useSessionActionsContext: () => ({}),
    useSessionMenuSnapshot: () => ({ live, activeSession: null }),
  },
  'react-native': { View: host('view') },
  'react-native-reanimated': { default: { View: host('animated') } },
  'react-i18next': { useTranslation: () => ({ t: (key: string) => key }) },
  '@tanstack/react-query': {
    useQueryClient: () => ({ getQueryCache: () => ({ subscribe: () => () => {} }) }),
  },
  'components/kortix/sheet': {
    KortixBottomSheetModal: React.forwardRef(function Sheet(props: any, ref) {
      React.useImperativeHandle(ref, () => ({
        present() {},
        dismiss() {
          dismissed += 1;
        },
        snapToPosition() {},
        snapToIndex() {},
      }));
      sheetProps = props;
      return React.createElement('sheet', null, props.children);
    }),
    useCloseThen: () => ({
      deferAfterClose(next: string) {
        afterClose = next;
      },
      takeAfterClose: () => {
        const next = afterClose;
        afterClose = null;
        return next;
      },
    }),
    useContentSheetBottomInset: () => 0,
  },
  'components/kortix/sheet-parts': { SheetScrollView: host('scroll') },
  'components/kortix/settings-list': { SettingsGroup: host('group'), SettingsRow: host('row') },
  'components/kortix/sheet-push': { SheetBackButton: host('back'), POP_IN: undefined, PUSH_IN: undefined },
  'components/kortix/confirm-dialog': { useConfirmDialog: () => ({ confirm() {}, dialog: null }) },
  'components/kortix/pending-confirm-dialog': { PendingConfirmDialog: () => null },
  'components/session/SessionChangesView': {
    SessionChangesList: (props: { onOpenFile: (file: unknown) => void }) => {
      openFile = props.onOpenFile;
      return null;
    },
    SessionChangeFileView: () => null,
  },
  'components/session/SessionRuntime': { useSessionRuntime: () => null },
  'hooks/useSessionChanges': {
    useSessionChanges: () => ({ isPending: false, isError: false, data: { count: 1 }, refetch() {} }),
  },
  'lib/projects/hooks': { cachedSessionRow: () => undefined },
  'lib/haptics': { haptics: { medium() {}, tap() {}, warning() {} } },
  'lib/session/session-list': { sessionDisplayStatus: () => 'idle', sessionDisplayTitle: () => 'Plan' },
});
const { SessionActionsSheet } = await import('./SessionActionsSheet');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let tree: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  sheetProps = {};
  openFile = undefined;
  dismissed = 0;
  afterClose = null;
});

const session = { session_id: 's-1', runtime_session_id: 'r-1' } as any;
const actions = { deletePending: false } as any;

function mount(onOpenSubAgents?: () => void) {
  const ref = React.createRef<any>();
  act(() => {
    tree = create(<SessionActionsSheet ref={ref} projectId="p-1" actions={actions} onOpenSubAgents={onOpenSubAgents} />);
  });
  return ref;
}

test('the open thread with sub-agents: Subagents leads the options with its count, then opens their list', () => {
  let opened = 0;
  const ref = mount(() => {
    opened += 1;
  });
  act(() => ref.current.present(session));
  const rows = tree?.root.findAll((node) => String(node.type) === 'row') ?? [];
  const labels = rows.map((row) => row.props.label);
  expect(labels.filter((label) => label === 'Subagents')).toHaveLength(1);
  expect(labels[0]).toBe('Subagents');
  expect(rows[0].props.value).toBe('2');

  act(() => rows[0].props.onPress());
  // The sheet closes first; the list opens only once it has (never two overlays).
  expect(dismissed).toBe(1);
  expect(opened).toBe(0);
  act(() => sheetProps.onDismiss?.());
  expect(opened).toBe(1);
});

test('the open thread without sub-agents: no Subagents row, the other rows stay', () => {
  live.subAgents = { sessionId: 's-1', count: 0 };
  try {
    const ref = mount();
    act(() => ref.current.present(session));
    const labels = (tree?.root.findAll((node) => String(node.type) === 'row') ?? []).map((row) => row.props.label);
    expect(labels).not.toContain('Subagents');
    expect(labels).toContain('View changes');
    expect(labels).toContain('Rename');
  } finally {
    live.subAgents = { sessionId: 's-1', count: 2 };
  }
});

test('a runtime sub-session on screen: its project session keeps Subagents, the runtime rows stay off', () => {
  // A drawer tap opened a runtime child of the session's root runtime session:
  // the header `···` acts on the owning project session (`activeProjectSession`).
  live.activeSessionId = 'r-child';
  try {
    const owner = { ...session, runtime_sessions: [{ id: 'r-child', parent_id: 'r-1' }] };
    const ref = mount();
    act(() => ref.current.present(owner));
    const rows = tree?.root.findAll((node) => String(node.type) === 'row') ?? [];
    const labels = rows.map((row) => row.props.label);
    expect(labels[0]).toBe('Subagents');
    expect(rows[0].props.value).toBe('2');
    // View changes and Files act on the thread on screen: not this session's.
    expect(labels).not.toContain('View changes');
    expect(labels).not.toContain('Files');
  } finally {
    live.activeSessionId = 'r-1';
  }
});

test('another session: no Subagents row, the count is the open thread\'s', () => {
  const ref = mount();
  act(() => ref.current.present({ session_id: 's-2', runtime_session_id: 'r-2' }));
  const labels = (tree?.root.findAll((node) => String(node.type) === 'row') ?? []).map((row) => row.props.label);
  expect(labels).not.toContain('Subagents');
  expect(labels).toContain('Rename');
});

test('opened on View changes: no Back on the page; a file pushes Back, which returns to View changes', () => {
  const ref = mount();
  act(() => ref.current.present(session, { page: 'changes' }));
  expect(sheetProps.title).toBe('Changes');
  expect(sheetProps.titleLeading).toBeUndefined();

  act(() => openFile!({ name: 'a.ts', path: 'a.ts' }));
  expect(sheetProps.title).toBe('a.ts');
  expect(sheetProps.titleLeading).toBeDefined();

  act(() => sheetProps.titleLeading!.props.onPress());
  expect(sheetProps.title).toBe('Changes');
  expect(sheetProps.titleLeading).toBeUndefined();
});

test('opened on Share from a native menu: no Back to the options', () => {
  const ref = mount();
  act(() => ref.current.present(session, { page: 'share' }));
  expect(sheetProps.title).toBe('Share session');
  expect(sheetProps.titleLeading).toBeUndefined();
});

test('the string form keeps Back to the options', () => {
  const ref = mount();
  act(() => ref.current.present(session, 'share'));
  expect(sheetProps.titleLeading).toBeDefined();
  act(() => sheetProps.titleLeading!.props.onPress());
  expect(sheetProps.title).toBe('Plan');
});
