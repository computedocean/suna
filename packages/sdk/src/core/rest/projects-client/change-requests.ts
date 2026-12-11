// Change Requests — Kortix-native PR layer, version diffs, commit-push.

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';
import type { ProjectCommitFile } from './git-history';
import type { ConfigHoldReasonCode } from './config-versions';

// ---------------------------------------------------------------------------
// Change Requests — Kortix-native PR layer. Backend-agnostic: the underlying
// merge runs via apps/api/.../git.ts against whichever git host the project's
// repo URL points to.
//
// v1 is deliberately minimal — no reviews, no comments, no mirrored revision
// history. Just open / merged / closed plus the live diff against base.
// ---------------------------------------------------------------------------

export type ChangeRequestStatus = 'open' | 'merged' | 'closed';

export interface ChangeRequest {
  cr_id: string;
  account_id: string;
  project_id: string;
  number: number;
  title: string;
  description: string;
  base_ref: string;
  head_ref: string;
  status: ChangeRequestStatus;
  head_commit_sha: string | null;
  base_commit_sha: string | null;
  origin_session_id: string | null;
  created_by: string;
  merged_at: string | null;
  merged_by: string | null;
  merge_commit_sha: string | null;
  closed_at: string | null;
  closed_by: string | null;
  /** A closed request's replacement: the next request opened for the same
   *  branch, when the caller may read it. Absent on older servers. */
  superseded_by?: { cr_id: string; number: number } | null;
  /** `'auto'` when the request merged by itself (the project flag
   *  `change_request_automerge` and the agent's `project.config.automerge`).
   *  Absent on a request a person merged, one another request's merge
   *  carried, an open one, and older servers. */
  merge_mode?: 'manual' | 'auto';
  /** The outcome of auto-merge for a request an agent session opened from its
   *  own branch: merged, or held open with the check that needs a person
   *  (`code`, `reason`). Absent when auto-merge did not run (flag off, opened
   *  outside a session) and on older servers. */
  auto_merge?: {
    /** `merged`: it merged by itself. `held`: it stays open; `code` and
     *  `reason` say why. `checking`: a run is checking it now; `code` and
     *  `reason` are null and `retryable` is absent. */
    status: 'merged' | 'held' | 'checking';
    /** A stable code, e.g. `CR_AUTOMERGE_NOT_PERMITTED` or
     *  `CR_AUTOMERGE_FOREIGN_PUSH` (the branch moved outside the session's own
     *  pushes through Kortix: a person decides). Null when merged. */
    code: string | null;
    reason: string | null;
    agent: string | null;
    /** The head commit a held request was checked at. Null when merged, and
     *  when the hold came before any head was checked. */
    head_commit_sha: string | null;
    /** `held`: when that check ended. `merged`: stamped right before the
     *  merge ran. `checking`: no check has ended yet, so it is the time of
     *  this read, and it changes on every read. */
    checked_at: string;
    /** True on a transient hold: the next push to the branch checks it again.
     *  False when it needs a person. Absent on older records. */
    retryable?: boolean;
  };
  /** The commit that undid this request's merge on its base branch. The
   *  request keeps `status: 'merged'`. Absent when it was not reverted, and
   *  on older servers. */
  revert?: {
    commit_sha: string;
    reverted_by: string;
    reverted_at: string;
  };
  /** Only in the answer of `openChangeRequest`: `true` when an agent session
   *  opened again while its request from the same branch into the same base
   *  was open, and that request took the new title (HTTP 200, project flag
   *  `change_request_lifecycle`). Absent when a new request was written, on
   *  every other read, and on older servers. */
  updated?: boolean;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ChangeRequestDetailResponse {
  change_request: ChangeRequest;
}

export interface ChangeRequestDiffResponse {
  cr_id: string;
  base_ref: string;
  head_ref: string;
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  files: ProjectCommitFile[];
  files_changed: number;
  additions: number;
  deletions: number;
  patch: string;
  /** True when the server could not produce the patch text (a change whose
   *  diff outgrows the server's exec buffer, or a git timeout) — `patch` is
   *  then empty while `files` still lists what changed. Optional so clients
   *  keep working against an API that predates the flag. */
  patch_truncated?: boolean;
}

export interface ChangeRequestMergePreview {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  can_fast_forward: boolean;
  can_merge: boolean;
  conflicts: string[];
  is_up_to_date: boolean;
}

export interface VersionDiffPreview {
  from: string;
  into: string;
  from_sha: string | null;
  into_sha: string | null;
  merge_base: string | null;
  files_changed: number;
  additions: number;
  deletions: number;
  is_up_to_date: boolean;
  is_same_ref: boolean;
}

export async function getVersionDiff(
  projectId: string,
  input: { from: string; into: string },
) {
  const params = new URLSearchParams({ from: input.from, into: input.into });
  return unwrap(
    await backendApi.get<VersionDiffPreview>(
      `/workspaces/${projectId}/version-diff?${params.toString()}`,
    ),
  );
}

export interface ChangeRequestMergeResponse {
  change_request: ChangeRequest;
  merge: {
    merge_commit_sha: string;
    fast_forward: boolean;
    base_sha_before: string;
    base_sha_after: string;
  };
  /** Other open requests on the same base whose commits this merge carried; each is now merged. */
  also_merged?: Array<{ cr_id: string; number: number }>;
}

export interface ListChangeRequestsOptions {
  /**
   * Scope to one session's change requests. The "outcome" cards used to fetch
   * every change request in the project, every 60s, per open session thread,
   * just to filter down to the ones that session opened — this does the
   * filtering at the source instead.
   */
  originSessionId?: string;
  /** Page size. The server's default is 50; above 500 it answers 400. */
  limit?: number;
  /** A previous page's `next_cursor`: continue the list after it. */
  cursor?: string;
  /**
   * Only held config changes (suggestions): a person's (`person`), an agent
   * session's (`session`) or both (`any`). The API filters before it cuts the
   * page. An API before 2026-12-11 ignores it.
   */
  held?: 'person' | 'session' | 'any';
  /**
   * Only the held config changes that change this Files tree path or a path
   * below it (`/Agents`, `/Skills`, `/Config` and below). A merged or closed
   * one keeps no held files and never matches. Another path answers 400.
   */
  path?: string;
}

/**
 * One page of the project's change requests, newest number first. The list
 * is bounded (50 by default): walk the rest with `cursor` and the response's
 * `next_cursor`, which is null on the last page. A server older than
 * KRTX-2316 sends no `next_cursor` and returned every change request.
 */
export async function listChangeRequests(
  projectId: string,
  status?: ChangeRequestStatus | 'all',
  options?: ListChangeRequestsOptions,
) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (options?.originSessionId) params.set('origin_session_id', options.originSessionId);
  if (options?.held) params.set('held', options.held);
  if (options?.path) params.set('path', options.path);
  if (options?.limit != null) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  const query = params.toString() ? `?${params.toString()}` : '';
  return unwrap(
    await backendApi.get<{ change_requests: ChangeRequest[]; next_cursor?: string | null }>(
      `/workspaces/${projectId}/change-requests${query}`,
      {
        // This is often a badge/background poll. Keep failures visible to the
        // query consumer without turning temporary poll misses into global API
        // errors in the browser console.
        showErrors: false,
        timeout: 15_000,
      },
    ),
  );
}

