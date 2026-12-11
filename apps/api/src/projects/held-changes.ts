/**
 * Held config changes (Config Volume Plan P4.4): the config change of an agent
 * session that a person must decide waits as a change request, never as a
 * version.
 *
 * When (one rule, `configHoldRule` in lib/config-save.ts, asked by the config
 * writers' `saveConfigChange` and by the config version routes,
 * config-versions/service.ts, on a workspace served from its config volume):
 * the writer is an agent session (a session principal; My Kortix too), and
 * it may not automerge (`agentMayAutomerge`: the project flag
 * `change_request_automerge` is off, or its grant or its role lacks
 * `project.config.automerge`; for My Kortix, the person who starts its
 * session), or check 2, 3, 4 or 5 of `applyConfigChange` refuses the change.
 * Checks 1 and 6 still refuse: merging fixes neither. A person and a system
 * write are never held. A held restore or revert of the config version routes
 * is the change it built; its merge guards that change's own paths, as every
 * held change's. A change equal to its base holds nothing: it answers as its
 * save would (`noop`).
 *
 * What is stored ({@link holdConfigChange}): a change request with `head_ref`
 * `held:<session_id>` (`HELD_HEAD_REF_PREFIX`, change-requests.ts), `base_ref`
 * the default branch, `origin_session_id` and `opened_by_session` the session,
 * `created_by` the session's person, the title from the newest message, the
 * description from every message, and `metadata.held_change`
 * ({@link HeldChangeRecord}). Its files are rows of `kortix.config_held_files`:
 * the bytes and the mode the save would send (a remove has neither), and the
 * version the write that set the row read (`base`). One held change holds at
 * most `CONFIG_CHANGE_MAX_PATHS` (500) paths and `CONFIG_CHANGE_MAX_BYTES`
 * (25 MiB) of file bytes. The rows are deleted when the request is merged or
 * closed (by a person or by the 7-day expiry), in the transaction that moves
 * its status. A close and the expiry never land while a merge claims the
 * request (`closeChangeRequest`).
 *
 * One open held change per session: every later change of the session that
 * names a path it holds joins it, even one its agent may save itself
 * (`heldChangeHolds`). A manifest writer of the session reads kortix.yaml
 * through it ({@link heldManifestFor}): the held files over the head, so its
 * write carries the held edits and replaces those files. Any other write of a
 * held path (the whole file from the head: the file routes, the config
 * version routes, a prompt file) replaces it only when it holds the same
 * bytes, removes it, or writes a removed path; else 409 `held_change_overlap`
 * names the request, and nothing is held. A new path takes the base of its
 * write. The record's base stays the first one, the title takes the newest
 * message, and `updated_at` and the last activity move. While a person's merge
 * claims the request, an update answers 503 `config_busy`. A hold commits
 * only while its request may still answer it (`claimAnswer`, the request
 * deadline).
 *
 * The change request routes serve it with no client change: list and read as
 * any request (the git-only fields are null; the record names no file of a
 * secret finding, {@link heldDetail}), the diff ({@link heldChangeDiff}), the
 * merge preview ({@link heldMergePreview}), the merge ({@link mergeHeldChange}),
 * close. The diff and the merge ask the caller's agent and skill scope
 * ({@link HeldScope}) at the head, at the change's bases and over its own
 * config: the diff leaves out a path it hides, the merge of a change that
 * writes one answers 404. When those configs cannot decide it, the scope
 * hides every held path but a manifest file at the root
 * ({@link hiddenInHeldChange}). The merge also asks the merging person the
 * agent checks of the trigger routes, for each trigger the change adds or
 * changes ({@link triggerAgentCheck}): a refusal answers 403
 * `agent_not_accessible`. A reopen is refused (the files are gone), and so
 * is a revert (no merge commit).
 *
 * A person's suggestion (`path_access` on: Drive-style Access Plan A3.1,
 * T14). A person whose level is below what their change needs gets the same
 * held change, keyed by the person (`head_ref` `held:person`, `created_by`
 * the person, no session):
 * one open suggestion per person per workspace, joined as a session's is
 * ({@link HeldKey}). Its merge saves the change as its author (the record's)
 * and records the merging person, who needs `SUGGESTION_ACCEPT_LEVEL` on every
 * held path (AD17, iam/path-access.ts).
 */
import {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_MESSAGE_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_FILE_HIDDEN_CODE,
  type ConfigAuthor,
  type ConfigChangeRefused,
} from '@kortix/api-contract';
import { changeRequests, configHeldFiles } from '@kortix/db';
import { manifestCandidatePaths } from '@kortix/manifest-schema';
import { changeRequestReviewPath } from '@kortix/shared/change-request-links';
import { and, asc, desc, eq, inArray, isNotNull, isNull, like, ne, sql, type SQL } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { config } from '../config';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { pathWithinFolder } from '../drives/folders';
import { DriveStorageError, statVolumeFile } from '../drives/volumes';
import { PROJECT_ACTIONS } from '../iam/actions';
import {
  isConfigTreePath,
  joinRequirements,
  loadSuggestionAccepter,
  readRequirements,
  refusalActionOf,
  requirementShortfall,
  SKILL_NOT_READABLE,
  treePath,
  treeWriteAction,
  type SuggestionRequirements,
} from '../iam/path-access';
import { authorize } from '../iam/authorize';
import type { Actor } from '../iam/actor';
import { buildDenialError } from '../iam/denial-message';
import { logger } from '../lib/logger';
import { db, withDbTransaction } from '../shared/db';
import { mapWithConcurrency } from '../shared/map-with-concurrency';
import type { MergeChangeRequestResult, MergeRefusal } from './change-request-merge';
import {
  HELD_CHANGE_KEY,
  HELD_HEAD_REF_PREFIX,
  HELD_MERGE_KEY,
  OPENED_BY_SESSION_KEY,
  PERSON_HELD_HEAD_REF,
  insertChangeRequest,
  isHeldChangeRequest,
  recordChangeRequestMerge,
  serializeChangeRequest,
  withLastActivity,
} from './change-requests';
import { applyConfigChange, volumePathsMoved, type ConfigChangeHeld, type ConfigChangeOutcome } from './config-source/apply-change';
import { ConfigVersionInvalidError } from './config-source/types';
import { servableVolumeHead, volumeReadUnavailable } from './config-source/volume';
import {
  CONFIG_LIST_MAX_PAGES,
  CONFIG_SAVE_MAY_HAVE_LANDED,
  ConfigBaseUnsupportedError,
  ConfigRemovesUnsupportedError,
  findConfigVolume,
  readConfigFileBytes,
  readLiveConfigHead,
  whileIndexPending,
  type ConfigVolume,
} from './config-volume';
import { ATTRIBUTION_LIMITS } from './config-volume/attribution';
import { versionReaderOf } from './config-volume/compiled';
import { compileFromReader, type CompiledVersion, type VersionReader } from './config-volume/record';
import { DIFF_BLOB_FETCH_MAX_BYTES, fileChangePatch, gitFileMode } from './git/commits';
import { normalizeTreePath } from './git/mirror';
import type { GitCommitFile } from './git/types';
import { boundConfigMessage } from './lib/config-commit-message';
import type { ConfigWriterRef } from './lib/config-save';
import { PERSON_CALLER, triggerAgentRefusal, type ConfigTriggers, type TriggerAgentRefusal } from './lib/handler-agent';
import { NO_TRIGGERS, refusalNamesTrigger, triggersOf } from './lib/config-trigger-check';
import { declaredResourcesOf, type DeclaredResources } from './lib/resource-config-at';
import { parsedManifestFromFile } from './manifest-io';
import type { HeldRead, ParsedManifest } from './trigger-types';
import {
  DIFF_LINE_BUDGET_MS,
  DIFF_TEXT_MAX_BYTES,
  VolumeDiffTooLargeError,
  servedConfigVolume,
  volumeCommitDetail,
  volumeCommitDiff,
  volumeVersionParent,
} from './lib/config-volume-files';
import type { ProjectRow } from './lib/serializers';

type ChangeRequestRow = typeof changeRequests.$inferSelect;

/** The reason of a change held because its agent may not automerge (no check refused it). */
export const HELD_FOR_AUTOMERGE = 'automerge';

/**
 * `metadata.held_change` (served): the version the change is based on (the
 * first change's), the author it was written as, and why it waits: `automerge`
 * or the code of the check that refused it (`detail`: that refusal's
 * sentence, {@link heldDetail}). A refusal reason stays when a later change of
 * the session needs no check. `version_id`: the version the merge saved.
 * A person's suggestion (`path_access` on) also keeps `revision`, 1 when it is
 * held and one more at each write that joins it (a merge may name the
 * revision it read: `expected_revision`), and `requires`, what accepting it
 * asks (AD17): its read and its merge test these. A session's held change
 * keeps `revision` too when it is held with `path_access` on, when the switch
 * that turns the flag on finds it open ({@link stampHeldRevisions}), and at
 * every later join once it has one ({@link nextRevision}).
 */
export interface HeldChangeRecord {
  base: string;
  author: ConfigAuthor;
  reason: string;
  detail: string | null;
  version_id?: string;
  revision?: number;
  requires?: SuggestionRequirements;
}

/**
 * The `detail` of a held change's record: the sentence of the check that held
 * it. Every reader of the request reads the record, whatever their agent and
 * skill scope, and a secret finding's sentence names a file and a line: the
 * record keeps the count of findings only. The merge names each finding, to a
 * person whose scope shows every held file.
 */
function heldDetail(refusal: ConfigChangeRefused): string {
  if (!refusal.findings?.length) return refusal.error;
  const total = refusal.findings_total ?? refusal.findings.length;
  return `The change adds what looks like a secret (${total === 1 ? '1 finding' : `${total} findings`}). A person who checked each finding merges it with allow_secrets; the merge names them.`;
}

/** The record of a held change request; null for any other request. */
export function heldChangeOf(row: Pick<ChangeRequestRow, 'headRef' | 'metadata'>): HeldChangeRecord | null {
  if (!isHeldChangeRequest(row)) return null;
  const raw = (row.metadata as Record<string, unknown>)[HELD_CHANGE_KEY] as Record<string, unknown>;
  const author = raw.author as Partial<ConfigAuthor> | undefined;
  if (typeof raw.base !== 'string' || !author || typeof author.kind !== 'string') return null;
  return {
    base: raw.base,
    author: { kind: author.kind, id: typeof author.id === 'string' ? author.id : null, label: typeof author.label === 'string' ? author.label : '' },
    reason: typeof raw.reason === 'string' ? raw.reason : HELD_FOR_AUTOMERGE,
    detail: typeof raw.detail === 'string' ? raw.detail : null,
    ...(typeof raw.version_id === 'string' ? { version_id: raw.version_id } : {}),
    ...(typeof raw.revision === 'number' ? { revision: raw.revision } : {}),
    ...(raw.requires !== undefined ? { requires: readRequirements(raw.requires) ?? FAIL_CLOSED_REQUIREMENTS } : {}),
  };
}

