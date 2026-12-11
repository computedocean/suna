// Config versions (Config Volume Plan P4.6): save a config change, list the
// versions, read one with its files and diff, restore files of an older
// version, revert one version. The routes live under
// `/workspaces/:id/config/*` and answer only for a workspace whose config is
// on its config volume; a workspace that keeps its config in git answers 409
// `config_volume_off` on every one.
//
// The types copy `@kortix/api-contract` (`config-change.ts`); the SDK never
// imports it at runtime, and `src/contract-drift.test.ts` holds them equal.
//
// A refused call rejects with `ApiError`: `.status` is the HTTP status,
// `.code` the refusal code, and `.details` the body ({@link ConfigRefusal}).

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * Who made a version.
 * - `person`: `id` is the person's user id.
 * - `agent`: `id` is the `session_id` of the session whose agent made it.
 * - `system`: Kortix itself (a migration, a scheduled job); `id` is null.
 */
export interface ConfigAuthor {
  kind: 'person' | 'agent' | 'system';
  id: string | null;
  /** The name to show for the author. */
  label: string;
}

/** One saved state of the whole config. */
export interface ConfigVersion {
  /** A config volume version id (`vc_` and 26 characters). These routes answer only for a config on its volume. */
  id: string;
  author: ConfigAuthor;
  message: string;
  /** ISO 8601 time the version was saved. */
  created_at: string;
}

/** One version in a list: who, why, when, the version before it and the paths it changed. */
export interface ConfigVersionEntry extends ConfigVersion {
  /** The version before it; null for the first version. */
  parent_id: string | null;
  /** The paths it changed against `parent_id`, in byte order: all, or the first of them when `paths_truncated`. */
  paths: string[];
  /** True when `paths` names only some of what the version changed (at most 100 in the list, 1,000 in the detail). Absent means false. */
  paths_truncated?: boolean;
}

/** `listConfigVersions`: one page, newest first. */
export interface ConfigVersionList {
  versions: ConfigVersionEntry[];
  /** Send it as `cursor` for the next page; null on the last page. */
  next_cursor: string | null;
  /** The current version (the head), on every page. */
  head: string;
}

/** One file of a version. `sha256` is null for a file the server did not read to hash; `size` and `mode` are null when the store names none. */
export interface ConfigVersionFile {
  path: string;
  sha256: string | null;
  size: number | null;
  mode: number | null;
}

/** One path a version changed against its parent. `patch` is a unified diff; null with `patch_omitted` saying why. */
export interface ConfigVersionDiffFile {
  path: string;
  status: 'added' | 'removed' | 'changed';
  patch: string | null;
  patch_omitted: 'binary' | 'too_large' | null;
}

/** `getConfigVersion`: the version, its files and its diff against its parent. */
export interface ConfigVersionDetail {
  version: ConfigVersionEntry;
  /** At most 1,000 files, the first in byte order. */
  files: ConfigVersionFile[];
  /** True when the version holds more files than `files` lists. */
  files_truncated: boolean;
  diff: ConfigVersionDiffFile[];
}

/** One file a change writes: its repo-relative path and its whole new text. */
export interface ConfigChangeFile {
  path: string;
  content: string;
}

/**
 * A change to save as one version: the files it writes, whole, and the paths
 * it removes. Send only the files you changed. At most 500 paths, 25 MiB of
 * files and a message of 4,096 bytes; past that the route answers 400.
 */
export interface ConfigChangeInput {
  files: ConfigChangeFile[];
  /** Repo-relative paths to remove; a rename is one remove plus one file. */
  removes: string[];
  /** The version the writer read (`head` of `listConfigVersions`). Another write since then to a path this change names answers 409 `config_conflict`. */
  base: string;
  message: string;
  /** A person who checked a secret finding (422 `config_secret_detected`) saves anyway. */
  allow_secrets?: boolean;
}

/** Restore `paths` (every path when omitted) to what `version` holds, as one new version. */
export interface ConfigRestoreInput {
  version: string;
  paths?: string[];
  /** Added after the generated first line of the version's message. */
  message?: string;
}

/** Undo one version on the head, as one new version. */
export interface ConfigRevertInput {
  /** Added after the generated first line of the version's message. */
  message?: string;
}

/** `listConfigVersions` options. */
export interface ListConfigVersionsOptions {
  /** Versions per page, 1 to 100. The server's default is 20. */
  limit?: number;
  /** A previous page's `next_cursor`. */
  cursor?: string;
}

/** A write that saved (HTTP 200): `version` is the version the head is now. */
export interface ConfigChangeApplied {
  status: 'applied';
  version: ConfigVersion;
  /** True when the change equals the head: no version was made, and `version` is the head. */
  noop: boolean;
}

/**
 * A write that waits for a person (HTTP 202): an agent session's change that
 * the agent may not save itself. Nothing was saved. It waits as the change
 * request `change_request`, and `message` says so in one sentence; a person
 * reads, merges or closes it through the change request calls.
 */
