/**
 * useSessionActions — what a session's actions DO, apart from how they are
 * shown. Two hosts show them:
 *
 *   - `SessionActionsSheet`, the bottom sheet: Android, and an iOS binary
 *     without the native menu modules. It also hosts the pushed sub-pages
 *     (Rename form, Share, View changes).
 *   - The iOS system menus (owner, 2026-12-08):
 *     the thread header's `···` is a pull-down `UIMenu` (`NativeMenuButton`
 *     in `ProjectHeaderActions`), and a long press on a drawer or Sessions
 *     page row lifts it into a context menu (`NativeContextMenu`).
 *
 * Both read the same items (`sessionMenuSections` over `sessionActionRows`
 * and `sessionListActions`, `lib/session/session-actions.ts`) and run the
 * same mutations from here: Pin and Archive, Restart and Stop, Delete,
 * Compact, Open change request, Rename.
 *
 * From a native menu (`run`), every follow-up is native too:
 *   - Pin, Archive, Restart, Stop, Open change request run at once and toast.
 *   - Rename is `Alert.prompt`, seeded with the current title.
 *   - Delete, Compact, Archive, Restart and Stop confirm in `Alert.alert`
 *     (`confirmCriticalSessionAction`; the destructive buttons are red).
 *   - Share and View changes open the sheet straight on that page
 *     (`openSheet`); Open files pushes the Files page (`onOpenFiles`);
 *     Subagents opens the sub-agent list (`onOpenSubAgents`).
 *
 * `SessionActionsProvider` hands ProjectScreen's one instance (plus the open
 * thread's session) to the header and the rows, so neither threads a prop
 * through the drawer's memoized renderers. Its value is stable; the live
 * state is a store the open thread's row, the header and the sheet subscribe
 * to. `SessionActionsLiveBridge`, a leaf under the provider, reads the
 * runtime and writes that store, so ProjectScreen never re-renders on a busy
 * flip, a compaction or a diff refetch. Outside the provider the rows keep
 * their sheet. The sheet takes the same instance as a prop.
 */
import * as React from 'react';
import { Alert } from 'react-native';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { REVIEW_CONTROL_ACTIONS, changeRequestControlsFrom } from '@kortix/sdk';
import { useCans, useSummarizeRuntimeSession } from '@kortix/sdk/react';

import { useToast } from '@/components/kortix/toast-provider';
import { useSessionRuntime } from '@/components/session/SessionRuntime';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { useSessionChanges } from '@/hooks/useSessionChanges';
import { haptics } from '@/lib/haptics';
import { cachedSessionRow, projectKeys, sessionListKeys } from '@/lib/projects/hooks';
import {
  deleteProjectSession,
  restartProjectSession,
  setSessionArchived,
  setSessionPinned,
  stopProjectSession,
  updateProjectSession,
  type ProjectSession,
  type SessionListState,
} from '@/lib/projects/projects-client';
import { useRuntimeSupports } from '@/lib/session/runtime-capabilities';
import {
  changeRequestBaseRef,
  isOpenThreadSession,
  openChangeRequestPrompt,
  sessionActionRows,
  sessionListActions,
  sessionListChange,
  sessionMenuSections,
  subAgentCountFor,
  type SessionListAction,
  type SessionMenuActionId,
  type SessionMenuItem,
} from '@/lib/session/session-actions';
import {
  applyToSessionCache,
  listStateAfter,
  mergeRenamed,
  renameInRows,
  withoutSession,
  writeListState,
  writeSessionLists,
} from '@/lib/session/session-cache-write';
import { sessionDisplayStatus, sessionDisplayTitle } from '@/lib/session/session-list';
import { sessionStatus as readSessionStatus, useSessionStatus } from '@/lib/session/session-store';
import { createRowStore, type RowStore } from '@/lib/session/turn-row-store';
import { useSessionPromptRequestStore } from '@/stores/session-prompt-request-store';
import { useTabStore } from '@/stores/tab-store';

/** A session that is not the open thread: no changes read. */
const NO_CHANGES = { pending: false, error: false, count: 0 } as const;

/** `SessionRenameForm`'s limit. */
const MAX_NAME_LENGTH = 120;