/** Requirements stored in a shape this code does not read: no person meets them (a path no tree holds). */
const FAIL_CLOSED_REQUIREMENTS: SuggestionRequirements = { paths: [], actions: ['project.unreadable_requirements'], agents: ['*'], skills: ['*'] };

/** The `head_ref` of the held change of `sessionId`. */
export function heldHeadRef(sessionId: string): string {
  return `${HELD_HEAD_REF_PREFIX}${sessionId}`;
}

/**
 * Whose one open held change a write joins: a session's (P4.4), or, with
 * `path_access` on, a person's suggestion (Drive-style Access Plan A3.1,
 * T14): one open suggestion per person per workspace, joined as a session's.
 */
export type HeldKey = { session: string } | { person: string };

/** The `head_ref` of a person's suggestion (change-requests.ts, where the list filters by it). */
export { PERSON_HELD_HEAD_REF };

/** The `head_ref` of the held change of `key`: `held:<session_id>`, or `held:person` (its person is `created_by`). */
export function heldKeyRef(key: HeldKey): string {
  return 'session' in key ? heldHeadRef(key.session) : PERSON_HELD_HEAD_REF;
}

/** The conditions of the held change of `key`, spread into a query's `and`: its `head_ref`, and its session (a person's suggestion names none, and its person created it). */
function heldKeyWhere(key: HeldKey): SQL[] {
  if ('session' in key) return [eq(changeRequests.headRef, heldHeadRef(key.session)), eq(changeRequests.originSessionId, key.session)];
  return [eq(changeRequests.headRef, heldKeyRef(key)), isNull(changeRequests.originSessionId), eq(changeRequests.createdBy, key.person)];
}

/** Whether held request `cr` is a person's suggestion (`held:person`, no session; `path_access` on). */
export function isPersonSuggestion(cr: Pick<ChangeRequestRow, 'headRef' | 'originSessionId'>): boolean {
  return cr.originSessionId === null && cr.headRef === PERSON_HELD_HEAD_REF;
}

/** A key as the one-session form callers pass today: a session id stands for its session's key. */
const keyOf = (key: HeldKey | string): HeldKey => (typeof key === 'string' ? { session: key } : key);

/**
 * The held key of a writer: its session's for a session principal (P4.4);
 * its own for a person when `personKeyed` (`path_access` on: their change
 * may become a suggestion); null for anyone else (a system write, a person
 * with the flag off, a service account or sandbox key, a session principal
 * that names no session).
 */
export function writerHeldKey(
  writer: { actor: Actor; system?: boolean; sessionPrincipal?: boolean; sessionId?: string | null },
  personKeyed: boolean,
): HeldKey | null {
  if (writer.system) return null;
  if (writer.sessionPrincipal) return writer.sessionId ? { session: writer.sessionId } : null;
  return personKeyed && actsAsPerson(writer.actor) ? { person: writer.actor.userId } : null;
}

/** Whether `actor` is a person signed in (a session token, or a personal access token that no session binds): who may suggest. */
export function actsAsPerson(actor: Actor): boolean {
  return actor.credential.kind === 'jwt' || actor.credential.kind === 'pat';
}

/** The fields every held answer adds to the writing route's own body (202). */
export type HeldChangeAnswer = {
  held: true;
  change_request: { cr_id: string; number: number; url: string };
  /** Why it waits: the record's reason code and {@link heldReasonText}. */
  reason: { code: string; text: string };
  message: string;
};

/** Why a change held because its agent may not save it alone waits: the sentence the web and mobile cards show. */
export const HELD_FOR_AUTOMERGE_TEXT = 'The agent may not apply config changes on its own.';

/** Why a held change waits, in one sentence: the check's sentence (`detail`), else the automerge sentence. */
export function heldReasonText(record: Pick<HeldChangeRecord, 'reason' | 'detail'>): string {
  if (record.detail) return record.detail;
  if (record.reason === HELD_FOR_AUTOMERGE) return HELD_FOR_AUTOMERGE_TEXT;
  return `A check of this change needs a person (${record.reason}).`;
}

/** What a writer answers for a change held as request `cr` with `record`: the request, the page a person merges it on, why it waits. */
export function heldChangeAnswer(projectId: string, cr: { crId: string; number: number }, record: Pick<HeldChangeRecord, 'reason' | 'detail'>): HeldChangeAnswer {
  const base = (config.FRONTEND_URL || 'https://kortix.com').replace(/\/+$/, '');
  const url = `${base}${changeRequestReviewPath(projectId, cr.crId)}`;
  const text = heldReasonText(record);
  return {
    held: true,
    change_request: { cr_id: cr.crId, number: cr.number, url },
    reason: { code: record.reason, text },
    message: `Nothing was saved yet: a person must merge change request #${cr.number} to apply this change (${url}). ${text}`,
  };
}

// ─── store ───────────────────────────────────────────────────────────────────

/** A held change could not be stored; nothing was written. `conflict`: the write read a held copy that changed since; the writer reads again. */
export interface HoldRefusal {
  ok: false;
  status: 400 | 409 | 503;
  code: string;
  error: string;
  detail?: Record<string, unknown>;
  conflict?: boolean;
}

/** The code of the 409 a write of a held path answers when it was not built on the held copy and changes it. */
export const HELD_CHANGE_OVERLAP_CODE = 'held_change_overlap';

/** The request answered before its hold committed (the request deadline): nothing was held. */
export class HoldAnswerLostError extends Error {
  constructor(projectId: string) {
    super(`The request answered before the held config change of project ${projectId} was stored; nothing was held`);
    this.name = 'HoldAnswerLostError';
  }
}

/** The sha256 of a held file's bytes, as {@link HeldRead} names it; null for a remove. */
function heldDigest(content: Uint8Array | null): string | null {
  return content === null ? null : createHash('sha256').update(content).digest('hex');
}

/** The open held change request of `key` (a session, or a person's suggestion) in project `projectId`, or null. */
async function openHeldChange(projectId: string, key: HeldKey, opts: { forUpdate?: boolean } = {}): Promise<ChangeRequestRow | null> {
  const query = db
    .select()
    .from(changeRequests)
    .where(and(eq(changeRequests.projectId, projectId), ...heldKeyWhere(key), eq(changeRequests.status, 'open')))
    .orderBy(desc(changeRequests.number))
    .limit(1);
  const [row] = opts.forUpdate ? await query.for('update') : await query;
  return row ?? null;
}

/** `path` as a change normalizes it (`normalizeTreePath`), or null for a path the change refuses. */
function normalizedPath(path: string): string | null {
  try {
    return normalizeTreePath(path) || null;
  } catch {
    return null;
  }
}

/**
 * Whether the open held change of `key` (a session id, or a held key: a
 * person's suggestion) holds one of `paths`: a write of such a path joins
 * it, even when its writer may save it itself. One query; false for no key.
 */
export async function heldChangeHolds(projectId: string, key: HeldKey | string | null | undefined, paths: string[]): Promise<boolean> {
  if (!key) return false;
  const named = [...new Set(paths.map(normalizedPath).filter((path): path is string => path !== null))];
  if (named.length === 0) return false;
  const rows = await db
    .select({ path: configHeldFiles.path })
    .from(configHeldFiles)
    .innerJoin(changeRequests, eq(changeRequests.crId, configHeldFiles.crId))
    .where(and(eq(changeRequests.projectId, projectId), ...heldKeyWhere(keyOf(key)), eq(changeRequests.status, 'open'), inArray(configHeldFiles.path, named)))
    .limit(1);
  return rows.length > 0;
}

/**
 * `raw` as a Files config tree path the change request list filters by
 * (`?path=`): `/Agents`, `/Skills`, `/Config` or a path below one, with no
 * empty, `.` or `..` segment and no trailing slash. Null for anything else.
 */
export function suggestionTreePath(raw: string): string | null {
  if (!raw.startsWith('/') || raw.endsWith('/')) return null;
  if (raw.slice(1).split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return isConfigTreePath(raw) ? raw : null;
}

/**
 * The held change requests of `projectId` that change Files tree path `tree`
 * or a path below it: one of their held files shows at `tree` or below it in
 * the Files tree (`treePath`, the root manifest at `root`). One query of the
 * held files' paths, never their bytes. A merged or closed request keeps no
 * held files, so only an open one matches.
 */
export async function heldChangesAtTreePath(projectId: string, tree: string, root: string): Promise<string[]> {
  const rows = await db
    .select({ crId: configHeldFiles.crId, path: configHeldFiles.path })
    .from(configHeldFiles)
    .innerJoin(changeRequests, eq(changeRequests.crId, configHeldFiles.crId))
    .where(eq(changeRequests.projectId, projectId));
  const ids = new Set<string>();
  for (const row of rows) if (pathWithinFolder(treePath(row.path, root), tree)) ids.add(row.crId);
  return [...ids];
}

/**
 * The open person suggestions in `projectId` that `reader` did not write, with
 * what accepting each asks (AD17, `metadata.held_change.requires`): one query
 * of the request rows, never of their files. A suggestion with no readable
 * requirements is left out (fail closed).
 */
export async function openSuggestionRequirements(projectId: string, reader: string): Promise<Map<string, SuggestionRequirements>> {
  const rows = await db
    .select({ crId: changeRequests.crId, headRef: changeRequests.headRef, metadata: changeRequests.metadata })
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.headRef, PERSON_HELD_HEAD_REF),
        isNull(changeRequests.originSessionId),
        eq(changeRequests.status, 'open'),
        ne(changeRequests.createdBy, reader),
      ),
    );
  const out = new Map<string, SuggestionRequirements>();
  for (const row of rows) {
    const requires = heldChangeOf(row)?.requires;
    if (requires) out.set(row.crId, requires);
  }
  return out;
}

/** `record`: the request's `metadata.held_change` as this hold wrote it (its reason may be an earlier check's). */
export type HoldResult = { ok: true; cr: ChangeRequestRow; updated: boolean; record: HeldChangeRecord } | HoldRefusal;