export async function getChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.get<ChangeRequestDetailResponse>(
      `/workspaces/${projectId}/change-requests/${crId}`,
    ),
  );
}

export async function getChangeRequestDiff(projectId: string, crId: string) {
  return unwrap(
    await backendApi.get<ChangeRequestDiffResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/diff`,
    ),
  );
}

export async function getChangeRequestMergePreview(
  projectId: string,
  crId: string,
) {
  return unwrap(
    await backendApi.get<ChangeRequestMergePreview>(
      `/workspaces/${projectId}/change-requests/${crId}/merge-preview`,
    ),
  );
}

export async function openChangeRequest(
  projectId: string,
  input: {
    title: string;
    description?: string;
    head_ref: string;
    base_ref?: string;
    session_id?: string;
  },
) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests`,
      input,
    ),
  );
}

/**
 * Merge a change request. For a held config change (a suggestion,
 * {@link heldConfigChangeOf}) the merge is its accept: it saves the change as
 * one new config version, written as its author. With `path_access` on, a
 * person's suggestion is accepted by a person with write on every path it
 * changes (manage where its change needs manage); no session, service account
 * or bot key accepts one. A refusal reads with {@link configSuggestionRefusal}.
 */
export async function mergeChangeRequest(
  projectId: string,
  crId: string,
  input?: {
    message?: string;
    /** Merge although the secret check flags what the change adds (409 `CR_SECRET_DETECTED`). A person only. */
    allow_secrets?: boolean;
    /**
     * A held change with a revision (a person's suggestion; a session's held
     * change with `path_access` on): the revision the caller read
     * (`heldConfigChangeOf(cr).revision`). A later write that joins it makes a
     * new revision; merging another answers 409 `suggestion_changed`, nothing
     * merged. With `path_access` on it is required: without it, 400
     * `expected_revision_required`. Send the revision the person saw, never one
     * read again just before the merge. Ignored for any other request.
     */
    expected_revision?: number;
  },
) {
  return unwrap(
    await backendApi.post<ChangeRequestMergeResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/merge`,
      input ?? {},
      { showErrors: false },
    ),
  );
}

export interface ChangeRequestRevertResponse {
  /** The request, still `merged`, with its `revert` record. */
  change_request: ChangeRequest;
  revert: {
    /** The new commit on the base branch that undoes the merge. */
    commit_sha: string;
    /** The merge commit it undoes. */
    merge_commit_sha: string;
    base_sha_before: string;
    base_sha_after: string;
  };
  /** Other requests the same merge carried; the revert undid them too. */
  also_reverted?: Array<{ cr_id: string; number: number }>;
}

/**
 * Undo a merged change request: one new commit on its base branch whose tree
 * removes exactly what the merge brought in. Later commits stay. The server
 * runs the same checks as a merge; `allow_secrets` is the person's override
 * of the secret scan, as on a merge. A request that is not merged, was
 * already reverted, or conflicts with later commits answers 409 with a
 * stable `code`.
 */
export async function revertChangeRequest(
  projectId: string,
  crId: string,
  input?: { allow_secrets?: boolean },
) {
  return unwrap(
    await backendApi.post<ChangeRequestRevertResponse>(
      `/workspaces/${projectId}/change-requests/${crId}/revert`,
      input ?? {},
      { showErrors: false },
    ),
  );
}

/** Close a change request. For a held config change (a suggestion) this is its reject: its held files go. */
export async function closeChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests/${crId}/close`,
      {},
    ),
  );
}