/** The delete confirm's message, on every platform: a delete keeps the session restorable for 30 days. */
export const SESSION_DELETE_MESSAGE = 'Its sandbox is removed. You can restore the session for 30 days.';

/** The session actions that ask first (owner, 2026-12-08): each changes the sandbox or the list. */
export type CriticalSessionAction = 'archive' | 'restart' | 'stop';

export const CRITICAL_CONFIRM: Record<CriticalSessionAction, { title: (name: string) => string; message: string; button: string }> = {
  archive: {
    title: (name) => `Archive “${name}”?`,
    message: 'It leaves your session list. You can unarchive it later.',
    button: 'Archive',
  },
  restart: {
    title: () => 'Restart the sandbox?',
    message: 'The sandbox stops and starts again. A reply in progress stops.',
    button: 'Restart',
  },
  stop: {
    title: () => 'Stop the sandbox?',
    message: 'A reply in progress stops. Your messages stay.',
    button: 'Stop',
  },
};

/** Asks with the system alert, then runs `onConfirm`. Cancel does nothing. */
export function confirmCriticalSessionAction(
  session: ProjectSession,
  action: CriticalSessionAction,
  onConfirm: () => void
): void {
  const copy = CRITICAL_CONFIRM[action];
  Alert.alert(copy.title(sessionDisplayTitle(session)), copy.message, [
    { text: 'Cancel', style: 'cancel' },
    { text: copy.button, style: 'destructive', onPress: onConfirm },
  ]);
}

/** A sheet page a native menu opens straight to. */
export type SessionActionsPage = 'rename' | 'share' | 'changes';

export interface UseSessionActionsOptions {
  /** Open the sheet for `session` on `page` (Share and View changes from a native menu). */
  openSheet?: (session: ProjectSession, page: SessionActionsPage) => void;
  /** Push the project's Files page over the thread (Open files). */
  onOpenFiles?: () => void;
  /** Open the open thread's sub-agent list (Subagents). */
  onOpenSubAgents?: () => void;
}

/** The open thread's runtime state the rows depend on. */
export interface SessionActionsLive {
  /** The thread on screen, by its runtime session id. */
  activeSessionId: string | null;
  sandboxUrl: string | null | undefined;
  canOpenChangeRequest: boolean;
  /** The runtime serves `session.compact` (not pi). */
  canCompact: boolean;
  /** The open thread works (`busy` or `retry`). */
  busy: boolean;
  /** The open thread is compacting. */
  compacting: boolean;
  /** The open thread's changes read (`readChanges`): View changes' count and Open change request. */
  changes: { pending: boolean; error: boolean; count: number };
  /**
   * The open thread's sub-agents (`subAgentsOf`): whose they are, the open
   * thread's project session (a runtime sub-session on screen belongs to it
   * too), and how many. The Subagents row's count (`subAgentCountFor`).
   */
  subAgents: { sessionId: string | null; count: number };
}

export interface SessionActions {
  /**
   * The iOS menu's inline sections for `session`. `live` is the open
   * thread's state, `null` for any other session (its rows need none).
   */
  menuFor: (session: ProjectSession, live: SessionActionsLive | null) => SessionMenuItem[][];
  /** A native menu's action: runs it, or opens its native confirm / prompt / sheet page. */
  run: (session: ProjectSession, id: SessionMenuActionId) => void;
  /** Pin, Unpin, Archive, Unarchive: the viewer's own list only. Toasts. */
  runListAction: (session: ProjectSession, action: SessionListAction) => void;
  /** Restart sandbox or Stop. Toasts. */
  runLifecycle: (session: ProjectSession, kind: 'restart' | 'stop') => void;
  /**
   * Deletes after the caller confirmed. Resolves `false` when the server
   * refused (the row comes back), `null` when a delete already runs.
   */
  deleteSession: (session: ProjectSession) => Promise<boolean | null>;
  deletePending: boolean;
  /** Sends web's "Propose changes" prompt to the open thread. */
  requestChangeRequest: (session: ProjectSession) => void;
  /** Compacts the open thread, unless it started working meanwhile. */
  compact: (runtimeSessionId: string) => void;
}