/** A person's suggestion's record fields after a hold: the next revision, and its requirements joined with the write's. */
function suggestionFields(prior: HeldChangeRecord | null, held: ConfigChangeHeld): Pick<HeldChangeRecord, 'revision' | 'requires'> {
  const requires = held.requires ? joinRequirements(prior?.requires ?? null, held.requires) : (prior?.requires ?? FAIL_CLOSED_REQUIREMENTS);
  return { revision: (prior?.revision ?? 0) + 1, requires };
}

/**
 * A session's held change after a hold: the next revision when `path_access`
 * is on, or when the request has one already (a flag turned off after it was
 * stamped keeps counting, so a read before the switch never matches a later
 * write). With the flag off and no revision: none, as before the rule.
 */
function nextRevision(prior: HeldChangeRecord | null, pathAccess: boolean): Pick<HeldChangeRecord, 'revision'> {
  return pathAccess || prior?.revision !== undefined ? { revision: (prior?.revision ?? 0) + 1 } : {};
}

/**
 * Stamp revision 1 on every open session held change of `projectId` that has
 * none: the switch that turns `path_access` on calls it, so every held change
 * a merge must name has a revision to name. Returns how many it stamped.
 */
export async function stampHeldRevisions(projectId: string): Promise<number> {
  const stamped = await db
    .update(changeRequests)
    .set({ metadata: sql`jsonb_set(${changeRequests.metadata}, ${`{${HELD_CHANGE_KEY},revision}`}::text[], '1'::jsonb)` })
    .where(
      and(
        eq(changeRequests.projectId, projectId),
        eq(changeRequests.status, 'open'),
        like(changeRequests.headRef, `${HELD_HEAD_REF_PREFIX}%`),
        isNotNull(changeRequests.originSessionId),
        sql`jsonb_typeof(${changeRequests.metadata} -> ${HELD_CHANGE_KEY}) = 'object'`,
        sql`(${changeRequests.metadata} -> ${HELD_CHANGE_KEY} -> 'revision') is null`,
      ),
    )
    .returning({ crId: changeRequests.crId });
  return stamped.length;
}

/**
 * Whether a person's change in `project` may become a suggestion (Drive-style
 * Access Plan A3.1, T14): `path_access` on, read from the row's metadata with
 * no query. The config volume decides last: only a volume save holds.
 */
export function personSuggests(project: object): boolean {
  return 'metadata' in project && resolveFeatureFlag(project.metadata, 'path_access');
}

/** The advisory lock key of one session's (or one person's) held change in one project. */
export function heldChangeLockKey(projectId: string, key: HeldKey | string): string {
  const held = keyOf(key);
  return 'session' in held ? `cr-held-change:${projectId}:${held.session}` : `cr-held-change:${projectId}:person:${held.person}`;
}

class HeldChangeTooLarge extends Error {
  constructor(readonly paths: number, readonly bytes: number) {
    super('held change too large');
  }
}

/** The most code points of a held request's title: the first line of its newest message. */
const TITLE_MAX_CODE_POINTS = 200;

function titleOf(message: string): string {
  const first = message.split('\n')[0]?.trim() || 'Config change';
  return boundConfigMessage(first, CONFIG_CHANGE_MAX_MESSAGE_BYTES, TITLE_MAX_CODE_POINTS);
}

/** The description after `message`: every message, oldest first, one per line, within the bound of one change message. */
function descriptionAfter(previous: string, message: string): string {
  if (!previous) return message;
  if (previous === message || previous.endsWith(`\n${message}`)) return previous;
  return boundConfigMessage(`${previous}\n${message}`, CONFIG_CHANGE_MAX_MESSAGE_BYTES, ATTRIBUTION_LIMITS.message);
}

/** A live merge claim (`held_merge`) on the row at `now`. */
function mergeClaimLive(row: Pick<ChangeRequestRow, 'metadata'>, now: Date): boolean {
  const claim = (row.metadata as Record<string, unknown> | null)?.[HELD_MERGE_KEY] as { expires_at?: unknown } | undefined;
  const expires = typeof claim?.expires_at === 'string' ? Date.parse(claim.expires_at) : Number.NaN;
  return Number.isFinite(expires) && expires > now.getTime();
}

/** One row a hold writes: a path's bytes and mode (null for a remove) and the version its write read. */
interface HeldRow {
  path: string;
  content: Buffer | null;
  mode: number | null;
  base: string;
}

/**
 * The rows `held` writes into the open held change whose rows of its paths
 * are `prior` (see the header): a new path takes the write's base; a path the
 * write read from the held copy (`heldRead`) is replaced while it still holds
 * the bytes read, and keeps its base; any other held path is kept when the
 * write holds its bytes and mode, replaced by a remove, or written over a
 * remove, and keeps its base. `stale`: held paths read that changed since;
 * `overlap`: held paths the write changes without having read them.
 */
function joinRows(held: ConfigChangeHeld, prior: Map<string, HeldFile>, read: HeldRead['files'] | null): { rows: HeldRow[]; stale: string[]; overlap: string[] } {
  const rows: HeldRow[] = [];
  const stale: string[] = [];
  const overlap: string[] = [];
  const next = [
    ...held.files.map((f) => ({ path: f.path, content: Buffer.from(f.bytes), mode: f.mode as number | null })),
    ...held.removes.map((path) => ({ path, content: null, mode: null })),
  ];
  for (const file of next) {
    const was = prior.get(file.path);
    if (!was) {
      rows.push({ ...file, base: held.base });
      continue;
    }
    if (read && Object.hasOwn(read, file.path)) {
      if (heldDigest(was.content) !== read[file.path]) stale.push(file.path);
      else rows.push({ ...file, base: was.base });
      continue;
    }
    const same = file.content !== null && was.content !== null && file.mode === was.mode && Buffer.compare(file.content, was.content) === 0;
    if (same) continue;
    if (file.content === null || was.content === null) rows.push({ ...file, base: was.base });
    else overlap.push(file.path);
  }
  return { rows, stale, overlap };
}

/**
 * Store `held`, the change of session `sessionId`, as its open held change
 * request: a new one, or the one the session holds open, by the join rule of
 * the header. One transaction under a try-lock of the session
 * (`heldChangeLockKey`): a second write of the session at the same moment
 * answers 503 `config_busy`, as does an update while a person's merge claims
 * the request. A write of a held path that was not built on the held copy and
 * changes it: 409 `held_change_overlap` naming the request and the paths. A
 * write built on a held copy that changed since (another write of the
 * session, a merge, a close): 409, today's revision conflict, so a manifest
 * writer reads again. Past 500 paths or 25 MiB in all: 400
 * `config_change_too_large`. `claimAnswer` is asked last, inside the
 * transaction: false (the request answered already) throws
 * {@link HoldAnswerLostError} and nothing commits. A refusal writes nothing.
 */
