/**
 * The session actions sheet's rules (COR-148) — pure, so every rule has a test.
 *
 * `SessionActionsSheet` puts four rows above Rename · Share · …:
 *   1. Open change request — `OpenCRSheet` on the session's change request
 *      (its diff base falls back to the project's default branch). A project
 *      API call, so it works for any session that carries its own branch.
 *   2. View changes — the session's diff, read from the runtime's
 *      `/vcs/diff?mode=branch` (web `useSessionChanges`: the working tree plus
 *      every commit this branch carries over its base). Needs the live
 *      runtime, so only the open thread shows it.
 *   3. Files — the project's Files page, pushed as a sub-page over the
 *      thread (`page:files-nav`), so back returns to that thread. A project
 *      API page, so it needs no live runtime: shown for the open thread even
 *      when the sandbox is asleep.
 *   4. Compact — the runtime's summarize call (`useSummarizeRuntimeSession`). Needs the
 *      live runtime, one that serves `session.compact` (not pi), and never
 *      runs while the session works.
 *
 * Below them, beside Rename and Share: Pin and Archive (KRTX-2418), which
 * change only the viewer's own list (`sessionListActions`).
 *
 * No React / React Native import.
 */

import type { SessionListChange } from './session-cache-write';

// ─── Changes ─────────────────────────────────────────────────────────────────

export type ChangeStatus = 'added' | 'deleted' | 'modified';

/** One entry of the runtime's `/vcs/diff` answer (the SDK's `VcsFileDiff`). */
export interface VcsFileChange {
  file: string;
  patch?: string;
  additions: number;
  deletions: number;
  status?: ChangeStatus;
}

export interface ChangedFile {
  /** Repository-relative path, e.g. `src/app/page.tsx`. */
  path: string;
  /** The part you read: `page.tsx`. */
  name: string;
  /** The part you skim: `src/app`. Empty at the repository root. */
  dir: string;
  status: ChangeStatus;
  additions: number;
  deletions: number;
  /** The file's unified diff. Empty for a binary or an oversized file. */
  patch: string;
}

export interface ChangesSummary {
  files: ChangedFile[];
  count: number;
  additions: number;
  deletions: number;
}

const STATUSES: readonly ChangeStatus[] = ['added', 'deleted', 'modified'];

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Splits `src/app/page.tsx` into `{ name: 'page.tsx', dir: 'src/app' }`. */
export function splitChangePath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return { name: path, dir: '' };
  return { name: path.slice(slash + 1) || path, dir: path.slice(0, slash) };
}

/**
 * The runtime's answer → the sheet's list. Tolerates a malformed body (the
 * endpoint is a runtime proxy): anything that is not an array is no changes,
 * entries without a path are dropped, a path listed twice keeps its first
 * entry. Sorted by path, so the list never reorders between two reads.
 */
export function summarizeSessionChanges(raw: unknown): ChangesSummary {
  const files: ChangedFile[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw)) {
    for (const entry of raw as Partial<VcsFileChange>[]) {
      const path = typeof entry?.file === 'string' ? entry.file.trim() : '';
      if (!path || seen.has(path)) continue;
      seen.add(path);
      const status = STATUSES.includes(entry.status as ChangeStatus)
        ? (entry.status as ChangeStatus)
        : 'modified';
      files.push({
        path,
        ...splitChangePath(path),
        status,
        additions: count(entry.additions),
        deletions: count(entry.deletions),
        patch: typeof entry.patch === 'string' ? entry.patch : '',
      });
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    additions += f.additions;
    deletions += f.deletions;
  }
  return { files, count: files.length, additions, deletions };
}

/** "1 file" / "3 files". */
export function changedFilesLabel(n: number): string {
  return `${n} ${n === 1 ? 'file' : 'files'}`;
}

/**
 * The file's patch in the shape `PatchDiffView` parses: it splits on
 * `diff --git a/… b/…` headers. A patch without one (an old OpenCode
 * transcript holds some built with the `diff` library: `Index:` / `===` /
 * `---` / `+++`) gets it, so the hunks are not dropped.
 */
export function patchForFile(file: Pick<ChangedFile, 'path' | 'patch'>): string {
  const patch = file.patch;
  if (!patch.trim()) return '';
  if (/^diff --git /m.test(patch)) return patch;
  return `diff --git a/${file.path} b/${file.path}\n${patch}`;
}

// ─── Rows ────────────────────────────────────────────────────────────────────

/** Is the sheet's session the thread on screen? The tab store keys a thread by
 *  its runtime session id; ProjectScreen resolves a row by either id, so this does too. */
export function isOpenThreadSession(
  session: { session_id: string; runtime_session_id?: string | null },
  activeSessionId: string | null,
): boolean {
  if (!activeSessionId) return false;
  return (
    session.runtime_session_id === activeSessionId ||
    session.session_id === activeSessionId
  );
}

/**
 * The menu session's sub-agent count: the open thread's (`subAgents`, read
 * for its project session) when the menu is for that project session, also
 * while a runtime sub-session of it is on screen (KRTX-5564); else 0.
 */