/** No open thread: the store's state before `SessionActionsLiveBridge` writes it. */
export const NO_SESSION_ACTIONS_LIVE: SessionActionsLive = {
  activeSessionId: null,
  sandboxUrl: null,
  canOpenChangeRequest: false,
  canCompact: false,
  busy: false,
  compacting: false,
  changes: NO_CHANGES,
  subAgents: { sessionId: null, count: 0 },
};

/**
 * The open thread's runtime state. It changes on every busy flip, compaction
 * and diff refetch, so only `SessionActionsLiveBridge` reads it: the host
 * (ProjectScreen) does not re-render on those changes.
 */
function useSessionActionsLive(
  projectId: string,
  readChanges: boolean,
  subAgentsOwnerId: string | null,
  subAgentCount: number
): SessionActionsLive {
  const cans = useCans({ projectId }, REVIEW_CONTROL_ACTIONS);
  const { sandboxUrl } = useSandboxContext();
  const activeSessionId = useTabStore((s) => s.activeSessionId);
  const runtime = useSessionRuntime();
  const runtimeStatus = useSessionStatus(activeSessionId);
  const busy = runtimeStatus?.type === 'busy' || runtimeStatus?.type === 'retry';
  // The diff is re-read on every edit event. While the agent works, only the
  // first read for this thread runs (so the menu has a count); later reads
  // wait for idle, so a streaming reply does not also pay for diff refetches.
  const changesReadFor = React.useRef<string | null>(null);
  const changesLoaded = changesReadFor.current === activeSessionId;
  const changesQuery = useSessionChanges(
    readChanges && !!activeSessionId && !!runtime?.switched && (!busy || !changesLoaded)
  );
  if (changesQuery.data && activeSessionId) changesReadFor.current = activeSessionId;
  const compacting = !!activeSessionId && activeSessionId === runtime?.runtimeSessionId && runtime.isCompacting;
  const canCompact = useRuntimeSupports(sandboxUrl, 'session.compact');
  const canOpenChangeRequest = changeRequestControlsFrom(cans).canOpen;
  const changesPending = changesQuery.isPending;
  const changesError = changesQuery.isError;
  const changesCount = changesQuery.data?.count ?? 0;
  return React.useMemo<SessionActionsLive>(
    () => ({
      activeSessionId,
      sandboxUrl,
      canOpenChangeRequest,
      canCompact,
      busy,
      compacting,
      changes: { pending: changesPending, error: changesError, count: changesCount },
      subAgents: { sessionId: subAgentsOwnerId, count: subAgentCount },
    }),
    [activeSessionId, sandboxUrl, canOpenChangeRequest, canCompact, busy, compacting, changesPending, changesError, changesCount, subAgentsOwnerId, subAgentCount]
  );
}