export interface ConfigChangeHeld {
  status: 'held';
  held: true;
  change_request: { cr_id: string; number: number; url: string };
  /**
   * Why it waits ({@link ConfigHoldReasonCode}); `text` says it in one
   * sentence. Absent from an API before 2026-12-07.
   */
  reason?: { code: ConfigHoldReasonCode; text: string };
  message: string;
}

/**
 * The reasons a held config change waits for that a host tells apart:
 * - `automerge`: an agent may not save it alone.
 * - `config_level_insufficient`: a path it changes is below the writer's
 *   level (`path_access` on).
 * - `removal_needs_manage`: it removes what another person, team or agent
 *   holds a grant on, which needs manage there (AD37, `path_access` on). An
 *   API before 2026-12-11 sends `config_level_insufficient` for it.
 * - `skill_not_readable`: it adds a skill to an agent's list, and the writer
 *   does not read that skill (AD39, `path_access` on). `text` names the
 *   skill and the agent. An API before 2026-12-11 sends
 *   `config_level_insufficient` (a skills change needed manage then).
 *
 * Another check a person decides sends its own code: a reason is any string.
 */
export const CONFIG_HOLD_REASON_CODES = ['automerge', 'config_level_insufficient', 'removal_needs_manage', 'skill_not_readable'] as const;

/** A held config change's reason: one of {@link CONFIG_HOLD_REASON_CODES}, or another check's code. */
export type ConfigHoldReasonCode = (typeof CONFIG_HOLD_REASON_CODES)[number] | (string & {});

/** What `saveConfigChange`, `restoreConfigVersion` and `revertConfigVersion` answer: narrow on `status`. */
export type ConfigChangeResult = ConfigChangeApplied | ConfigChangeHeld;

/**
 * The body of a refused config call: `ApiError.details`. `http_status` and
 * `code` name the refusal; the other fields carry its detail:
 * - 400 `config_change_too_large`, `config_path_invalid`, `config_path_not_found`,
 *   `config_base_unknown`, `config_version_invalid`, `config_version_no_parent`, …: `paths` or `base`;
 * - 403 a denial reason with `action`;
 * - 404 `config_version_not_found` (`version`), `config_file_not_found` (no path named);
 * - 409 `config_conflict`: `files`, the paths that changed since `base`;
 *   `config_volume_off`; `config_change_needs_review`;
 * - 422 `MANIFEST_INVALID`: `issues`, `issue_count`; `config_secret_detected`:
 *   `findings`, `findings_total`; `config_file_not_text`;
 * - 503 `config_busy`: `retryable`; `request_deadline`.
 */
export interface ConfigRefusal {
  status: 'refused';
  http_status: 400 | 403 | 404 | 409 | 422 | 503;
  code: string;
  error: string;
  action?: string;
  paths?: string[];
  base?: string;
  version?: string;
  files?: string[];
  issues?: Array<{ path: string; message: string; severity?: string; line?: number; column?: number }>;
  issue_count?: number;
  /** Each secret the change adds: the file, the line and the rule, never the value. */
  findings?: Array<{ file: string; line: number; rule: string; label: string }>;
  findings_total?: number;
  retryable?: boolean;
}

const configPath = (workspaceId: string) => `/workspaces/${encodeURIComponent(workspaceId)}/config`;

/** Save a change as one new version, on the version the writer read (`base`). */
export async function saveConfigChange(workspaceId: string, input: ConfigChangeInput) {
  return unwrap(
    await backendApi.post<ConfigChangeResult>(`${configPath(workspaceId)}/changes`, input, { showErrors: false }),
  );
}

/** One page of the config versions, newest first. Walk the rest with `next_cursor` → `cursor`. */
export async function listConfigVersions(workspaceId: string, options?: ListConfigVersionsOptions) {
  const params = new URLSearchParams();
  if (options?.limit != null) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  const query = params.toString() ? `?${params.toString()}` : '';
  return unwrap(await backendApi.get<ConfigVersionList>(`${configPath(workspaceId)}/versions${query}`));
}

/** One version: its files and its diff against its parent. */
export async function getConfigVersion(workspaceId: string, versionId: string) {
  return unwrap(
    await backendApi.get<ConfigVersionDetail>(`${configPath(workspaceId)}/versions/${encodeURIComponent(versionId)}`),
  );
}

/** Make the head equal to an older version for `paths` (every path when omitted), as one new version. */
export async function restoreConfigVersion(workspaceId: string, input: ConfigRestoreInput) {
  return unwrap(
    await backendApi.post<ConfigChangeResult>(`${configPath(workspaceId)}/restore`, input, { showErrors: false }),
  );
}

/** Undo one version on the head, as one new version. A path the head changed since answers 409 `config_conflict`. */
export async function revertConfigVersion(workspaceId: string, versionId: string, input?: ConfigRevertInput) {
  return unwrap(
    await backendApi.post<ConfigChangeResult>(
      `${configPath(workspaceId)}/versions/${encodeURIComponent(versionId)}/revert`,
      input ?? {},
      { showErrors: false },
    ),
  );
}