export async function reopenChangeRequest(projectId: string, crId: string) {
  return unwrap(
    await backendApi.post<ChangeRequest>(
      `/workspaces/${projectId}/change-requests/${crId}/reopen`,
      {},
    ),
  );
}

/** Request changes on a CR (Review Center) — records feedback + optionally
 *  delivers it back to the originating session. */
export async function requestChangesOnChangeRequest(
  projectId: string,
  crId: string,
  feedback: string,
) {
  return unwrap(
    await backendApi.post<{ change_request: ChangeRequest; delivering: boolean }>(
      `/workspaces/${projectId}/change-requests/${crId}/request-changes`,
      { feedback },
    ),
  );
}

export interface CommitSessionResult {
  committed: boolean;
  pushed: boolean;
  nothing_to_do: boolean;
  branch: string | null;
  head_sha: string | null;
}

/**
 * Commit + push the session sandbox's pending changes to its branch — the
 * host-driven step that lets the UI open a change request without asking the
 * agent. Idempotent on the server.
 *
 * NOTE (2026-05-29): currently UNUSED. The shipped flow asks the agent to
 * commit + open the change request from a chat prompt. Kept for a possible
 * fully-UI flow (see the API endpoint /sessions/:id/commit-push).
 */
export async function commitSessionChanges(
  projectId: string,
  sessionId: string,
  input?: { message?: string },
) {
  return unwrap(
    await backendApi.post<CommitSessionResult>(
      `/workspaces/${projectId}/sessions/${sessionId}/commit-push`,
      input ?? {},
    ),
  );
}