export function useSessionActions(projectId: string, options: UseSessionActionsOptions = {}): SessionActions {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const optionsRef = React.useRef(options);
  optionsRef.current = options;

  const invalidateSessions = React.useCallback(
    () => queryClient.invalidateQueries({ queryKey: projectKeys.projectSessions(projectId) }),
    [queryClient, projectId]
  );

  // The SDK picks the model (config default, the thread's last model, then the
  // first connected one) and tracks the compaction it starts.
  const compactSession = useSummarizeRuntimeSession();

  // ── Restart and Stop ──
  const lifecycleBusy = React.useRef(new Set<string>());
  const runLifecycle = React.useCallback(
    (session: ProjectSession, kind: 'restart' | 'stop') => {
      const key = `${kind}:${session.session_id}`;
      if (lifecycleBusy.current.has(key)) return;
      lifecycleBusy.current.add(key);
      const call = kind === 'restart' ? restartProjectSession : stopProjectSession;
      void call(projectId, session.session_id)
        .then(() => {
          haptics.success();
          toast.success(kind === 'restart' ? 'Session restarting' : 'Session stopped');
        })
        .catch(() => {
          haptics.warning();
          toast.error(`Unable to ${kind} the session. Try again.`);
        })
        .finally(() => {
          lifecycleBusy.current.delete(key);
          void invalidateSessions();
        });
    },
    [projectId, toast, invalidateSessions]
  );

  // ── Pin and archive (KRTX-2418): the viewer's own list only ──
  const writeListStateEverywhere = React.useCallback(
    (sessionId: string, state: SessionListState) =>
      writeSessionLists(queryClient, sessionListKeys(queryClient, projectId), (cached, key) =>
        writeListState(cached, key, sessionId, state)
      ),
    [queryClient, projectId]
  );
  const listState = useMutation({
    mutationFn: ({ sessionId, action }: { sessionId: string; action: SessionListAction }) => {
      const change = sessionListChange(action);
      return 'pinned' in change
        ? setSessionPinned(projectId, sessionId, change.pinned)
        : setSessionArchived(projectId, sessionId, change.archived);
    },
    onMutate: async ({ sessionId, action }) => {
      // A refetch in flight would land the old state over the new one.
      await queryClient.cancelQueries({ queryKey: projectKeys.projectSessions(projectId) });
      const row = cachedSessionRow(queryClient, projectId, sessionId) ?? {};
      const state = listStateAfter(row, sessionListChange(action), new Date().toISOString());
      return { undo: writeListStateEverywhere(sessionId, state) };
    },
    onSuccess: (state, { sessionId, action }) => {
      writeListStateEverywhere(sessionId, state);
      haptics.success();
      // An archived session leaves the list: Undo brings it back.
      toast.success(
        t(`sessions.${action}Done`),
        action === 'archive'
          ? {
              action: {
                label: t('sessions.undo'),
                kind: 'undo',
                onPress: () => {
                  listState.mutate({ sessionId, action: 'unarchive' });
                },
              },
            }
          : undefined
      );
    },
    onError: (_error, { action }, context) => {
      context?.undo();
      haptics.warning();
      toast.error(t(`sessions.${action}Failed`));
    },
    // The server stays the source: the list drops an archived row, and the
    // Pinned and Archived views take theirs in the server's order.
    onSettled: () => {
      void invalidateSessions();
    },
  });
  const listMutate = listState.mutate;
  const runListAction = React.useCallback(
    (session: ProjectSession, action: SessionListAction) => listMutate({ sessionId: session.session_id, action }),
    [listMutate]
  );

  // ── Rename (the native prompt; the sheet has `SessionRenameForm`) ──
  const rename = useMutation({
    mutationFn: ({ sessionId, name }: { sessionId: string; name: string }) =>
      updateProjectSession(projectId, sessionId, { name }),
    onMutate: async ({ sessionId, name }) => {
      await queryClient.cancelQueries({ queryKey: projectKeys.projectSessions(projectId) });
      const undo = writeSessionLists(queryClient, sessionListKeys(queryClient, projectId), (cached) =>
        applyToSessionCache<ProjectSession>(cached, (rows) => renameInRows(rows, sessionId, name))
      );
      return { undo };
    },
    onSuccess: (updated) => {
      writeSessionLists(queryClient, sessionListKeys(queryClient, projectId), (cached) =>
        applyToSessionCache<ProjectSession>(cached, (rows) => mergeRenamed(rows, updated))
      );
      haptics.success();
    },
    onError: (_error, _vars, context) => {
      context?.undo();
      haptics.warning();
      toast.error('Unable to rename the session. Try again.');
    },
    onSettled: () => {
      void invalidateSessions();
    },
  });
  const renameMutate = rename.mutate;
  const promptRename = React.useCallback(
    (session: ProjectSession) => {
      const current = sessionDisplayTitle(session);
      Alert.prompt(
        'Rename session',
        undefined,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Rename',
            onPress: (value?: string) => {
              const name = (value ?? '').trim().slice(0, MAX_NAME_LENGTH);
              // Unchanged: the custom name, or the automatic title left as it was.
              if (name === (session.custom_name ?? '') || (!session.custom_name && name === current)) return;
              renameMutate({ sessionId: session.session_id, name });
            },
          },
        ],
        'plain-text',
        current
      );
    },
    [renameMutate]
  );

  // ── Delete ──
  const deleteMutation = useMutation({
    mutationFn: (session: ProjectSession) => deleteProjectSession(projectId, session.session_id),
  });
  const deleteMutateAsync = deleteMutation.mutateAsync;
  // Set from the call: `isPending` flips only once the request starts, after
  // the list write below, and a second call in between would delete twice.
  const deletingRef = React.useRef(false);
  const deleteSession = React.useCallback(
    async (session: ProjectSession): Promise<boolean | null> => {
      if (deletingRef.current) return null;
      deletingRef.current = true;
      let undo = () => {};
      try {
        // The row leaves the drawer and the Sessions page now, and comes back
        // if the server refuses. A refetch in flight would put it back first,
        // so it is cancelled. Paged lists and children only (keys longer than
        // the flat list's): the flat one names the open thread, which keeps
        // its title until the delete succeeds.
        const listKeys = sessionListKeys(queryClient, projectId).filter((key) => key.length > 2);
        await queryClient.cancelQueries({ queryKey: projectKeys.projectSessions(projectId) });
        undo = writeSessionLists(queryClient, listKeys, (cached) =>
          applyToSessionCache<ProjectSession>(cached, (rows) => withoutSession(rows, session.session_id))
        );
        await deleteMutateAsync(session);
        // Drop the session's tab, so the store never points at a deleted
        // session: closing the open thread's tab clears `activeSessionId`,
        // and the project stack's view route pops itself back to home.
        const tabs = useTabStore.getState();
        const rootId = session.runtime_session_id;
        if (rootId) {
          tabs.closeTab(rootId);
        } else if (tabs.activeSessionId === session.session_id) {
          tabs.navigateToSession(null);
        }
        haptics.success();
        toast.success('Session deleted');
        return true;
      } catch {
        undo();
        haptics.warning();
        return false;
      } finally {
        deletingRef.current = false;
        void invalidateSessions();
      }
    },
    [deleteMutateAsync, projectId, queryClient, toast, invalidateSessions]
  );

  // ── Open change request · Compact (the open thread) ──
  const requestChangeRequest = React.useCallback(
    (session: ProjectSession) => {
      const target = useTabStore.getState().activeSessionId;
      if (!target || !isOpenThreadSession(session, target)) return;
      useSessionPromptRequestStore.getState().requestSend(target, openChangeRequestPrompt(changeRequestBaseRef(session)));
      haptics.success();
      toast.success('Asked your agent to propose these changes for review.');
    },
    [toast]
  );

  const compactMutate = compactSession.mutate;
  const compact = React.useCallback(
    (runtimeSessionId: string) => {
      // The session may have started working while the confirm was up.
      const status = readSessionStatus(runtimeSessionId);
      if (status?.type === 'busy' || status?.type === 'retry') {
        haptics.warning();
        toast.error('The session is working. Compact it when it stops.');
        return;
      }
      haptics.medium();
      // No progress or success toast: the thread's compaction divider is the progress.
      compactMutate(
        { sessionId: runtimeSessionId },
        {
          onError: (error) => {
            haptics.warning();
            toast.error(error instanceof Error && error.message ? error.message : 'Unable to compact the session. Try again.');
          },
        }
      );
    },
    [compactMutate, toast]
  );

  // ── The native menu ──
  // Pure in its inputs: the open thread's state arrives as `live`, so the
  // callback stays stable while the thread streams.
  const menuFor = React.useCallback(
    (session: ProjectSession, live: SessionActionsLive | null) => {
      const isOpenThread = !!live && isOpenThreadSession(session, live.activeSessionId);
      const canManageLifecycle = session.can_manage_lifecycle !== false;
      const listActions = sessionListActions(session);
      return sessionMenuSections({
        rows: sessionActionRows({
          isOpenThread,
          hasRuntime: !!live?.sandboxUrl,
          canManageLifecycle,
          canOpenChangeRequest: !!live?.canOpenChangeRequest,
          canCompact: !!live?.canCompact,
          changes: live?.changes ?? NO_CHANGES,
          busy: !!live?.busy,
          compacting: !!live?.compacting,
          subAgents: live ? subAgentCountFor(session, live.subAgents) : 0,
        }),
        listActions,
        canManageLifecycle,
        running: sessionDisplayStatus(session) === 'running',
        titles: listActions
          ? { [listActions.pin]: t(`sessions.${listActions.pin}`), [listActions.archive]: t(`sessions.${listActions.archive}`) }
          : undefined,
      });
    },
    [t]
  );

  const run = React.useCallback(
    (session: ProjectSession, id: SessionMenuActionId) => {
      haptics.tap();
      const { openSheet, onOpenFiles, onOpenSubAgents } = optionsRef.current;
      switch (id) {
        case 'pin':
        case 'unpin':
        case 'unarchive':
          runListAction(session, id);
          return;
        case 'archive':
          confirmCriticalSessionAction(session, 'archive', () => runListAction(session, 'archive'));
          return;
        case 'rename':
          promptRename(session);
          return;
        case 'share':
          openSheet?.(session, 'share');
          return;
        case 'view-changes':
          openSheet?.(session, 'changes');
          return;
        case 'files':
          onOpenFiles?.();
          return;
        case 'subagents':
          onOpenSubAgents?.();
          return;
        case 'open-cr':
          requestChangeRequest(session);
          return;
        case 'compact': {
          const target = useTabStore.getState().activeSessionId;
          if (!target || !isOpenThreadSession(session, target)) return;
          Alert.alert(
            'Compact session?',
            'Older messages are summarized into a short recap to free up context. Recent messages stay as they are.',
            [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Compact', onPress: () => compact(target) },
            ]
          );
          return;
        }
        case 'restart':
        case 'stop':
          confirmCriticalSessionAction(session, id, () => runLifecycle(session, id));
          return;
        case 'delete':
          Alert.alert(`Delete “${sessionDisplayTitle(session)}”?`, SESSION_DELETE_MESSAGE, [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Delete',
              style: 'destructive',
              onPress: () => {
                haptics.medium();
                void deleteSession(session).then((deleted) => {
                  if (deleted === false) toast.error('Unable to delete. Check your connection and try again.');
                });
              },
            },
          ]);
          return;
      }
    },
    [runListAction, promptRename, requestChangeRequest, compact, runLifecycle, deleteSession, toast]
  );

  return React.useMemo(
    () => ({
      menuFor,
      run,
      runListAction,
      runLifecycle,
      deleteSession,
      deletePending: deleteMutation.isPending,
      requestChangeRequest,
      compact,
    }),
    [menuFor, run, runListAction, runLifecycle, deleteSession, deleteMutation.isPending, requestChangeRequest, compact]
  );
}