export function subAgentCountFor(
  session: { session_id: string },
  subAgents: { sessionId: string | null; count: number },
): number {
  return session.session_id === subAgents.sessionId ? subAgents.count : 0;
}

/** The branch a session's change request merges into: its base, else `main` (web). */
export function changeRequestBaseRef(session: { base_ref: string | null | undefined }): string {
  return session.base_ref?.trim() || 'main';
}

/**
 * What Open change request sends to the session — web's prompt
 * (`session-changes-shared.tsx` `useOpenChangeRequest`), word for word: the
 * agent commits the session's work and runs `kortix cr open` into `baseRef`.
 */
export function openChangeRequestPrompt(baseRef: string): string {
  return `Load the kortix-system skill and read about Versions & Change Requests. Then review the changes in this session, commit them, and open a change request to merge into \`${baseRef}\`. Give it a clear title and a description of what changed and why.`;
}

export interface ActionRowState {
  visible: boolean;
  /** A disabled row stays visible, dimmed, and ignores taps. */
  enabled: boolean;
  /** Trailing muted text: a count, or why the row is disabled. */
  value?: string;
}

export interface SessionActionRowsInput {
  /** The sheet's session is the thread on screen. */
  isOpenThread: boolean;
  /** The thread's runtime is reachable (the sandbox URL is known). */
  hasRuntime: boolean;
  /** The viewer may manage the session (`can_manage_lifecycle !== false`). */
  canManageLifecycle: boolean;
  /** The viewer may open a change request: project.write + project.gitops.push (`changeRequestControlsFrom`). */
  canOpenChangeRequest: boolean;
  /** The runtime serves `session.compact` (`useRuntimeSupports`); pi does not. */
  canCompact: boolean;
  changes: { pending: boolean; error: boolean; count: number };
  /** The session is working (`busy` or `retry`). */
  busy: boolean;
  /** A compaction of this session is running. */
  compacting: boolean;
  /** The sheet's session's sub-agent count (`subAgentCountFor`). */
  subAgents: number;
}

export interface SessionActionRows {
  subAgents: ActionRowState;
  openChangeRequest: ActionRowState;
  viewChanges: ActionRowState;
  files: ActionRowState;
  compact: ActionRowState;
}

const HIDDEN: ActionRowState = { visible: false, enabled: false };

export function sessionActionRows(input: SessionActionRowsInput): SessionActionRows {
  const live = input.isOpenThread && input.hasRuntime;

  // Subagents (KRTX-5564): the header's count moved here. Shown only while
  // the session has sub-agents, so the row never opens an empty list. Only
  // the open thread's project session has a count (`subAgentCountFor`), a
  // runtime sub-session on screen included: the list needs no runtime.
  const subAgents: ActionRowState =
    input.subAgents > 0 ? { visible: true, enabled: true, value: String(input.subAgents) } : HIDDEN;

  // Web shows "Propose changes" only while the session has changes; so does
  // this row. It needs the changes read, so only for the thread on screen.
  const { pending: changesPending, error: changesError, count: changesCount } = input.changes;
  const openChangeRequest: ActionRowState =
    live && input.canOpenChangeRequest && !changesPending && !changesError && changesCount > 0 ? { visible: true, enabled: true } : HIDDEN;

  let viewChanges: ActionRowState = HIDDEN;
  if (live) {
    const { pending, error, count: n } = input.changes;
    // Unknown (loading) and failed reads stay tappable: the pushed view shows
    // the loader or the error with Try again. Only a read that says zero disables.
    if (pending || error) viewChanges = { visible: true, enabled: true };
    else if (n === 0) viewChanges = { visible: true, enabled: false, value: 'No changes' };
    else viewChanges = { visible: true, enabled: true, value: changedFilesLabel(n) };
  }

  // Files is pushed over the open thread; the page needs no runtime.
  const files: ActionRowState = input.isOpenThread ? { visible: true, enabled: true } : HIDDEN;

  let compact: ActionRowState = HIDDEN;
  if (live && input.canManageLifecycle && input.canCompact) {
    if (input.compacting) compact = { visible: true, enabled: false, value: 'Compacting…' };
    else if (input.busy) compact = { visible: true, enabled: false, value: 'Working' };
    else compact = { visible: true, enabled: true };
  }

  return { subAgents, openChangeRequest, viewChanges, files, compact };
}

// ─── Pin and archive (KRTX-2418) ─────────────────────────────────────────────

/** A Pin or Archive row's action. Its strings: `sessions.<action>`, `sessions.<action>Done`, `sessions.<action>Failed`. */
export type SessionListAction = 'pin' | 'unpin' | 'archive' | 'unarchive';

/**
 * The Pin and Archive rows, by the viewer's own state of the session: Unpin
 * while pinned, Unarchive while archived. Every viewer who can open the
 * session gets both: they change only the viewer's own list. `null` when the
 * row carries no `pinned_at` at all: the server keeps no list state for this
 * caller (web's rule), or it predates the feature.
 */
