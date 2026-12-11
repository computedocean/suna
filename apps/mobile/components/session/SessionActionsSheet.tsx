/**
 * SessionActionsSheet — the shared "session ···" sheet: Rename, Share, Pin,
 * Archive, Restart sandbox, Stop (running only), and Delete for one session.
 *
 * Extracted from the Sessions page's long-press sheet (COR-140 Task 5) so the
 * thread header's `···` (`ProjectHeaderActions`, via `SessionPage`) and the
 * project drawer's session-row long-press open the exact same sheet, instead
 * of three copies of the same logic.
 *
 * Layout (board 11b): the `KortixBottomSheetModal` title row, titled with
 * the session, close at the far left (Back while Rename or Share shows); one untitled
 * group of Rename · Share (everyone: a member who may not change access reads
 * who has it and still gets Copy link / Share…, web's Share button) · Pin or
 * Unpin · Archive or Unarchive · Restart sandbox · Stop (running only, both
 * need `can_manage_lifecycle !== false`);
 * then Delete session alone in its own group, destructive. Rename and Share
 * push in place of the options (`sheet-push`), one sheet for the whole flow.
 * Delete confirms in `PendingConfirmDialog` (native alert on iOS) that opens only after the sheet has
 * closed — never two overlays at once.
 *
 * COR-148 (Jay, 2026-09-24): four rows sit above Rename, in their own
 * untitled group — Open change request · View changes · Files · Compact.
 * Subagents (KRTX-5564) leads that group while the open thread's project
 * session has sub-agents, also with a runtime sub-session of it on screen:
 * the count the thread header's chip used to show. It closes the sheet, then
 * opens the sub-agent list (`onOpenSubAgents`).
 * Files (KRTX-1636) closes the sheet, then opens the project's Files page
 * as a sub-page over the thread (`onOpenFiles`), so back returns to that
 * thread; it shows for the open thread even when the sandbox is asleep. Open change
 * request is web's "Propose changes": shown while the session has changes, it
 * closes the sheet and sends web's prompt to the thread (the agent commits and
 * runs `kortix cr open` into the session's base), queued if the agent works.
 * View changes pushes the
 * session's changed files in place (`SessionChangesList`), and a file pushes
 * its diff (`SessionChangeFileView`); disabled with "No changes" when the
 * runtime reports none. Compact confirms (`useConfirmDialog`) after the sheet
 * has closed, then calls `useSummarizeRuntimeSession`; the thread's compaction divider
 * is the progress, and only a failure toasts (web `compact-modal.tsx`).
 * Disabled while the session works, hidden when the runtime does not serve
 * `session.compact` (pi). View changes and Compact need the live
 * runtime, so they show only for the thread on screen; a drawer long press on
 * another session shows none of the four. Rules:
 * `lib/session/session-actions.ts`.
 *
 * Pin and Archive (KRTX-2418) change only the viewer's own list, so every
 * viewer who can open the session gets them, whatever its lifecycle
 * permission; a row without `pinned_at` (no list state for this caller)
 * shows neither. Each closes the sheet and runs at once: every cached list
 * shows the change (`writeListState`), the server answers, then the lists
 * refetch, so the drawer's Pinned section and the Sessions page's Archived
 * view follow. Archived offers Undo in its toast. A failure puts the rows
 * back and toasts, like Rename.
 *
 * Controlled by an imperative ref (`present(session)`), so a caller needs no
 * state of its own: mount one instance and call `ref.current?.present(session)`
 * from a tap or a long press.
 *
 * The mutations live in `useSessionActions` (owner, 2026-12-08): on iOS the
 * thread's `···` and a row's long press open the system menus instead, which
 * run the same actions, and open this sheet only for its pages —
 * `present(session, 'share')` or `present(session, { page: 'changes' })`.
 * This sheet stays the whole menu on Android and on a binary without the
 * native modules.
 */
import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import Animated from 'react-native-reanimated';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  ArchiveIcon,
  FolderOpenIcon,
  GitDiffIcon,
  GitPullRequestIcon,
  PencilIcon as Pencil,
  PushPinIcon,
  PushPinSlashIcon,
  ArrowCounterClockwiseIcon as RotateCcw,
  ShareNetworkIcon,
  SquareIcon as Square,
  StackIcon,
  TrashIcon as Trash2,
  TreeStructureIcon,
} from '@/lib/icons';