// ─── The project's one instance ──────────────────────────────────────────────

/** What the header and the rows read live: the open thread's state and its project session. */
export interface SessionMenuSnapshot {
  live: SessionActionsLive;
  /** The open thread's project session: the header `···` menu's session. */
  activeSession: ProjectSession | null;
}

/** A tiny subscribable store (`createRowStore`'s shape). */
export interface SessionMenuStore {
  get(): SessionMenuSnapshot;
  subscribe(listener: () => void): () => void;
}

/**
 * Stable for the provider's lifetime: a new value would re-render every
 * drawer and Sessions page row. The open thread's state changes on every busy
 * flip, compaction, list poll and diff refetch, so it lives in `store`; each
 * consumer subscribes to the slice it needs.
 */
export interface SessionActionsContextValue {
  /** Calls the latest instance's `menuFor`. */
  menuFor: SessionActions['menuFor'];
  /** Calls the latest instance's `run`. */
  run: SessionActions['run'];
  store: SessionMenuStore;
}

const SessionActionsContext = React.createContext<SessionActionsContextValue | null>(null);

export const SessionActionsProvider = SessionActionsContext.Provider;

/** ProjectScreen's instance; `null` outside a project screen (the caller keeps its sheet). */
export function useSessionActionsContext(): SessionActionsContextValue | null {
  return React.useContext(SessionActionsContext);
}