/** Edit an open change request's title or description. */
export async function updateChangeRequest(
  projectId: string,
  crId: string,
  input: { title?: string; description?: string },
) {
  return unwrap(
    await backendApi.patch<ChangeRequest>(`/workspaces/${projectId}/change-requests/${crId}`, input),
  );
}

// ---------------------------------------------------------------------------
// Suggestions: held config changes. A config change that a person must decide
// waits as a change request, never as a config version: an agent session's
// change its agent may not save alone (`head_ref` `held:<session_id>`), and,
// with `path_access` on, a person's change below their level on a path it
// changes (`head_ref` `held:person`, one open per person per workspace, each
// later write of theirs joins it as a new revision). Read one with
// `getChangeRequest` and `getChangeRequestDiff` (its files and patch), accept
// it with `mergeChangeRequest`, reject it with `closeChangeRequest`.
// ---------------------------------------------------------------------------

/** The `head_ref` prefix of a held config change: no git ref has a colon. */
const HELD_HEAD_REF_PREFIX = 'held:';
/** The `head_ref` of a person's suggestion: the person is `created_by`, and no session is named. */
const PERSON_HELD_HEAD_REF = 'held:person';

/** What accepting a person's suggestion asks: a level on each path it changes, the actions of the sections it changes, and the agents and skills an accepter must use. */
export interface HeldConfigChangeRequirements {
  /** Each Files tree path it changes (`/Agents/<name>.yaml`, `/Skills/<name>`, `/Config/<path>`) and the level its change needs there. */
  paths: Array<{ tree: string; need: 'write' | 'manage' }>;
  actions: string[];
  agents: string[];
  skills: string[];
  /**
   * The skill folders an accepter must read (`/Skills/<name>`, or `/Skills`
   * for a list that gives an agent every skill): the suggestion adds those
   * skills to an agent's list (AD39). Absent from an API before 2026-12-11,
   * and when it adds none.
   */
  reads?: string[];
}

/** A held config change's record: `metadata.held_change` of its change request, typed. */
export interface HeldConfigChange {
  /** `person`: a person's suggestion (`path_access` on). `session`: an agent session's change. */
  from: 'person' | 'session';
  /** The config version the change is based on: the first write's. */
  base: string;
  /** Who it is written as, and is saved as when accepted. */
  author: { kind: string; id: string | null; label: string };
  /** Why it waits: `automerge`, `config_level_insufficient`, `removal_needs_manage` (AD37), `skill_not_readable` (AD39), or another check's code ({@link ConfigHoldReasonCode}). */
  reason: ConfigHoldReasonCode;
  /** That check's sentence; null for `automerge`. */
  detail: string | null;
  /** Set once merged: the config version its accept saved. */
  version_id?: string;
  /** A person's suggestion, and a session's held change with `path_access` on: 1 when held (or when the flag turns on), one more at each write that joins it. Pass it to `mergeChangeRequest` as `expected_revision`. */
  revision?: number;
  /** A person's suggestion: what accepting it asks. */
  requires?: HeldConfigChangeRequirements;
}

/** A held config change waiting for a person, or decided by one: its change request and its typed record. */
export interface ConfigSuggestion {
  change_request: ChangeRequest;
  held: HeldConfigChange;
}