export function sessionListActions(session: {
  pinned_at?: string | null;
  archived_at?: string | null;
}): { pin: 'pin' | 'unpin'; archive: 'archive' | 'unarchive' } | null {
  if (session.pinned_at === undefined) return null;
  return { pin: session.pinned_at ? 'unpin' : 'pin', archive: session.archived_at ? 'unarchive' : 'archive' };
}

/** The change an action sends: `PUT …/pin {pinned}` or `PUT …/archive {archived}`. */
export function sessionListChange(action: SessionListAction): SessionListChange {
  if (action === 'pin' || action === 'unpin') return { pinned: action === 'pin' };
  return { archived: action === 'archive' };
}

// ─── Native menus (iOS) ──────────────────────────────────────────────────────

/** One action of the session menu. `pin` … `unarchive` are `SessionListAction`s. */
export type SessionMenuActionId =
  | SessionListAction
  | 'subagents'
  | 'rename'
  | 'share'
  | 'view-changes'
  | 'open-cr'
  | 'files'
  | 'compact'
  | 'restart'
  | 'stop'
  | 'delete';

export interface SessionMenuItem {
  id: SessionMenuActionId;
  /** Verb first, one verb per action. */
  title: string;
  /** An SF Symbol name. */
  systemImage: string;
  /** The second line under the title (UIKit only): a count, or why the row is disabled. */
  subtitle?: string;
  disabled?: boolean;
  /** Red: Delete only. */
  destructive?: boolean;
}

export interface SessionMenuInput {
  rows: SessionActionRows;
  /** `sessionListActions(session)`: `null` hides Pin and Archive. */
  listActions: ReturnType<typeof sessionListActions>;
  /** `can_manage_lifecycle !== false`: Restart sandbox, Stop and Delete. */
  canManageLifecycle: boolean;
  /** `sessionDisplayStatus(session) === 'running'`: Stop. */
  running: boolean;
  /** Titles from i18n (the Pin and Archive rows' `sessions.<action>`). */
  titles?: Partial<Record<SessionMenuActionId, string>>;
}

const MENU_TITLES: Record<SessionMenuActionId, string> = {
  pin: 'Pin',
  unpin: 'Unpin',
  archive: 'Archive',
  unarchive: 'Unarchive',
  rename: 'Rename',
  share: 'Share',
  subagents: 'Subagents',
  'view-changes': 'View changes',
  'open-cr': 'Open change request',
  files: 'Open files',
  compact: 'Compact',
  restart: 'Restart sandbox',
  stop: 'Stop',
  delete: 'Delete',
};

const MENU_SYMBOLS: Record<SessionMenuActionId, string> = {
  pin: 'pin',
  unpin: 'pin.slash',
  archive: 'archivebox',
  unarchive: 'archivebox',
  rename: 'pencil',
  share: 'square.and.arrow.up',
  subagents: 'point.3.connected.trianglepath.dotted',
  'view-changes': 'plus.forwardslash.minus',
  'open-cr': 'arrow.triangle.pull',
  files: 'folder',
  compact: 'rectangle.compress.vertical',
  restart: 'arrow.counterclockwise',
  stop: 'stop',
  delete: 'trash',
};

/**
 * The iOS session menu (the thread header's `···` pull-down and the drawer
 * and Sessions page rows' context menu), as inline sections — a divider
 * between each:
 *   1. Pin or Unpin · Rename · Share · Archive or Unarchive (the session itself)
 *   2. Subagents · View changes · Open change request · Open files · Compact
 *      (its work, the open thread only: `sessionActionRows`)
 *   3. Restart sandbox · Stop (lifecycle permission; Stop while running)
 *   4. Delete, red, alone (lifecycle permission)
 * The same rules as the sheet's rows, so both show the same actions. A
 * disabled row keeps its reason as the subtitle. Empty sections are dropped.
 */
export function sessionMenuSections(input: SessionMenuInput): SessionMenuItem[][] {
  const item = (id: SessionMenuActionId, extra?: Partial<SessionMenuItem>): SessionMenuItem => ({
    id,
    title: input.titles?.[id] ?? MENU_TITLES[id],
    systemImage: MENU_SYMBOLS[id],
    ...extra,
  });
  const fromRow = (id: SessionMenuActionId, row: ActionRowState): SessionMenuItem[] =>
    row.visible ? [item(id, { disabled: !row.enabled || undefined, subtitle: row.value })] : [];

  const session: SessionMenuItem[] = [];
  if (input.listActions) session.push(item(input.listActions.pin));
  session.push(item('rename'), item('share'));
  if (input.listActions) session.push(item(input.listActions.archive));

  const work = [
    ...fromRow('subagents', input.rows.subAgents),
    ...fromRow('view-changes', input.rows.viewChanges),
    ...fromRow('open-cr', input.rows.openChangeRequest),
    ...fromRow('files', input.rows.files),
    ...fromRow('compact', input.rows.compact),
  ];

  const lifecycle: SessionMenuItem[] = [];
  if (input.canManageLifecycle) {
    lifecycle.push(item('restart'));
    if (input.running) lifecycle.push(item('stop'));
  }

  const danger = input.canManageLifecycle ? [item('delete', { destructive: true })] : [];

  return [session, work, lifecycle, danger].filter((section) => section.length > 0);
}