import { PendingConfirmDialog } from '@/components/kortix/pending-confirm-dialog';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { KortixBottomSheetModal, useCloseThen, useContentSheetBottomInset } from '@/components/kortix/sheet';
import { POP_IN, PUSH_IN, SheetBackButton } from '@/components/kortix/sheet-push';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { SessionChangeFileView, SessionChangesList } from '@/components/session/SessionChangesView';
import { SessionRenameForm } from '@/components/session/SessionRenameForm';
import { SessionShareForm } from '@/components/session/SessionShareForm';
import { haptics } from '@/lib/haptics';
import { useSessionChanges } from '@/hooks/useSessionChanges';
import { useSessionRuntime } from '@/components/session/SessionRuntime';
import {
  NO_SESSION_ACTIONS_LIVE,
  SESSION_DELETE_MESSAGE,
  CRITICAL_CONFIRM,
  useSessionActionsContext,
  useSessionMenuSnapshot,
  type SessionActions,
} from '@/components/session/use-session-actions';
import {
  isOpenThreadSession,
  sessionActionRows,
  sessionListActions,
  subAgentCountFor,
  type ChangedFile,
  type SessionListAction,
} from '@/lib/session/session-actions';
import { cachedSessionRow } from '@/lib/projects/hooks';
import type { ProjectSession } from '@/lib/projects/projects-client';
import { sessionDisplayStatus, sessionDisplayTitle } from '@/lib/session/session-list';

/** The sheet's view: its actions, or a form pushed over them. */
type SheetView = 'options' | 'rename' | 'share' | 'changes' | 'change-file';
const PUSHED_VIEW_TITLE: Record<Exclude<SheetView, 'options'>, string> = {
  rename: 'Rename session',
  share: 'Share session',
  changes: 'Changes',
  // The pushed file's name replaces this while one shows.
  'change-file': 'Changes',
};
/** The view Back returns to from each pushed view. */
const PARENT_VIEW: Record<Exclude<SheetView, 'options'>, SheetView> = {
  rename: 'options',
  share: 'options',
  changes: 'options',
  'change-file': 'changes',
};
/** What runs once the sheet has closed: a follow-up overlay, never two at once. */
type AfterClose = 'delete' | 'open-cr' | 'compact' | 'files' | 'subagents' | 'archive' | 'restart' | 'stop' | null;

/** A view `present` can open straight to, skipping the options. */
export type SessionActionsInitialView = 'rename' | 'share' | 'changes';

export interface SessionActionsSheetRef {
  /**
   * Open the sheet for this session. `initialView: 'rename'` (COR-140),
   * `'share'` (the People sheet's Add people, the iOS menu's Share) or
   * `'changes'` (the iOS menu's View changes) opens straight to that view
   * instead of the options list, so each has exactly one implementation.
   * The string form: Back returns to the options, same as a normal push →
   * Back. `{ page }` (the iOS menus): that page is the sheet's root, so it
   * shows the close button, never Back to the options.
   */
  present: (
    session: ProjectSession,
    initialView?: SessionActionsInitialView | { page: SessionActionsInitialView }
  ) => void;
}

export interface SessionActionsSheetProps {
  projectId: string;
  /**
   * ProjectScreen's one `useSessionActions` instance, shared with the iOS
   * menus: one delete guard, one undo mutation.
   */
  actions: SessionActions;
  /**
   * The Files row, after the sheet has closed: push the project's Files page
   * over the thread (ProjectScreen, `openSubPage('page:files-nav')`).
   */
  onOpenFiles?: () => void;
  /** The Subagents row, after the sheet has closed: open the sub-agent list. */
  onOpenSubAgents?: () => void;
}