export async function holdConfigChange(input: {
  project: Pick<ProjectRow, 'projectId' | 'accountId' | 'defaultBranch'>;
  /** The session whose held change this is; or a held key: a person's suggestion (`path_access` on). */
  sessionId: string | HeldKey;
  /** The person the session acts for: the request's `created_by`. */
  createdBy: string;
  held: ConfigChangeHeld;
  message: string;
  /** The held copy the write was built on (`ParsedManifest.held`), when it read one. */
  heldRead?: HeldRead | null;
  /** Whether the request may still answer this hold (`claimRequestAnswer`); absent: always. */
  claimAnswer?: () => boolean;
  /** `path_access` on for the project: a session's held change keeps a revision ({@link nextRevision}). */
  pathAccess?: boolean;
}): Promise<HoldResult> {
  const { project, held, message } = input;
  const key = keyOf(input.sessionId);
  const sessionId = 'session' in key ? key.session : null;
  const busy = (error: string): HoldRefusal => ({ ok: false, status: 503, code: 'config_busy', error, detail: { retryable: true } });
  // Today's revision conflict (`revisionConflictMessage`, lib/config-save.ts), which the manifest retry reads again on.
  const readAgain = (path: string): HoldRefusal => ({ ok: false, status: 409, code: 'config_conflict', error: `File "${path}" changed since it was read`, conflict: true });
  const written = [...held.files.map((f) => f.path), ...held.removes];
  try {
    return await withDbTransaction(async (): Promise<HoldResult> => {
      const [lock] = await db.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${heldChangeLockKey(project.projectId, key)}, 0)) as locked`,
      );
      if (!lock?.locked) return busy(`Another config write of this ${sessionId ? 'session' : 'person'} is being held right now. Nothing was saved. Try again.`);
      const now = new Date();
      const open = await openHeldChange(project.projectId, key, { forUpdate: true });
      if (open && mergeClaimLive(open, now)) {
        return busy(`A person is merging change request #${open.number} right now. Nothing was saved. Try again after the merge.`);
      }
      // A held copy that is no longer the open held change (merged, closed, or another one): the write reads again.
      const read = input.heldRead ?? null;
      if (read && read.crId !== open?.crId) return readAgain(written.find((path) => Object.hasOwn(read.files, path)) ?? written[0]!);
      const heldRows = open ? await heldRowsAt(open.crId, written) : new Map<string, HeldFile>();
      const joined = joinRows(held, heldRows, read ? read.files : null);
      if (joined.stale.length) return readAgain(joined.stale[0]!);
      if (joined.overlap.length) {
        const paths = joined.overlap;
        return {
          ok: false,
          status: 409,
          code: HELD_CHANGE_OVERLAP_CODE,
          error:
            `Change request #${open!.number} holds another change of ${paths.join(', ')} from this ${sessionId ? 'session' : 'person'}, which this write was not built on. ` +
            // A whole-file write carries no read of the held copy, so the same session cannot build on it: it waits.
            `Nothing was saved. Write ${paths.length === 1 ? 'it' : 'them'} again after a person merges or closes change request #${open!.number}.`,
          detail: { change_request: { cr_id: open!.crId, number: open!.number }, paths },
        };
      }
      const reason = held.needs_person?.code ?? null;
      const detail = held.needs_person ? heldDetail(held.needs_person) : null;
      let row: ChangeRequestRow;
      let record: HeldChangeRecord;
      if (open) {
        const prior = heldChangeOf(open);
        record = {
          base: prior?.base ?? held.base,
          author: prior?.author ?? held.author,
          // A reason a check gave stays until another check gives one.
          reason: reason ?? prior?.reason ?? HELD_FOR_AUTOMERGE,
          detail: reason ? detail : (prior?.detail ?? null),
          // A person's suggestion: each join is a new revision, and adds what accepting it asks. A session's: a revision.
          ...('person' in key ? suggestionFields(prior, held) : nextRevision(prior, input.pathAccess === true)),
        };
        const [updated] = await db
          .update(changeRequests)
          .set({
            title: titleOf(message),
            description: descriptionAfter(open.description, message),
            updatedAt: now,
            // An update is activity: it keeps the request from the 7-day expiry (lastActivitySql).
            metadata: withLastActivity(now, sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ [HELD_CHANGE_KEY]: record })}::jsonb`),
          })
          .where(eq(changeRequests.crId, open.crId))
          .returning();
        row = updated!;
      } else {
        record = { base: held.base, author: held.author, reason: reason ?? HELD_FOR_AUTOMERGE, detail, ...('person' in key ? suggestionFields(null, held) : nextRevision(null, input.pathAccess === true)) };
        // Inside this transaction: each number allocation is a savepoint.
        const inserted = await insertChangeRequest(
          {
            accountId: project.accountId,
            projectId: project.projectId,
            title: titleOf(message),
            description: message,
            baseRef: project.defaultBranch,
            headRef: heldKeyRef(key),
            status: 'open',
            originSessionId: sessionId,
            createdBy: input.createdBy,
            metadata: sessionId ? { [OPENED_BY_SESSION_KEY]: sessionId, [HELD_CHANGE_KEY]: record } : { [HELD_CHANGE_KEY]: record },
          },
          withDbTransaction,
        );
        if (!inserted) return busy('No change request number could be allocated. Nothing was saved. Try again.');
        row = inserted;
      }
      // Empty when the write holds the bytes of every held path it names: the request keeps its files.
      if (joined.rows.length > 0) {
        await db
          .insert(configHeldFiles)
          .values(joined.rows.map((f) => ({ crId: row.crId, ...f, updatedAt: now })))
          .onConflictDoUpdate({
            target: [configHeldFiles.crId, configHeldFiles.path],
            set: { content: sql`excluded.content`, mode: sql`excluded.mode`, base: sql`excluded.base`, updatedAt: sql`excluded.updated_at` },
          });
      }
      const [size] = await db.execute<{ paths: number; bytes: string }>(
        sql`select count(*)::int as paths, coalesce(sum(octet_length(${configHeldFiles.content})), 0)::bigint as bytes
              from ${configHeldFiles} where ${configHeldFiles.crId} = ${row.crId}`,
      );
      const paths = Number(size?.paths ?? 0);
      const bytes = Number(size?.bytes ?? 0);
      // Thrown, so the transaction writes nothing.
      if (paths > CONFIG_CHANGE_MAX_PATHS || bytes > CONFIG_CHANGE_MAX_BYTES) throw new HeldChangeTooLarge(paths, bytes);
      // Last: the hold commits only when the request answers it. A request its deadline answered rolls it back.
      if (input.claimAnswer && !input.claimAnswer()) throw new HoldAnswerLostError(project.projectId);
      return { ok: true, cr: row, updated: open !== null, record };
    });
  } catch (error) {
    if (!(error instanceof HeldChangeTooLarge)) throw error;
    return {
      ok: false,
      status: 400,
      code: 'config_change_too_large',
      error:
        `The held change of this ${sessionId ? 'session' : 'person'} would name ${error.paths} paths and ${error.bytes} bytes; one holds at most ${CONFIG_CHANGE_MAX_PATHS} paths and ${CONFIG_CHANGE_MAX_BYTES} bytes. ` +
        'Nothing was saved. A person merges or closes it first.',
    };
  }
}

/**
 * One held path: its bytes (null for a remove), the mode the save would send
 * (null when the store names none), and the version the write that set it
 * read.
 */
interface HeldFile {
  path: string;
  content: Buffer | null;
  mode: number | null;
  base: string;
}

const HELD_FILE_COLUMNS = { path: configHeldFiles.path, content: configHeldFiles.content, mode: configHeldFiles.mode, base: configHeldFiles.base };

/** The held files of request `crId`, in byte order of their paths. At most 500 rows (the store's bound). */
async function heldFilesOf(crId: string): Promise<HeldFile[]> {
  const rows = await db.select(HELD_FILE_COLUMNS).from(configHeldFiles).where(eq(configHeldFiles.crId, crId)).orderBy(asc(configHeldFiles.path));
  return rows.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

/** The held files of request `crId` at `paths`, by path. */
async function heldRowsAt(crId: string, paths: string[]): Promise<Map<string, HeldFile>> {
  const rows = await db
    .select(HELD_FILE_COLUMNS)
    .from(configHeldFiles)
    .where(and(eq(configHeldFiles.crId, crId), inArray(configHeldFiles.path, paths)));
  return new Map(rows.map((row) => [row.path, row]));
}

// ─── the held copy a manifest writer reads ───────────────────────────────────

/**
 * A reader of the head with `rows` laid over it: a listing drops every held
 * path and adds the held writes; a read of a held write answers its bytes.
 * Each held path read is recorded in `read` with its digest, and each held
 * path (a write or a remove) inside a folder listed is added to `listed`.
 */
function heldOverlay(head: VersionReader, rows: HeldFile[], read: HeldRead['files'], listed: Set<string>): VersionReader {
  const held = new Map(rows.map((row) => [row.path, row]));
  return {
    // A compile over the held copy is bounded as one over the head.
    ...(head.maxReadBytes !== undefined ? { maxReadBytes: head.maxReadBytes } : {}),
    async list(folder, recursive) {
      const under = folder ? `${folder}/` : '';
      const inside = (path: string) => path.startsWith(under) && (recursive || !path.slice(under.length).includes('/'));
      const entries = (await head.list(folder, recursive)).filter(([path]) => !held.has(path));
      for (const row of rows) {
        if (!inside(row.path)) continue;
        listed.add(row.path);
        if (row.content !== null) entries.push([row.path, row.content.byteLength]);
      }
      return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async read(path) {
      const row = held.get(path);
      if (!row) return head.read(path);
      // A listing never shows a held remove, so the compile never reads one.
      if (row.content === null) throw new Error(`The compile read ${path}, which the held change removes`);
      read[path] = heldDigest(row.content);
      return [DECODER.decode(row.content), heldDigest(row.content)!];
    },
  };
}

/**
 * The held files `rows` laid over version `head` ({@link heldOverlay}) and
 * compiled as the volume read compiles a version, the held paths the compile
 * read (`read`), and the held paths inside a folder it listed (`listed`). The
 * reads of the head take its stored compile record first, and each listing
 * reads at most `CONFIG_LIST_MAX_PAGES` pages.
 */
async function compileHeld(
  cv: ConfigVolume,
  head: string,
  rows: HeldFile[],
  manifestPath: string | null,
): Promise<{ compiled: CompiledVersion; read: HeldRead['files']; listed: Set<string> }> {
  const { reader } = await versionReaderOf(cv, head, { maxListPages: CONFIG_LIST_MAX_PAGES });
  const read: HeldRead['files'] = {};
  const listed = new Set<string>();
  const compiled = await compileFromReader(heldOverlay(reader, rows, read, listed), head, manifestPath);
  return { compiled, read, listed };
}

/**
 * The manifest a writer edits when its session holds a change open (see the
 * header): the held files laid over the head `head`, compiled as the volume
 * read compiles a version ({@link compileHeld}), with `commit` the head (the
 * save's base) and `held` the request and the held files the compile read.
 * Null, and the writer reads the head as before, when the writer is no agent
 * session, its session holds no change open, the compile reads no held file,
 * or the held copy does not compile over the head (the write then answers 409
 * `held_change_overlap` when it changes a held file). One query for a writer
 * with no open held change; else one for the files, then the compile reads
 * of the head (its stored compile record first).
 */
export async function heldManifestFor(
  project: Pick<ProjectRow, 'projectId' | 'manifestPath'>,
  head: string,
  writerRef: ConfigWriterRef,
): Promise<ParsedManifest | null> {
  const writer = await writerRef();
  // A person's suggestion (`path_access` on) is read through as a session's held change is.
  const key = writer ? writerHeldKey(writer, !writer.system && !writer.sessionPrincipal && personSuggests(project)) : null;
  if (!key) return null;
  const open = await openHeldChange(project.projectId, key);
  if (!open) return null;
  const rows = await heldFilesOf(open.crId);
  const cv = rows.length > 0 ? await findConfigVolume(project.projectId) : null;
  if (!cv) return null;
  const { compiled, read } = await compileHeld(cv, head, rows, project.manifestPath ?? null);
  if (Object.keys(read).length === 0) return null;
  if (!compiled.valid || !compiled.manifest) {
    logger.warn('[held-changes] the held copy of a manifest does not compile over the head; the writer reads the head', {
      projectId: project.projectId,
      crId: open.crId,
      issue: compiled.issues[0]?.code ?? 'no_manifest',
    });
    return null;
  }
  const manifest = parsedManifestFromFile(compiled.manifest);
  manifest.held = { crId: open.crId, files: read };
  return manifest;
}

// ─── merge ───────────────────────────────────────────────────────────────────

/**
 * How long a merge claims a held request (`held_merge`): an update of the
 * session and a second merge are refused while it is live. Far above the
 * request deadline (25 s), so a merge that runs to its end keeps its claim;
 * a crashed merge frees the request after it.
 */
export const HELD_MERGE_CLAIM_MS = 5 * 60_000;

/** Claim the open request `crId` for one merge; false when it is not open or another merge holds a live claim. */
async function claimHeldMerge(crId: string, token: string, now: Date): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + HELD_MERGE_CLAIM_MS).toISOString();
  const claimed = await db
    .update(changeRequests)
    .set({ metadata: sql`coalesce(${changeRequests.metadata}, '{}'::jsonb) || ${JSON.stringify({ [HELD_MERGE_KEY]: { token, expires_at: expiresAt } })}::jsonb` })
    .where(
      and(
        eq(changeRequests.crId, crId),
        eq(changeRequests.status, 'open'),
        sql`not coalesce(kortix.try_timestamptz(${changeRequests.metadata} -> ${HELD_MERGE_KEY} ->> 'expires_at') > ${now.toISOString()}::timestamptz, false)`,
      ),
    )
    .returning({ crId: changeRequests.crId });
  return claimed.length > 0;
}

/** Drop this merge's claim; a claim another merge took after it expired stays. */
async function releaseHeldMerge(crId: string, token: string): Promise<void> {
  await db
    .update(changeRequests)
    .set({ metadata: sql`${changeRequests.metadata} - ${HELD_MERGE_KEY}::text` })
    .where(and(eq(changeRequests.crId, crId), sql`${changeRequests.metadata} -> ${HELD_MERGE_KEY} ->> 'token' = ${token}`));
}

/** A refusal of a held change's merge: a git merge's, or 404 when the merging person's scope hides a held path ({@link hiddenPath}). */
export type HeldMergeRefusal = Omit<MergeRefusal, 'status'> & { status: MergeRefusal['status'] | 400 | 404 };

function refuse<S extends HeldMergeRefusal['status']>(status: S, code: string, body: Record<string, unknown>): HeldMergeRefusal & { status: S } {
  return { ok: false, status, code, body: { ...body, code } };
}

/** 404 `config_file_not_found`: the merging person's agent and skill scope hides a held path. As a file route answers a hidden path, no path is named. */
function hiddenPath(): HeldMergeRefusal & { status: 404 } {
  return refuse(404, CONFIG_FILE_HIDDEN_CODE, { error: 'File not found. Nothing was merged.' });
}

/** 409 `CR_HELD_BASE_UNAVAILABLE`: the version a held change is based on is not served (the workspace left its volume, or the version is gone). */
function baseUnavailable(cr: Pick<ChangeRequestRow, 'number'>): MergeRefusal & { status: 409 } {
  return refuse(409, 'CR_HELD_BASE_UNAVAILABLE', {
    error: `The config version change request #${cr.number} is based on is not served now. Nothing was merged. Close it; the agent makes the change again.`,
  });
}