/**
 * The provider's value for `actions` (ProjectScreen's one instance): one
 * object for the screen's lifetime, `menuFor` and `run` through a ref. The
 * live state is written to `store` by `SessionActionsLiveBridge`, not here,
 * so the host never subscribes to the runtime.
 */
export function useSessionActionsProviderValue(
  actions: SessionActions
): SessionActionsContextValue & { store: RowStore<SessionMenuSnapshot> } {
  const actionsRef = React.useRef(actions);
  actionsRef.current = actions;
  const [value] = React.useState(() => ({
    store: createRowStore<SessionMenuSnapshot>({ live: NO_SESSION_ACTIONS_LIVE, activeSession: null }),
    menuFor: ((session, live) => actionsRef.current.menuFor(session, live)) as SessionActions['menuFor'],
    run: ((session, id) => actionsRef.current.run(session, id)) as SessionActions['run'],
  }));
  return value;
}

/**
 * Reads the open thread's runtime state (busy, compaction, its changes) and
 * writes it to the provider's store. A leaf: a busy flip or a diff refetch
 * re-renders this component and the store's subscribers (the header menu,
 * the open thread's row, the sheet), never the host screen.
 */
export const SessionActionsLiveBridge = React.memo(function SessionActionsLiveBridge({
  store,
  projectId,
  readChanges,
  activeSession,
  subAgents,
}: {
  store: RowStore<SessionMenuSnapshot>;
  projectId: string;
  /** Read the open thread's changes up front (the iOS header menu's View changes count). */
  readChanges: boolean;
  /** The open thread's project session: the header `···` menu's session. */
  activeSession: ProjectSession | null;
  /** `activeSession`'s sub-agent count (ProjectScreen's `subAgentsOf`). */
  subAgents: number;
}) {
  const live = useSessionActionsLive(projectId, readChanges, activeSession?.session_id ?? null, subAgents);
  const snapshot = React.useMemo(() => ({ live, activeSession }), [live, activeSession]);
  React.useLayoutEffect(() => store.set(snapshot), [store, snapshot]);
  return null;
});