export const SessionActionsSheet = React.forwardRef<SessionActionsSheetRef, SessionActionsSheetProps>(
  function SessionActionsSheet({ projectId, actions, onOpenFiles, onOpenSubAgents }, ref) {
    const sheetBottomInset = useContentSheetBottomInset();
    const queryClient = useQueryClient();
    const { t } = useTranslation();
    // The mutations, shared with the iOS menus (`actions`). The open
    // thread's runtime state comes from the provider's store
    // (`SessionActionsLiveBridge`): the rows below read it for that thread only.
    const live = useSessionMenuSnapshot(useSessionActionsContext())?.live ?? NO_SESSION_ACTIONS_LIVE;

    // The freshest copy of the session: a caller may have long-pressed a row
    // from a list that has since refetched, and Rename/Share should never
    // seed from a stale title or a stale sharing state. The row comes from
    // whichever cached list holds it (the drawer's sections, the Sessions
    // page, a parent's children), and the sheet re-renders on any list write
    // so a rename shows at once. No query of its own.
    const [, bumpLists] = React.useReducer((n: number) => n + 1, 0);
    React.useEffect(() => {
      // Structural sharing hands back the same data when a refetch changed
      // nothing: that write must not re-render the sheet.
      const seen = new WeakMap<object, unknown>();
      return queryClient.getQueryCache().subscribe((event) => {
        // Data writes only (a fetch result, `setQueryData`). Observer events
        // fire while ProjectScreen and the drawer render, and every poll
        // tick emits several: a bump on those re-rendered this sheet on each
        // and set state during another component's render.
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        if (event.query.queryKey[0] !== 'project-sessions') return;
        const data = event.query.state.data;
        if (seen.has(event.query) && seen.get(event.query) === data) return;
        seen.set(event.query, data);
        bumpLists();
      });
    }, [queryClient]);
    const liveRow = (session: ProjectSession) =>
      cachedSessionRow(queryClient, projectId, session.session_id) ?? session;

    const actionSheetRef = React.useRef<BottomSheetModal>(null);
    const [sheetView, setSheetView] = React.useState<SheetView>('options');
    // The view the sheet opened on: the options, or a page a native menu
    // opened directly (`present(session, { page })`). Back never leaves it.
    const [rootView, setRootView] = React.useState<SheetView>('options');
    // True once the user came back from Rename: only then the options slide in.
    const [returning, setReturning] = React.useState(false);
    const [menuSession, setMenuSession] = React.useState<ProjectSession | null>(null);
    // The file pushed over the changes list (View changes → a file).
    const [changeFile, setChangeFile] = React.useState<ChangedFile | null>(null);
    // Delete and Compact confirm in a dialog, and Open change request is its
    // own sheet: each opens only after this sheet has closed (`useCloseThen`,
    // the shared slot — set before the sheet closes, taken when it has).
    const { deferAfterClose, takeAfterClose } = useCloseThen<Exclude<AfterClose, null>>();

    // ── COR-148: Open change request · View changes · Compact ──
    // The thread on screen, keyed by its runtime session id (SessionPage's `sessionId`).
    const activeSessionId = live.activeSessionId;
    const sandboxUrl = live.sandboxUrl;
    const isOpenThread = !!menuSession && isOpenThreadSession(menuSession, activeSessionId);
    const liveSessionId = isOpenThread ? activeSessionId : null;
    // The bound session's runtime: the branch diff is read from it, so it waits for it.
    const runtime = useSessionRuntime();
    const changesQuery = useSessionChanges(isOpenThread && !!runtime?.switched);
    const isBusy = isOpenThread && live.busy;
    const isCompacting = isOpenThread && live.compacting;
    const canCompact = live.canCompact;
    const { confirm, dialog: confirmDialog } = useConfirmDialog();
    // The session a Compact tap was for, kept past the sheet's close.
    const compactTargetRef = React.useRef<{ sessionId: string } | null>(null);

    const present = React.useCallback<SessionActionsSheetRef['present']>((session, initial) => {
      haptics.medium();
      setMenuSession(session);
      const initialView = typeof initial === 'string' ? initial : initial?.page;
      if (initialView) setSheetView(initialView);
      setRootView(typeof initial === 'object' ? initial.page : 'options');
    }, []);
    React.useImperativeHandle(ref, () => ({ present }), [present]);

    React.useEffect(() => {
      if (!menuSession) return;
      actionSheetRef.current?.present();
      // Mirrors `pushView`'s own snap: Rename opens at full height so the
      // field sits clear of the keyboard, whether reached by pushing from
      // the options or, here, opened straight to it.
      if (sheetView === 'rename') actionSheetRef.current?.snapToPosition('100%');
      // Deliberately keyed on `menuSession` alone: `sheetView` changing on
      // its own (Back, a normal push) must not re-trigger `.present()`.
    }, [menuSession]);

    const [confirmDelete, setConfirmDelete] = React.useState<ProjectSession | null>(null);
    // The title of the last delete target. It is not cleared on close, so the
    // dialog keeps its text while its close animation runs.
    const [deleteTitle, setDeleteTitle] = React.useState('');
    const [deleteFailed, setDeleteFailed] = React.useState(false);

    const { compact } = actions;
    const runCompact = React.useCallback(() => {
      const target = compactTargetRef.current;
      compactTargetRef.current = null;
      // No progress or success toast: the thread's compaction divider mounts
      // at once (the SDK marks the session compacting) and becomes the
      // server's compaction turn.
      if (target) compact(target.sessionId);
    }, [compact]);

    const handleSheetDismiss = React.useCallback(() => {
      const session = menuSession;
      const next = takeAfterClose();
      setMenuSession(null);
      setSheetView('options');
      setRootView('options');
      setReturning(false);
      setChangeFile(null);
      if (!session || !next) return;
      if (next === 'delete') {
        // A delete still runs: keep its target, so its answer shows under its own title.
        if (actions.deletePending) return;
        setDeleteFailed(false);
        setDeleteTitle(sessionDisplayTitle(session));
        setConfirmDelete(session);
      } else if (next === 'open-cr') {
        actions.requestChangeRequest(session);
      } else if (next === 'files') {
        // Pushed only now, so the page animates over the thread, not under the sheet.
        onOpenFiles?.();
      } else if (next === 'subagents') {
        onOpenSubAgents?.();
      } else if (next === 'archive' || next === 'restart' || next === 'stop') {
        // Asks first (owner, 2026-12-08): the native alert on iOS, AlertDialog on Android.
        const copy = CRITICAL_CONFIRM[next];
        confirm({
          title: copy.title(sessionDisplayTitle(session)),
          description: copy.message,
          confirmLabel: copy.button,
          destructive: true,
          onConfirm: () =>
            next === 'archive' ? actions.runListAction(session, 'archive') : actions.runLifecycle(session, next),
        });
      } else if (next === 'compact') {
        confirm({
          title: 'Compact session',
          description:
            'Older messages are summarized into a short recap to free up context. Recent messages stay as they are.',
          confirmLabel: 'Compact',
          onConfirm: runCompact,
        });
      }
    }, [menuSession, confirm, runCompact, actions, takeAfterClose, onOpenFiles, onOpenSubAgents]);

    const pushView = React.useCallback((view: Exclude<SheetView, 'options'>) => {
      haptics.tap();
      setReturning(false);
      setSheetView(view);
      // Rename goes to full height (Jay, 2026-09-22): the field sits at the top,
      // clear of the keyboard, and the sheet does not resize as the keyboard moves.
      // A file's diff is long and wide: it reads at full height too.
      if (view === 'rename' || view === 'change-file') actionSheetRef.current?.snapToPosition('100%');
    }, []);
    const popView = React.useCallback(() => {
      haptics.tap();
      setReturning(true);
      // Each pushed view goes back to its parent (`PARENT_VIEW`).
      setSheetView((view) => (view === 'options' ? view : PARENT_VIEW[view]));
      // Back to the content height: index 0, the stop under the full-height one.
      actionSheetRef.current?.snapToIndex(0);
    }, []);
    const openChangeFile = React.useCallback(
      (file: ChangedFile) => {
        setChangeFile(file);
        pushView('change-file');
      },
      [pushView]
    );
    const closeThen = React.useCallback(
      (next: Exclude<AfterClose, null>) => {
        deferAfterClose(next);
        actionSheetRef.current?.dismiss();
      },
      [deferAfterClose]
    );
    const closeSheet = React.useCallback(() => actionSheetRef.current?.dismiss(), []);

    // Restart, Stop and Archive close the sheet, then ask (`closeThen` → the
    // after-close confirm). Pin, Unpin and Unarchive run at once.
    const handleRestart = React.useCallback(() => {
      if (!menuSession) return;
      haptics.tap();
      closeThen('restart');
    }, [menuSession, closeThen]);

    const handleStop = React.useCallback(() => {
      if (!menuSession) return;
      haptics.tap();
      closeThen('stop');
    }, [menuSession, closeThen]);

    // KRTX-2418: the viewer's own list only.
    const runListAction = (action: SessionListAction) => {
      if (!menuSession) return;
      haptics.tap();
      if (action === 'archive') {
        closeThen('archive');
        return;
      }
      actionSheetRef.current?.dismiss();
      actions.runListAction(menuSession, action);
    };

    // ── Delete: the dialog confirms, `useSessionActions` deletes ──
    const deleteSession = actions.deleteSession;
    const confirmDeleteSession = React.useCallback(async () => {
      if (!confirmDelete) return;
      haptics.medium();
      setDeleteFailed(false);
      const deleted = await deleteSession(confirmDelete);
      // `null`: a delete already runs (a second tap); that delete's own confirm reports it.
      if (deleted === true || deleted === null) setConfirmDelete(null);
      else if (deleted === false) setDeleteFailed(true);
    }, [confirmDelete, deleteSession]);

    const menuStatus = menuSession ? sessionDisplayStatus(menuSession) : null;
    const canManageLifecycle = menuSession?.can_manage_lifecycle !== false;
    const canOpenChangeRequest = live.canOpenChangeRequest;
    const listActions = menuSession ? sessionListActions(liveRow(menuSession)) : null;
    const topRows = sessionActionRows({
      isOpenThread,
      hasRuntime: !!sandboxUrl,
      canManageLifecycle,
      canOpenChangeRequest,
      canCompact,
      changes: {
        pending: changesQuery.isPending,
        error: changesQuery.isError,
        count: changesQuery.data?.count ?? 0,
      },
      busy: isBusy,
      compacting: isCompacting,
      subAgents: menuSession ? subAgentCountFor(menuSession, live.subAgents) : 0,
    });
    const hasTopRows =
      topRows.subAgents.visible ||
      topRows.openChangeRequest.visible || topRows.viewChanges.visible || topRows.files.visible || topRows.compact.visible;

    return (
      <>
        {/* `KortixBottomSheetModal` directly, never the `Sheet` wrapper: it
            opens at its content height and drags up to full height (the
            `100%` stop and the safe-area top inset are the component's own
            defaults). Rename and Share push in place of the options
            (`sheet-push`). */}
        <KortixBottomSheetModal
          ref={actionSheetRef}
          // The shared title row in the handle area, like every titled sheet:
          // the X, and no second handle gap above an in-content title.
          title={
            menuSession && sheetView !== 'options'
              ? sheetView === 'change-file' && changeFile
                ? changeFile.name
                : PUSHED_VIEW_TITLE[sheetView]
              : menuSession
                ? sessionDisplayTitle(menuSession)
                : 'Session'
          }
          // The root view shows the close button: on a page opened directly,
          // Back would reveal the options the user never asked for.
          titleLeading={sheetView !== rootView ? <SheetBackButton onPress={popView} /> : undefined}
          enableDynamicSizing
          enablePanDownToClose
          onDismiss={handleSheetDismiss}
          keyboardBehavior="interactive"
          keyboardBlurBehavior="restore">
          {/* One scrollable child: dynamic sizing needs it, and Share's member
              list can be taller than the screen. */}
          <SheetScrollView
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{ paddingBottom: Math.max(sheetBottomInset, 16) + 8 }}>
            {!menuSession ? null : sheetView === 'options' ? (
              <Animated.View key="options" entering={returning ? POP_IN : undefined}>
                {/* Board 11b: one group of Rename/Share/Pin/Archive/Restart/Stop, then
                    Delete alone in its own group, destructive. The 16pt
                    project edge matches the title row's inset; 18pt between
                    the two groups, the settings screens' gap. */}
                <View className="px-4" style={{ gap: 18 }}>
                  {/* COR-148: the session's work first — Subagents · Open change
                      request · View changes · Compact — in their own group on top. */}
                  {hasTopRows ? (
                    <SettingsGroup>
                      {topRows.subAgents.visible ? (
                        <SettingsRow
                          icon={TreeStructureIcon}
                          label="Subagents"
                          value={topRows.subAgents.value}
                          right={null}
                          onPress={() => {
                            haptics.tap();
                            closeThen('subagents');
                          }}
                        />
                      ) : null}
                      {topRows.openChangeRequest.visible ? (
                        <SettingsRow
                          icon={GitPullRequestIcon}
                          label="Open change request"
                          onPress={() => {
                            haptics.tap();
                            closeThen('open-cr');
                          }}
                        />
                      ) : null}
                      {topRows.viewChanges.visible ? (
                        <SettingsRow
                          icon={GitDiffIcon}
                          label="View changes"
                          value={topRows.viewChanges.value}
                          disabled={!topRows.viewChanges.enabled}
                          right={topRows.viewChanges.enabled ? undefined : null}
                          onPress={() => pushView('changes')}
                        />
                      ) : null}
                      {topRows.files.visible ? (
                        <SettingsRow
                          icon={FolderOpenIcon}
                          label="Files"
                          right={null}
                          onPress={() => {
                            haptics.tap();
                            closeThen('files');
                          }}
                        />
                      ) : null}
                      {topRows.compact.visible ? (
                        <SettingsRow
                          icon={StackIcon}
                          label="Compact"
                          value={topRows.compact.value}
                          disabled={!topRows.compact.enabled}
                          right={null}
                          onPress={() => {
                            if (!liveSessionId || !sandboxUrl) return;
                            haptics.tap();
                            compactTargetRef.current = { sessionId: liveSessionId };
                            closeThen('compact');
                          }}
                        />
                      ) : null}
                    </SettingsGroup>
                  ) : null}
                  <SettingsGroup>
                    <SettingsRow icon={Pencil} label="Rename" onPress={() => pushView('rename')} />
                    <SettingsRow icon={ShareNetworkIcon} label="Share" onPress={() => pushView('share')} />
                    {/* KRTX-2418: the viewer's own list, so no permission gate. */}
                    {listActions ? (
                      <SettingsRow
                        icon={listActions.pin === 'pin' ? PushPinIcon : PushPinSlashIcon}
                        label={t(`sessions.${listActions.pin}`)}
                        right={null}
                        onPress={() => runListAction(listActions.pin)}
                      />
                    ) : null}
                    {listActions ? (
                      <SettingsRow
                        icon={ArchiveIcon}
                        label={t(`sessions.${listActions.archive}`)}
                        right={null}
                        onPress={() => runListAction(listActions.archive)}
                      />
                    ) : null}
                    {canManageLifecycle ? (
                      <SettingsRow
                        icon={RotateCcw}
                        label="Restart sandbox"
                        right={null}
                        onPress={handleRestart}
                      />
                    ) : null}
                    {canManageLifecycle && menuStatus === 'running' ? (
                      <SettingsRow icon={Square} label="Stop" right={null} onPress={handleStop} />
                    ) : null}
                  </SettingsGroup>
                  {canManageLifecycle ? (
                    <SettingsGroup>
                      <SettingsRow
                        icon={Trash2}
                        label="Delete session"
                        destructive
                        right={null}
                        onPress={() => {
                          haptics.warning();
                          closeThen('delete');
                        }}
                      />
                    </SettingsGroup>
                  ) : null}
                </View>
              </Animated.View>
            ) : sheetView === 'changes' ? (
              // View changes: the file list. Back from a file slides it back in.
              <Animated.View key="changes" entering={returning ? POP_IN : PUSH_IN}>
                <SessionChangesList
                  summary={changesQuery.data}
                  isLoading={changesQuery.isPending}
                  isError={changesQuery.isError}
                  onRetry={() => void changesQuery.refetch()}
                  onOpenFile={openChangeFile}
                />
              </Animated.View>
            ) : sheetView === 'change-file' ? (
              <Animated.View key="change-file" entering={PUSH_IN}>
                {changeFile ? <SessionChangeFileView file={changeFile} /> : null}
              </Animated.View>
            ) : sheetView === 'rename' ? (
              <Animated.View key="rename" entering={PUSH_IN}>
                <SessionRenameForm
                  projectId={projectId}
                  session={liveRow(menuSession)}
                  onDone={closeSheet}
                />
              </Animated.View>
            ) : (
              // Share pushes in place of the options.
              <Animated.View key="share" entering={PUSH_IN}>
                <SessionShareForm projectId={projectId} session={liveRow(menuSession)} onDone={closeSheet} />
              </Animated.View>
            )}
          </SheetScrollView>
        </KortixBottomSheetModal>

        <PendingConfirmDialog
          open={!!confirmDelete}
          onOpenChange={(open) => {
            if (!open) setConfirmDelete(null);
          }}
          pending={actions.deletePending}
          title={`Delete “${deleteTitle}”?`}
          description={
            deleteFailed ? 'Unable to delete. Check your connection and try again.' : SESSION_DELETE_MESSAGE
          }
          descriptionError={deleteFailed}
          confirmLabel="Delete"
          confirmVariant="destructive"
          onConfirm={() => void confirmDeleteSession()}
        />

        {/* Compact's confirm. */}
        {confirmDialog}
      </>
    );
  }
);