/** 409 `CR_HELD_FILES_GONE`: a closed held change keeps no files. */
function filesGone(cr: Pick<ChangeRequestRow, 'number' | 'status'>): MergeRefusal & { status: 409 } {
  return refuse(409, 'CR_HELD_FILES_GONE', {
    error: `Change request #${cr.number} is ${cr.status}: its held change is gone. The agent makes the change again.`,
  });
}

const MAY_HAVE_LANDED = new Set<string>(Object.values(CONFIG_SAVE_MAY_HAVE_LANDED));
const DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

/** 409 `MERGE_CONFLICT`: another write changed `conflicts` since the held change read them. */
function mergeConflict(cr: Pick<ChangeRequestRow, 'number'>, conflicts: string[]): MergeRefusal & { status: 409 } {
  return refuse(409, 'MERGE_CONFLICT', {
    error: `Another write changed ${conflicts.join(', ')} since change request #${cr.number} was held. Nothing was merged. Close it; the agent makes the change again on the current config.`,
    conflicts,
  });
}

/** A refusal of `applyConfigChange` as the merge route answers it (`change-request-merge.ts`'s codes). */
function mergeRefusal(cr: Pick<ChangeRequestRow, 'number'>, outcome: Exclude<ConfigChangeOutcome, { status: 'applied' }>): MergeRefusal {
  if (outcome.status === 'head_moved') return baseUnavailable(cr);
  const { code, error } = outcome;
  // A file another write moved since the base (the restore's guard), or a remove of a path the base no longer holds.
  if (code === 'config_conflict' || code === 'config_path_not_found') return mergeConflict(cr, outcome.files ?? outcome.paths ?? []);
  if (code === 'config_base_invalid' || code === 'config_base_unknown') return baseUnavailable(cr);
  const findings = { findings: outcome.findings ?? [], findings_total: outcome.findings_total ?? 0 };
  if (code === 'config_secret_detected') {
    return refuse(409, 'CR_SECRET_DETECTED', {
      error: `Change request #${cr.number} adds what looks like a secret. Nothing was merged.`,
      ...findings,
      remediation:
        'Store the value as a Kortix secret (`kortix secrets request <NAME>`) and read it from the environment; the agent makes the change again. ' +
        `A person who checked the finding may merge anyway: \`kortix cr merge ${cr.number} --allow-secrets\`.`,
    });
  }
  if (code === 'config_secret_override_refused') {
    return refuse(403, 'CR_SECRET_OVERRIDE_REFUSED', { error: `${error}`, ...findings, remediation: 'Only a person merges past the secret check.' });
  }
  if (outcome.http_status === 403) {
    // The merging person lacks a right the checks ask for: thrown as the route's own permission check throws it.
    const action = refusalActionOf(outcome.action);
    return { ok: false, status: 403, code, body: { error, code, action }, rethrow: buildDenialError(action, code, error) };
  }
  if (code === 'MANIFEST_INVALID') {
    return refuse(422, 'MANIFEST_INVALID', {
      error: `The config change request #${cr.number} would save does not validate. Nothing was merged.`,
      issues: outcome.issues ?? [],
      ...(outcome.issue_count !== undefined ? { issue_count: outcome.issue_count } : {}),
    });
  }
  if (outcome.http_status === 503) return refuse(503, code, { error, ...(outcome.retryable ? { retryable: true } : {}) });
  return refuse(409, code, { error });
}

/**
 * The merge's `check` of `applyConfigChange`: the agent and pinned-session
 * checks the trigger routes ask a person who writes a trigger
 * ({@link triggerAgentRefusal}), asked of the merging person on every save
 * attempt, with the config of the version it saves on and the config it
 * makes. The first attempt saves on the head when no held path moved since
 * its base ({@link movedSinceTheirBases}). A refusal is 403
 * `agent_not_accessible`, the trigger routes' code, with the action they
 * ask. It names the trigger and its agent only when a file the person may
 * read declares the trigger: the root manifest, or a file the change writes
 * (the merge answered 404 before for a file their scope hides). A config
 * that does not compile asks nothing: check 6 refuses it.
 */
function triggerAgentCheck(input: HeldMergeInput, files: HeldFile[]) {
  const written = new Set(files.filter((f) => f.content !== null).map((f) => f.path));
  return async (before: CompiledVersion, after: CompiledVersion): Promise<ConfigChangeRefused | null> => {
    const next = triggersOf(after);
    if (!next) return null;
    const refusal = await triggerAgentRefusal(input.actor, { row: input.project, userId: input.mergedBy }, triggersOf(before) ?? NO_TRIGGERS, next, PERSON_CALLER);
    if (!refusal) return null;
    const named = refusalNamesTrigger(refusal, after, written);
    return { status: 'refused', http_status: 403, code: 'agent_not_accessible', error: triggerRefusalMessage(input.cr, refusal, named), action: refusal.action };
  };
}

/**
 * The message of a {@link triggerAgentCheck} refusal: the trigger's slug and
 * agent only when `named`; never a pinned session's agent. A pinned session
 * the person may not read reads the same whether it is private or deleted.
 */
function triggerRefusalMessage(cr: Pick<ChangeRequestRow, 'number'>, refusal: TriggerAgentRefusal, named: boolean): string {
  const verb = refusal.action === PROJECT_ACTIONS.PROJECT_TRIGGER_CREATE ? 'adds' : 'changes';
  const trigger = named ? `trigger "${refusal.trigger.slug}"` : 'a trigger';
  const head = `Change request #${cr.number} ${verb} ${trigger}.`;
  if (refusal.refused === 'session') {
    return `${head} It is pinned to a session you may not open, or to one that no longer exists. Nothing was merged. If that session still exists, a person who may open it and run its agent can merge the change request.`;
  }
  const why =
    refusal.refused === 'session_agent'
      ? 'is pinned to a session whose agent you may not run'
      : named
        ? `starts the ${refusal.agent} agent, which you may not run`
        : 'starts an agent you may not run';
  return `${head} It ${why}. Nothing was merged. A person who may run that agent can merge it.`;
}

/**
 * The held paths another write moved between the base each was written on
 * and `head`, in byte order: the paths of each base are compared at `head`,
 * one base at a time, by the rule of a retry (`volumePathsMoved`, which reads
 * nothing for a base that is `head`). An empty list means the change may be
 * saved on `head`, so the first save attempt and its checks read the head's
 * config, not a stale base's.
 */