/** `listConfigSuggestions` options. */
export interface ListConfigSuggestionsOptions {
  /** Default `open`: the suggestions that wait for a person. */
  status?: ChangeRequestStatus | 'all';
  /** Only a person's suggestions (`person`) or only agent sessions' held changes (`session`). Default: both. */
  from?: HeldConfigChange['from'];
  /** Only the ones that change this Files tree path or a path below it (`/Agents/<name>.yaml`, `/Skills/<slug>`, `/Config/...`); open ones only. */
  path?: string;
  /** Suggestions per page, 1 to 500. Default 50, the API's. */
  limit?: number;
  /** A previous page's `next_cursor`. */
  cursor?: string;
}

const strings = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((x) => typeof x === 'string') ? (value as string[]) : null;

function requirementsOf(raw: unknown): HeldConfigChangeRequirements | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const actions = strings(r.actions);
  const agents = strings(r.agents);
  const skills = strings(r.skills);
  const reads = r.reads === undefined ? undefined : strings(r.reads);
  if (!Array.isArray(r.paths) || !actions || !agents || !skills || reads === null) return null;
  const paths: HeldConfigChangeRequirements['paths'] = [];
  for (const p of r.paths as unknown[]) {
    const entry = p as { tree?: unknown; need?: unknown } | null;
    if (!entry || typeof entry.tree !== 'string' || (entry.need !== 'write' && entry.need !== 'manage')) return null;
    paths.push({ tree: entry.tree, need: entry.need });
  }
  return { paths, actions, agents, skills, ...(reads ? { reads } : {}) };
}

/**
 * The held config change a change request holds (a suggestion), typed; null
 * for any other change request, and for a record of another shape.
 */
export function heldConfigChangeOf(cr: Pick<ChangeRequest, 'head_ref' | 'origin_session_id' | 'metadata'>): HeldConfigChange | null {
  if (!cr.head_ref.startsWith(HELD_HEAD_REF_PREFIX)) return null;
  const raw = (cr.metadata as Record<string, unknown> | null | undefined)?.held_change;
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const author = record.author as { kind?: unknown; id?: unknown; label?: unknown } | null | undefined;
  if (typeof record.base !== 'string' || !author || typeof author.kind !== 'string') return null;
  const requires = record.requires === undefined ? null : requirementsOf(record.requires);
  return {
    from: cr.head_ref === PERSON_HELD_HEAD_REF && cr.origin_session_id === null ? 'person' : 'session',
    base: record.base,
    author: { kind: author.kind, id: typeof author.id === 'string' ? author.id : null, label: typeof author.label === 'string' ? author.label : '' },
    reason: typeof record.reason === 'string' ? record.reason : 'automerge',
    detail: typeof record.detail === 'string' ? record.detail : null,
    ...(typeof record.version_id === 'string' ? { version_id: record.version_id } : {}),
    ...(typeof record.revision === 'number' ? { revision: record.revision } : {}),
    ...(requires ? { requires } : {}),
  };
}

/**
 * One page of the workspace's suggestions: the held config changes among its
 * change requests, newest number first. Open ones by default: what waits for
 * a person. The API filters by kind (`from`) and by Files tree path (`path`)
 * before it cuts the page (`held`, `path` on the change request list). Walk
 * the rest with `next_cursor` → `{ cursor }`. The list holds only what the
 * caller may read (with `path_access` on, a suggestion of paths they do not
 * write is not listed to them).
 */
export async function listConfigSuggestions(
  workspaceId: string,
  options?: ListConfigSuggestionsOptions,
): Promise<{ suggestions: ConfigSuggestion[]; next_cursor: string | null }> {
  const page = await listChangeRequests(workspaceId, options?.status ?? 'open', {
    held: options?.from ?? 'any',
    ...(options?.path ? { path: options.path } : {}),
    ...(options?.limit != null ? { limit: options.limit } : {}),
    ...(options?.cursor ? { cursor: options.cursor } : {}),
  });
  // An API before the `held` filter ignores it and lists every request: only a held one is a suggestion.
  const suggestions: ConfigSuggestion[] = [];
  for (const change_request of page.change_requests ?? []) {
    const held = heldConfigChangeOf(change_request);
    if (held) suggestions.push({ change_request, held });
  }
  return { suggestions, next_cursor: page.next_cursor ?? null };
}