/** Every change of the snapshot: the header menu, which shows the open thread. */
export function useSessionMenuSnapshot(ctx: SessionActionsContextValue | null): SessionMenuSnapshot | null {
  const subscribe = ctx?.store.subscribe ?? noSubscribe;
  const get = ctx ? ctx.store.get : nullSnapshot;
  return React.useSyncExternalStore(subscribe, get, get);
}

const noSubscribe = () => () => {};
const nullSnapshot = () => null;

/**
 * The native context menu's props for one row: the actions, flattened with
 * their section index, and the handler. Stable while the row's session and
 * the menu's inputs are unchanged.
 *
 * Only the open thread's row reads the live state: every other row selects
 * `null` from the store, so a busy flip or a diff refetch re-renders that one
 * row, not the list.
 *
 * A screen reader cannot open the context menu with a long press, so the
 * same actions are also the row's named accessibility actions
 * (`accessibilityActions`: VoiceOver's Actions rotor, verb-first titles), run
 * through the same `run` (`runAccessibilityAction`). A disabled menu action is
 * left out.
 */
export function useSessionContextMenu(session: ProjectSession) {
  const ctx = useSessionActionsContext();
  const menuFor = ctx?.menuFor;
  const run = ctx?.run;
  const subscribe = ctx?.store.subscribe ?? noSubscribe;
  const selectLive = () => {
    const live = ctx?.store.get().live;
    // The owner of a runtime sub-session on screen too: its Subagents row.
    return live && (isOpenThreadSession(session, live.activeSessionId) || subAgentCountFor(session, live.subAgents) > 0)
      ? live
      : null;
  };
  const live = React.useSyncExternalStore(subscribe, selectLive, selectLive);
  const actions = React.useMemo(
    () =>
      menuFor
        ? menuFor(session, live).flatMap((section, index) =>
            // Every flag explicit, no `undefined`: the native record reads
            // plain values.
            section.map((item) => ({
              id: item.id,
              title: item.title,
              systemImage: item.systemImage,
              ...(item.subtitle ? { subtitle: item.subtitle } : null),
              destructive: !!item.destructive,
              disabled: !!item.disabled,
              section: index,
            }))
          )
        : null,
    [menuFor, session, live]
  );
  const onPressAction = React.useCallback(
    ({ nativeEvent }: { nativeEvent: { id: string } }) => run?.(session, nativeEvent.id as SessionMenuActionId),
    [run, session]
  );
  const accessibilityActions = React.useMemo(
    () => actions?.filter((action) => !action.disabled).map((action) => ({ name: action.id, label: action.title })) ?? null,
    [actions]
  );
  /** Runs a named accessibility action of this row; false when it is not one of the menu's. */
  const runAccessibilityAction = React.useCallback(
    (name: string): boolean => {
      if (!run || !accessibilityActions?.some((action) => action.name === name)) return false;
      run(session, name as SessionMenuActionId);
      return true;
    },
    [run, session, accessibilityActions]
  );
  return actions && accessibilityActions
    ? { actions, onPressAction, accessibilityActions, runAccessibilityAction }
    : null;
}