async function movedSinceTheirBases(cv: ConfigVolume, head: string, files: HeldFile[]): Promise<string[]> {
  const byBase = new Map<string, string[]>();
  for (const file of files) byBase.set(file.base, [...(byBase.get(file.base) ?? []), file.path]);
  const moved: string[] = [];
  for (const [from, paths] of byBase) moved.push(...(await volumePathsMoved(cv, from, head, paths)));
  return moved.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/**
 * What a held change's merge runs once it is recorded (Config Volume Plan
 * P4.5), as a git merge does after its move (`afterMerge`,
 * change-request-merge.ts): the goal its origin session works on wakes
 * (lib/goal-wake.ts), and one `change_request.merged` event runs every
 * trigger it matches and tells the origin session that its request merged
 * (lib/change-request-triggers.ts). `merge_commit_sha` is the version id: a
 * held change lands as a version, never a commit. The version's own
 * after-save steps (its compile record, its path index,
 * `notifyConfigVersionSaved`, the steps that read the config) already ran in
 * `applyConfigChange`. Never throws, never waits: the merge is durable.
 */
export function afterHeldChangeMerged(merged: { project: ProjectRow; row: ChangeRequestRow; versionId: string }): void {
  const { project, row, versionId } = merged;
  const projectId = project.projectId;
  logger.info('[held-changes] a held config change merged', { projectId, crId: row.crId, versionId });
  const warn = (what: string) => (error: unknown) =>
    logger.warn(`[held-changes] ${what} after a held change merged failed`, { projectId, crId: row.crId, error: error instanceof Error ? error.name : typeof error });
  // SEAM (Triggers, "change request merged" source).
  void import('./lib/goal-wake')
    .then(({ wakeGoalForMergedChangeRequest }) => wakeGoalForMergedChangeRequest({ project, changeRequest: row }))
    .catch(warn('the goal wake'));
  void import('./lib/change-request-triggers')
    .then(({ emitChangeRequestsMerged }) =>
      emitChangeRequestsMerged(
        project,
        [
          {
            cr_id: row.crId,
            number: row.number,
            title: row.title,
            base_ref: row.baseRef,
            head_ref: row.headRef,
            merge_commit_sha: versionId,
            origin: { session_id: row.originSessionId, created_by: row.createdBy },
          },
        ],
        row.originSessionId,
      ),
    )
    .catch(warn('the change_request.merged event'));
}

/** Whether `path` is the file of an agent or a skill the caller's scope hides (`ResourceDenier`). */
export interface PathDenier {
  isDenied: (path: string) => boolean;
}

/**
 * The caller's agent and skill scope over a held change. The routes bind it
 * to the request (`heldChangeScope`, lib/change-request-read.ts), on the
 * helpers of the file routes and the config version routes:
 * - `applies`: whether the scope applies to the caller; false reads no config.
 * - `versions`: what it hides at the version `head` and at each of `refs`,
 *   at most `max` of them read (`resourceDeniersAtVersions`): `undefined` for
 *   a config that does not load, or a ref past `max`.
 * - `config`: what it hides by the agents and skills one config declares
 *   (`denierFromConfig`): the held change's own config, which is no version.
 * The diff leaves out what it hides, and the merge refuses a change that
 * writes it ({@link hiddenInHeldChange}).
 */
export interface HeldScope {
  applies(): Promise<boolean>;
  versions(head: string, refs: string[], max: number): Promise<{ head: PathDenier | null | undefined; at: (ref: string) => PathDenier | null | undefined } | null>;
  config(declared: DeclaredResources): Promise<PathDenier | null>;
}

/**
 * The most bases a held change's scope reads besides the head: the bound of
 * a file route's scope (`MAX_VERSION_CONFIGS`, lib/project-resources.ts). The
 * scope of a held change written on more bases fails closed.
 */
const HELD_SCOPE_MAX_BASES = 3;

/** What the scope hides from its caller: a test on a path, or null when it hides none. */
type HiddenPaths = ((path: string) => boolean) | null;

/** The versions a held change's files were written on: its record's base, then each other base of a held file. */
function heldBases(base: string, files: Array<Pick<HeldFile, 'base'>>): string[] {
  return [base, ...new Set(files.map((f) => f.base).filter((b) => b !== base))];
}

/** A path that one of `deniers` denies; null when none denies a path. */
function anyDenies(deniers: Array<PathDenier | null | undefined>): HiddenPaths {
  const all = deniers.filter((denier): denier is PathDenier => !!denier);
  return all.length ? (path) => all.some((denier) => denier.isDenied(path)) : null;
}

/**
 * What a scope hides when the configs it needs do not decide it (fail
 * closed): every path but a manifest file at the root, as the file routes'
 * `failClosedDenier` (lib/project-resources.ts) hides. The root manifest is
 * config, not an agent's or a skill's file, and it shows why the config does
 * not load. A manifest path below the root is hidden too: a skill folder can
 * hold it.
 */
function everyPathButRootManifest(manifestPath: string | null): (path: string) => boolean {
  const yaml = manifestCandidatePaths(manifestPath);
  const root = new Set(
    [...yaml, yaml[0]!.replace(/\.ya?ml$/i, '.toml')].map(normalizedPath).filter((path): path is string => path !== null && !path.includes('/')),
  );
  return (path) => !root.has(path);
}

/**
 * What `scope` hides at version `head` and at each of `refs`, for a caller it
 * applies to: null when it hides no path. Undefined when the configs it needs
 * do not decide it, and the caller fails closed, as the config version
 * routes' scope (`hiddenAt`): the volume serves no head (`head` null; logged
 * here), or the config at the head or at one of `refs` does not load (logged
 * by `resourceDeniersAtVersions`).
 */
async function hiddenAtVersions(head: string | null, projectId: string, refs: string[], scope: HeldScope): Promise<HiddenPaths | undefined> {
  if (!head) {
    logger.warn('[held-changes] the config volume serves no head; the scope hides every held path but the root manifest', { projectId });
    return undefined;
  }
  const deniers = await scope.versions(head, refs, refs.length);
  if (!deniers) return null;
  const atRefs = refs.map((ref) => deniers.at(ref));
  if (deniers.head === undefined || atRefs.some((denier) => denier === undefined)) return undefined;
  return anyDenies([deniers.head, ...atRefs]);
}

/**
 * What `scope` hides by the held change's own config, for a caller it applies
 * to: the held files laid over version `head` of `cv` and compiled
 * ({@link compileHeld}, as {@link heldManifestFor} does). A prompt file or a
 * skill folder that only the held config declares (a moved prompt file, a
 * skill folder a legacy root finds by listing) is then hidden, as the merged
 * version will declare it. Null when the compile neither reads a held file
 * nor lists a folder that holds one (the change adds nothing to the config:
 * the head's decides), or the config hides no path. Undefined, logged, when
 * it does not compile or a read of it fails: it does not decide the scope.
 */
async function hiddenByHeldConfig(
  cv: ConfigVolume,
  head: string,
  project: Pick<ProjectRow, 'projectId' | 'manifestPath'>,
  files: HeldFile[],
  scope: HeldScope,
): Promise<HiddenPaths | undefined> {
  let declared: DeclaredResources | null = null;
  let issue = 'invalid';
  try {
    const { compiled, read, listed } = await compileHeld(cv, head, files, project.manifestPath ?? null);
    if (Object.keys(read).length === 0 && listed.size === 0) return null;
    if (compiled.valid) declared = declaredResourcesOf(compiled.manifest);
    issue = compiled.valid ? 'not_yaml' : (compiled.issues[0]?.code ?? 'invalid');
  } catch (error) {
    issue = error instanceof Error ? error.name : typeof error;
  }
  if (!declared) {
    logger.warn('[held-changes] the held config does not decide the scope; the scope hides every held path but the root manifest', { projectId: project.projectId, issue });
    return undefined;
  }
  const denier = await scope.config(declared);
  return denier ? (path) => denier.isDenied(path) : null;
}

/**
 * The head a held change's scope reads and its merge saves on: the live head
 * of `cv`. Null when the database records no head the volume serves, or when
 * the live read fails or names no version the volume serves: the scope then
 * fails closed, and the merge answers that the base is unavailable. The
 * record can lag the volume, so it never stands in for the live head: a
 * scope read at a lagging head can miss an agent a later save declared.
 */
async function heldChangeHead(cv: ConfigVolume): Promise<string | null> {
  if (!servableVolumeHead(cv.head)) return null;
  return servableVolumeHead(await readLiveConfigHead(cv).catch(() => null));
}

/**
 * What `scope` hides of held change `files` (record `record`) from its
 * caller, before any read of them: the diff leaves it out, and the merge of
 * a change that writes it answers 404. Null when it hides none, and for a
 * caller the scope does not apply to, which reads no config. A path is hidden
 * when `head` (the live head of `cv`, {@link heldChangeHead}) or a base of the
 * change ({@link heldBases}) makes it the file of an agent or a skill hidden
 * from the caller, or the change's own config does
 * ({@link hiddenByHeldConfig}). Fails closed, each case logged: past
 * {@link HELD_SCOPE_MAX_BASES} bases (no base is read, so none is skipped),
 * with no head, when the config at the head or at a base does not load, or
 * when the held config does not compile or a read of it fails, every held
 * path but a manifest file at the root is hidden
 * ({@link everyPathButRootManifest}).
 */
async function hiddenInHeldChange(
  cv: ConfigVolume,
  head: () => Promise<string | null>,
  project: Pick<ProjectRow, 'projectId' | 'manifestPath'>,
  record: HeldChangeRecord,
  files: HeldFile[],
  scope: HeldScope,
): Promise<HiddenPaths> {
  if (!(await scope.applies())) return null;
  const bases = heldBases(record.base, files);
  if (bases.length > HELD_SCOPE_MAX_BASES) {
    logger.warn('[held-changes] a held change has more bases than its scope reads; the scope hides every held path but the root manifest', {
      projectId: project.projectId,
      bases: bases.length,
      max: HELD_SCOPE_MAX_BASES,
    });
    return everyPathButRootManifest(project.manifestPath ?? null);
  }
  const at = await head();
  const atVersions = await hiddenAtVersions(at, project.projectId, bases, scope);
  const own = at && atVersions !== undefined ? await hiddenByHeldConfig(cv, at, project, files, scope) : undefined;
  if (atVersions === undefined || own === undefined) return everyPathButRootManifest(project.manifestPath ?? null);
  return atVersions && own ? (path) => atVersions(path) || own(path) : (atVersions ?? own);
}

export interface HeldMergeInput {
  /** The merging person; the route refuses a session principal before this (403 `CR_HELD_NEEDS_PERSON`). */
  actor: Actor;
  /** `c.get('authType')`: with the actor, decides whether the merger saves past a secret (`allowSecrets`). */
  authType: string | undefined;
  project: ProjectRow;
  /** The row, read and found `open` by the route. */
  cr: ChangeRequestRow;
  /** The version message; default `Merge CR #<n>: <title>` and the request's description. */
  message: string | null;
  allowSecrets: boolean;
  /** Stored as `merged_by`. */
  mergedBy: string;
  /** The merging person's agent and skill scope, asked as the diff asks it ({@link hiddenInHeldChange}). */
  scope: HeldScope;
  /**
   * A person's suggestion: the revision the merging person read
   * (`metadata.held_change.revision`); another answers 409
   * `suggestion_changed`. With `path_access` on it is required (400
   * `expected_revision_required`).
   */
  expectedRevision?: number;
}

/** {@link mergeHeldChange}'s answer: a merge's, 404 when the merging person's scope hides a held path, or 400 `expected_revision_required`. */
export type HeldMergeResult = MergeChangeRequestResult | (HeldMergeRefusal & { status: 400 | 404 });

/**
 * Merge held request `input.cr`: `applyConfigChange` with its files and
 * removes on the live head (a failed read of it merges nothing: 503
 * `config_volume_unavailable`), as the merging person, so every check runs with that
 * person's rights and a secret needs their `allowSecrets`. A held path the
 * person's agent and skill scope hides ({@link hiddenInHeldChange}: at the
 * head, at a held base or by the held config, and every held path when that
 * scope cannot be decided) answers 404 `config_file_not_found` that names no
 * path, before any answer names a held path: nothing saved, the request open
 * with its files. A held file another write moved between its base and the
 * head answers 409 `MERGE_CONFLICT`, nothing saved, the request open with its
 * files. A trigger the change adds or changes asks the merging person the
 * agent and pinned-session checks of the trigger routes, on the config each
 * save attempt makes ({@link triggerAgentCheck}): a refusal answers 403
 * `agent_not_accessible`, nothing saved, the request open with its files. A
 * storage service without the save contract answers 503 `base_unsupported`
 * or `removes_unsupported`, nothing saved, the request open with its files.
 * Applied: the request is `merged` (`merged_by`,
 * `merged_at`, `metadata.held_change.version_id`; the git-only fields stay
 * null) and its files are deleted, in one transaction. The merge claims the
 * request first (`HELD_MERGE_CLAIM_MS`): a second merge at the same time
 * answers 409 `CR_HELD_MERGE_BUSY`. The answer is today's merge body; `merge`
 * names the version (`merge_commit_sha`) and the version it was saved on;
 * `fast_forward` is true when that is the held change's base, as the merge
 * preview's `can_fast_forward` answers.
 */
export async function mergeHeldChange(input: HeldMergeInput): Promise<HeldMergeResult> {
  const { cr, project } = input;
  let record = heldChangeOf(cr);
  if (!record) return filesGone(cr);
  const token = crypto.randomUUID();
  if (!(await claimHeldMerge(cr.crId, token, new Date()))) {
    return refuse(409, 'CR_HELD_MERGE_BUSY', { error: `Another merge of change request #${cr.number} runs right now, or it is no longer open. Nothing was merged.` });
  }
  const release = () =>
    releaseHeldMerge(cr.crId, token).catch((error: unknown) =>
      logger.warn('[held-changes] could not release a merge claim; it expires by itself', { projectId: project.projectId, crId: cr.crId, error: error instanceof Error ? error.name : typeof error }),
    );
  // A session's held change with `path_access` on: its revision is checked below, after the scope.
  const sessionRevisioned = !isPersonSuggestion(cr) && personSuggests(project);
  if (isPersonSuggestion(cr)) {
    // The claim stops every join (`holdConfigChange`): the record read now is the one this merge lands.
    const accepted = await acceptedSuggestion(input, project);
    if (!accepted.ok) {
      await release();
      return accepted.refusal;
    }
    record = accepted.record;
  } else if (sessionRevisioned) {
    // The same for a session's: the record under the claim, so its revision is the one this merge lands.
    const now = await heldRecordNow(cr.crId);
    if (!now) {
      await release();
      return filesGone(cr);
    }
    record = now;
  }
  let outcome: ConfigChangeOutcome;
  let cv: ConfigVolume | null;
  let headBefore: string | null;
  let base: string;
  try {
    const files = await heldFilesOf(cr.crId);
    if (files.length === 0) {
      await release();
      return filesGone(cr);
    }
    cv = await servedConfigVolume(project);
    if (!cv) {
      await release();
      return baseUnavailable(cr);
    }
    // The live head, read before the scope: the scope reads the head the change saves on. A failed read merges
    // nothing (503 `config_volume_unavailable`, below): the database's record of the head can lag the volume.
    const head = servableVolumeHead(await readLiveConfigHead(cv));
    if (!head) {
      await release();
      return baseUnavailable(cr);
    }
    headBefore = head;
    // The person's scope, before an answer names a held path (a conflict, a secret finding). The diff's: a merge
    // never lands a path its diff hides.
    const hidden = await hiddenInHeldChange(cv, async () => head, project, record, files, input.scope);
    if (hidden && files.some((f) => hidden(f.path))) {
      await release();
      return hiddenPath();
    }
    // Strix review 3: a session's write that joined after the review is a new revision; the merge names the one it read.
    const revisionRefusal = sessionRevisioned ? sessionRevisionRefusal(cr, record.revision, input.expectedRevision) : null;
    if (revisionRefusal) {
      await release();
      return revisionRefusal;
    }
    const conflicts = await movedSinceTheirBases(cv, head, files);
    if (conflicts.length) {
      await release();
      return mergeConflict(cr, conflicts);
    }
    // No held path moved since its base: the change saves on the head, as a save whose own paths did not move does.
    base = head;
    const description = cr.description && cr.description !== cr.title ? `\n\n${cr.description}` : '';
    const message = input.message ?? `Merge CR #${cr.number}: ${cr.title}${description}`;
    // `path_access` on (AD17): the merging person needs `SUGGESTION_ACCEPT_LEVEL` on every held path, and a
    // person's suggestion is saved as its author's change; `merged_by` records the merging person.
    const accepting = personSuggests(project);
    outcome = await applyConfigChange(
      input.actor,
      project,
      {
        files: files.filter((f) => f.content !== null).map((f) => ({ path: f.path, content: DECODER.decode(f.content!) })),
        removes: files.filter((f) => f.content === null).map((f) => f.path),
        base,
        message: boundConfigMessage(message, CONFIG_CHANGE_MAX_MESSAGE_BYTES, ATTRIBUTION_LIMITS.message),
        allowSecrets: input.allowSecrets,
      },
      {
        authType: input.authType ?? '',
        sessionPrincipal: false,
        check: triggerAgentCheck(input, files),
        ...(accepting ? { accept: true } : {}),
        ...(accepting && isPersonSuggestion(cr) ? { author: record.author } : {}),
      },
    );
  } catch (error) {
    await release();
    // A base the volume no longer knows (the pre-check of several bases reads each).
    if (isUnknownVersion(error)) return baseUnavailable(cr);
    if (error instanceof DriveStorageError && error.code && MAY_HAVE_LANDED.has(error.code)) {
      logger.warn('[held-changes] the outcome of a held change merge is not known', { projectId: project.projectId, crId: cr.crId, code: error.code });
      return refuse(error.status === 409 ? 409 : 503, error.code, { error: 'The merge may have landed. Read the change request and the config again before you merge it again.' });
    }
    // A storage service without the save contract: nothing was saved, and the request stays open with its files.
    if (error instanceof ConfigBaseUnsupportedError || error instanceof ConfigRemovesUnsupportedError) return refuse(503, error.code, { error: `${error.message}.` });
    throw volumeReadUnavailable(project.projectId, error) ?? error;
  }
  if (outcome.status !== 'applied') {
    await release();
    return mergeRefusal(cr, outcome);
  }
  const versionId = outcome.version.id;
  const merged = await withDbTransaction(async () => {
    const result = await recordChangeRequestMerge(
      cr.crId,
      { mergedAt: new Date(), mergedBy: input.mergedBy, mergeCommitSha: null, headCommitSha: null, baseCommitSha: null },
      { [HELD_CHANGE_KEY]: { ...record, version_id: versionId } },
    );
    if (result.applied) await db.delete(configHeldFiles).where(eq(configHeldFiles.crId, cr.crId));
    return result;
  });
  if (!merged.applied) {
    await release();
    logger.warn('[held-changes] a held change saved a version, and the request was merged already', { projectId: project.projectId, crId: cr.crId, versionId });
    return refuse(409, 'CR_ALREADY_MERGED', { error: 'Change request is merged' });
  }
  // The version it was saved on: the head itself when the change equaled it, else the version's parent.
  const baseBefore =
    versionId === headBefore
      ? versionId
      : ((await volumeVersionParent(cv, versionId).catch(() => null)) ?? headBefore ?? base);
  afterHeldChangeMerged({ project, row: merged.row, versionId });
  return {
    ok: true,
    row: merged.row,
    body: {
      change_request: serializeChangeRequest(merged.row),
      // `fast_forward` as the merge preview's `can_fast_forward`: saved on the held change's base, so no write landed since.
      merge: { merge_commit_sha: versionId, fast_forward: baseBefore === record.base, base_sha_before: baseBefore, base_sha_after: versionId },
      also_merged: [],
    },
  };
}

/** The record of held request `crId` as it is now (a merge reads it under its claim); null when it holds none. */
async function heldRecordNow(crId: string): Promise<HeldChangeRecord | null> {
  const [row] = await db.select({ headRef: changeRequests.headRef, metadata: changeRequests.metadata }).from(changeRequests).where(eq(changeRequests.crId, crId));
  return row ? heldChangeOf(row) : null;
}

/** 409 `suggestion_changed`: a write joined the held change since the revision the merging person read. */
function suggestionChanged(cr: Pick<ChangeRequestRow, 'number'>, expected: number, revision: number | undefined): HeldMergeRefusal {
  return refuse(409, 'suggestion_changed', {
    error: `Change request #${cr.number} changed since revision ${expected}: it is at revision ${revision ?? 'unknown'}. Nothing was merged. Read it again before you merge it.`,
    revision: revision ?? null,
  });
}

/** 400 `expected_revision_required`: with `path_access` on, an accept names the revision it read. */
function revisionRequired(cr: Pick<ChangeRequestRow, 'number'>, revision: number | undefined): HeldMergeRefusal & { status: 400 } {
  return refuse(400, 'expected_revision_required', {
    error: `Change request #${cr.number} is a suggestion at revision ${revision ?? 'unknown'}: name the revision you read (expected_revision). Nothing was merged.`,
    revision: revision ?? null,
  });
}

/**
 * A session's held change with `path_access` on (Strix review 3): another
 * revision than the one named answers 409 `suggestion_changed`; none named
 * answers 400 `expected_revision_required`. A request with no revision (a
 * hold that ran while the switch turned the flag on: {@link stampHeldRevisions}
 * ran before it) merges without one; its next join gives it one.
 */
function sessionRevisionRefusal(cr: Pick<ChangeRequestRow, 'number'>, revision: number | undefined, expected: number | undefined): HeldMergeRefusal | null {
  if (expected !== undefined && revision !== expected) return suggestionChanged(cr, expected, revision);
  if (expected === undefined && revision !== undefined) return revisionRequired(cr, revision);
  return null;
}

/**
 * A person's suggestion under this merge's claim: its record read again,
 * the revision the merging person read (409 `suggestion_changed` when a
 * later write joined it since), and what accepting it asks (AD17,
 * `requires`): a path below its need or a section action IAM refuses answers
 * 403, as the save's own check (`config_level_insufficient`, or the action's
 * refusal; `skill_not_readable` for a skill it adds to an agent's list that
 * the merging person does not read, AD39). A suggestion with no
 * requirements stored is never accepted. With `path_access` on, an accept
 * that names no revision answers 400 `expected_revision_required` after
 * those checks: no client merges a write its author added after the review
 * without naming what it read.
 */
async function acceptedSuggestion(
  input: HeldMergeInput,
  project: Pick<ProjectRow, 'projectId' | 'manifestPath' | 'metadata'>,
): Promise<{ ok: true; record: HeldChangeRecord } | { ok: false; refusal: HeldMergeRefusal }> {
  const { cr } = input;
  const record = await heldRecordNow(cr.crId);
  if (!record) return { ok: false, refusal: filesGone(cr) };
  if (input.expectedRevision !== undefined && record.revision !== input.expectedRevision) {
    return { ok: false, refusal: suggestionChanged(cr, input.expectedRevision, record.revision) };
  }
  const root = project.manifestPath ?? 'kortix.yaml';
  const short = await requirementShortfall(record.requires ?? FAIL_CLOSED_REQUIREMENTS, await loadSuggestionAccepter(input.actor, project.projectId), root);
  if (!short) {
    if (input.expectedRevision === undefined && personSuggests(project)) {
      return { ok: false, refusal: revisionRequired(cr, record.revision) };
    }
    return { ok: true, record };
  }
  if ('tree' in short) {
    // AD39: a skill the suggestion adds to an agent's list, which the merging person does not read.
    const read = short.need === 'read';
    const error = `Accepting this suggestion needs ${short.need} on ${short.tree}; the merging person has ${short.level} there.${read ? ' It adds that skill to an agent.' : ''}`;
    const action = read ? PROJECT_ACTIONS.PROJECT_FILE_READ : treeWriteAction(short.tree, root);
    const code = read ? SKILL_NOT_READABLE : 'config_level_insufficient';
    return { ok: false, refusal: { ok: false, status: 403, code, body: { error, code, action }, rethrow: buildDenialError(action, code, error) } };
  }
  const verdict = await authorize(input.actor, short.action, { type: 'project', id: project.projectId });
  const denial = buildDenialError(short.action, verdict.reason);
  return { ok: false, refusal: { ok: false, status: 403, code: verdict.reason, body: { error: denial.message, code: verdict.reason, action: short.action }, rethrow: denial } };
}

// ─── diff and merge preview ──────────────────────────────────────────────────

/** Volume stats and file reads one held diff runs at once. */
export const HELD_DIFF_CONCURRENCY = 8;
/** The most bytes of patch text one held diff answers; over it, `patch` is '' and `patch_truncated` true. */
export const HELD_PATCH_MAX_BYTES = 2 * 1024 * 1024;

/** The diff route's body for a held change, in today's shape. `head_sha` is '' while no version holds the change. */
export interface HeldDiff {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  files: GitCommitFile[];
  files_changed: number;
  additions: number;
  deletions: number;
  patch: string;
  patch_truncated: boolean;
}

/** A refusal is 409: `CR_HELD_FILES_GONE` or `CR_HELD_BASE_UNAVAILABLE`. A volume outage throws (503). */
export type HeldDiffResult = { ok: true; diff: HeldDiff } | (MergeRefusal & { status: 409 });

/** A version the volume does not know (`ConfigVersionInvalidError`, or Platinum's own answer). */
function isUnknownVersion(error: unknown): boolean {
  return error instanceof ConfigVersionInvalidError || (error instanceof DriveStorageError && (error.code === 'commit_not_found' || error.code === 'read_point_gone'));
}

/** One path at version `at`: its size and permission bits (null when the stat names none), or null for no file. One Platinum stat (again while the version's index is pending). */
async function fileAt(cv: ConfigVolume, path: string, at: string): Promise<{ size: number; mode: number | null } | null> {
  try {
    const stat = await whileIndexPending(() => statVolumeFile(cv.volume, `/${path}`, at));
    if (stat.type !== 'file') return null;
    const bits = (stat.mode ?? 0) & 0o7777;
    return { size: stat.size, mode: bits === 0 ? null : bits };
  } catch (error) {
    if (error instanceof DriveStorageError && error.status === 404 && error.code === 'path_not_found') return null;
    throw error;
  }
}

/**
 * The diff of held request `cr`, in the diff route's shape.
 *
 * Open: its files, each against the base its write read. Every read is
 * bounded by the held change, never by the size of the config: one stat per
 * held path at its base (at most 500, {@link HELD_DIFF_CONCURRENCY} at once);
 * the bases' bytes of those paths only when they hold at most
 * `DIFF_BLOB_FETCH_MAX_BYTES` (64 MiB) in all (else the files are listed by
 * presence, without counts, and the patch is ''); the held bytes are at most
 * 25 MiB (the store's bound). Each file is diffed as git does
 * (`fileChangePatch`): a line diff only when its two sides hold at most
 * `DIFF_TEXT_MAX_BYTES` (1 MiB), all files sharing one `DIFF_LINE_BUDGET_MS`
 * (250 ms) budget; past either, git's binary form. A patch over
 * {@link HELD_PATCH_MAX_BYTES} (2 MiB) answers '' and `patch_truncated`.
 *
 * Merged: the saved version against the version before it (`volumeCommitDiff`,
 * with its own bounds). Closed: 409 `CR_HELD_FILES_GONE`.
 *
 * `hide`: the caller's agent and skill scope. Open: as the merge asks it
 * ({@link hiddenInHeldChange}). Merged: at the head, the saved version and
 * the version before it; every path but a manifest file at the root when the
 * volume serves no head or one of their configs does not load.
 * A path it hides is left out of `files`, the counts and the patch, before
 * any read of it.
 */
export async function heldChangeDiff(project: Pick<ProjectRow, 'projectId' | 'manifestPath'>, cr: ChangeRequestRow, hide?: HeldScope): Promise<HeldDiffResult> {
  const record = heldChangeOf(cr);
  if (!record || cr.status === 'closed') return filesGone(cr);
  const cv = await findConfigVolume(project.projectId);
  if (!cv) return baseUnavailable(cr);
  try {
    if (cr.status === 'merged') {
      if (!record.version_id) return filesGone(cr);
      return { ok: true, diff: await versionDiff(cv, project, record.version_id, hide) };
    }
    const files = await heldFilesOf(cr.crId);
    if (files.length === 0) return filesGone(cr);
    const hidden = hide ? await hiddenInHeldChange(cv, () => heldChangeHead(cv), project, record, files, hide) : null;
    return { ok: true, diff: await openDiff(cv, record.base, hidden ? files.filter((f) => !hidden(f.path)) : files) };
  } catch (error) {
    if (isUnknownVersion(error)) return baseUnavailable(cr);
    throw volumeReadUnavailable(project.projectId, error) ?? error;
  }
}

async function openDiff(cv: ConfigVolume, base: string, held: HeldFile[]): Promise<HeldDiff> {
  const before = await mapWithConcurrency(held, HELD_DIFF_CONCURRENCY, (f) => fileAt(cv, f.path, f.base));
  const baseBytes = before.reduce((sum, state) => sum + (state ? state.size : 0), 0);
  const read = baseBytes <= DIFF_BLOB_FETCH_MAX_BYTES;
  const old = read
    ? await mapWithConcurrency(held, HELD_DIFF_CONCURRENCY, (f, i) => (before[i] ? readConfigFileBytes(cv, f.path, { at: f.base }) : Promise.resolve(null)))
    : held.map(() => null);
  const out: HeldDiff = { base_sha: base, head_sha: '', merge_base: base, files: [], files_changed: 0, additions: 0, deletions: 0, patch: '', patch_truncated: !read };
  const deadline = performance.now() + DIFF_LINE_BUDGET_MS;
  let patchBytes = 0;
  for (const [i, file] of held.entries()) {
    const was = before[i]!;
    // A remove of a path the base does not hold changes nothing here (the merge answers it as a conflict).
    if (was === null && file.content === null) continue;
    const oldMode = gitFileMode(was?.mode ?? undefined);
    const newMode = gitFileMode(file.mode ?? was?.mode ?? undefined);
    if (!read) {
      out.files.push({ path: file.path, old_path: null, status: was === null ? 'added' : file.content === null ? 'deleted' : 'modified', additions: 0, deletions: 0 });
      continue;
    }
    const oldBytes = old[i] ?? null;
    if (oldBytes && file.content && oldMode === newMode && Buffer.compare(oldBytes, file.content) === 0) continue;
    const change = fileChangePatch(file.path, was ? oldBytes : null, file.content, {
      oldMode,
      newMode,
      patch: true,
      maxTextBytes: DIFF_TEXT_MAX_BYTES,
      timeoutMs: deadline - performance.now(),
    });
    out.files.push({ path: file.path, old_path: null, status: change.status, additions: change.additions, deletions: change.deletions });
    out.additions += change.additions;
    out.deletions += change.deletions;
    if (out.patch_truncated) continue;
    patchBytes += Buffer.byteLength(change.patch, 'utf8');
    if (patchBytes > HELD_PATCH_MAX_BYTES) {
      out.patch = '';
      out.patch_truncated = true;
    } else {
      out.patch += change.patch;
    }
  }
  out.files_changed = out.files.length;
  return out;
}

/** A merged held change: the version its merge saved, against the version before it, within the caller's scope (`hide`). */
async function versionDiff(cv: ConfigVolume, project: Pick<ProjectRow, 'projectId' | 'manifestPath'>, versionId: string, hide: HeldScope | undefined): Promise<HeldDiff> {
  const parent = await volumeVersionParent(cv, versionId);
  // The live head, as the open diff and the merge read it (`heldChangeHead`).
  const atVersions = hide && (await hide.applies()) ? await hiddenAtVersions(await heldChangeHead(cv), project.projectId, parent ? [versionId, parent] : [versionId], hide) : null;
  const hidden = atVersions === undefined ? everyPathButRootManifest(project.manifestPath ?? null) : atVersions;
  const view = hidden ? { visible: (path: string) => !hidden(path) } : {};
  const detail = await volumeCommitDetail(cv, project.projectId, versionId, view);
  let patch = '';
  let truncated = false;
  try {
    const diff = await volumeCommitDiff(cv, project.projectId, versionId, null, view);
    // Its first line names the version, as git's does the commit.
    patch = diff.patch.slice(diff.patch.indexOf('\n') + 1);
  } catch (error) {
    if (!(error instanceof VolumeDiffTooLargeError)) throw error;
    truncated = true;
  }
  if (Buffer.byteLength(patch, 'utf8') > HELD_PATCH_MAX_BYTES) {
    patch = '';
    truncated = true;
  }
  const files = detail.files;
  return {
    base_sha: parent ?? versionId,
    head_sha: versionId,
    merge_base: parent,
    files,
    files_changed: files.length,
    additions: files.reduce((sum, f) => sum + f.additions, 0),
    deletions: files.reduce((sum, f) => sum + f.deletions, 0),
    patch,
    patch_truncated: truncated,
  };
}

/** The merge preview route's body for a held change. */
export interface HeldMergePreview {
  base_sha: string;
  head_sha: string;
  merge_base: string | null;
  can_fast_forward: boolean;
  can_merge: boolean;
  conflicts: string[];
  is_up_to_date: boolean;
}

/**
 * The merge preview of held request `cr`, read from Postgres only (no volume
 * read): `base_sha` the recorded head, `merge_base` the held base. Open on a
 * workspace served from its volume: `can_merge` true and no conflict named;
 * a file another write moved since the base shows at the merge (409
 * `MERGE_CONFLICT`). Merged or closed: `can_merge` false.
 */
export async function heldMergePreview(project: ProjectRow, cr: ChangeRequestRow): Promise<HeldMergePreview> {
  const record = heldChangeOf(cr);
  const base = record?.base ?? '';
  if (cr.status !== 'open' || !record) {
    return { base_sha: record?.version_id ?? base, head_sha: '', merge_base: base || null, can_fast_forward: false, can_merge: false, conflicts: [], is_up_to_date: cr.status === 'merged' };
  }
  const cv = await servedConfigVolume(project);
  const head = cv?.head ?? base;
  return { base_sha: head, head_sha: '', merge_base: base, can_fast_forward: head === base, can_merge: cv !== null, conflicts: [], is_up_to_date: false };
}