/**
 * The `code` of every refusal of a suggestion's accept or reject that a host
 * shows on its own ({@link ConfigSuggestionRefusal}):
 * - `config_level_insufficient` (403): accepting needs write (manage where its
 *   change needs manage) on every path it changes; `action` names the
 *   workspace action of the first path short of it.
 * - `removal_needs_manage` (403): it removes what another person, team or
 *   agent holds a grant on, and the accepter lacks manage there (AD37);
 *   `action` as above.
 * - `skill_not_readable` (403): it adds a skill to an agent's list, and the
 *   accepter does not read that skill (AD39, `requires.reads`); `action` is
 *   `project.file.read`.
 * - `CR_HELD_NEEDS_PERSON` (403): only a person accepts it; a session, a
 *   service account or a bot key never does.
 * - `suggestion_changed` (409): a write joined it since the revision the
 *   caller read; `revision` is the one it is at. Read it again.
 * - `expected_revision_required` (400): with `path_access` on, an accept of a
 *   held change with a revision names the revision the caller read
 *   (`expected_revision`); `revision` is the one it is at. Read it, then
 *   accept with that revision.
 * - `MERGE_CONFLICT` (409): another write changed `conflicts` since it was held. Reject it.
 * - `CR_HELD_MERGE_BUSY` (409): another person is accepting it right now.
 * - `CR_HELD_FILES_GONE` (409): it is closed; its files are gone.
 * - `CR_HELD_BASE_UNAVAILABLE` (409): the version it is based on is not served now. Reject it.
 */
export const CONFIG_SUGGESTION_REFUSAL_CODES = [
  'config_level_insufficient',
  'removal_needs_manage',
  'skill_not_readable',
  'CR_HELD_NEEDS_PERSON',
  'suggestion_changed',
  'expected_revision_required',
  'MERGE_CONFLICT',
  'CR_HELD_MERGE_BUSY',
  'CR_HELD_FILES_GONE',
  'CR_HELD_BASE_UNAVAILABLE',
] as const;

export type ConfigSuggestionRefusalCode = (typeof CONFIG_SUGGESTION_REFUSAL_CODES)[number];

/** A refused accept or reject of a suggestion, read off its error. */
export interface ConfigSuggestionRefusal {
  code: ConfigSuggestionRefusalCode;
  status?: number;
  /** `config_level_insufficient`, `removal_needs_manage`: the workspace action of the path short of its need; `skill_not_readable`: `project.file.read`. */
  action?: string;
  /** `suggestion_changed`, `expected_revision_required`: the revision the suggestion is at now. */
  revision?: number;
  /** `MERGE_CONFLICT`: the config paths another write changed. */
  conflicts?: string[];
  /** The server's sentence for people. */
  message: string;
}

const SUGGESTION_CODES: ReadonlySet<string> = new Set(CONFIG_SUGGESTION_REFUSAL_CODES);

/**
 * The suggestion refusal an error of `mergeChangeRequest` or
 * `closeChangeRequest` carries, or `null` when it is not one
 * ({@link CONFIG_SUGGESTION_REFUSAL_CODES}).
 */
export function configSuggestionRefusal(error: unknown): ConfigSuggestionRefusal | null {
  if (!error || typeof error !== 'object') return null;
  const e = error as { status?: unknown; code?: unknown; message?: unknown; details?: unknown; data?: unknown };
  if (typeof e.code !== 'string' || !SUGGESTION_CODES.has(e.code)) return null;
  const raw = e.details ?? e.data;
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const conflicts = strings(body.conflicts);
  return {
    code: e.code as ConfigSuggestionRefusalCode,
    ...(typeof e.status === 'number' ? { status: e.status } : {}),
    ...(typeof body.action === 'string' ? { action: body.action } : {}),
    ...(typeof body.revision === 'number' ? { revision: body.revision } : {}),
    ...(conflicts ? { conflicts } : {}),
    message: typeof e.message === 'string' ? e.message : '',
  };
}
