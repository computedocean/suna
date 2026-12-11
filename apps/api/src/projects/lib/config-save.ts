/**
 * The config writers' door to the config volume (Config Volume Plan P4.2).
 *
 * A writer saves to the store it read. A manifest read on a workspace served
 * from its config volume carries the volume version id it was read at
 * (`ParsedManifest.commit`, `vc_…`): that writer saves its change through
 * `applyConfigChange` with that version as `base`. Any other read (git) keeps
 * today's git write, unchanged: no query and no call is added before it.
 *
 * Who writes: a request passes its own writer (`requestConfigWriter` in
 * `middleware/config-writer.ts`); a write with no request (a sync, an install
 * on a flag, an OAuth finish) passes {@link systemConfigWriter}. Both are
 * resolved only when the change goes to the volume, so a git write runs no
 * actor query.
 *
 * The answers map to what each writer answers today (see
 * {@link saveConfigChange}).
 *
 * Who may write, flag on. The volume runs the section checks of
 * `applyConfigChange`; today's direct git writes run none. These writers
 * answer differently with the flag on (to be decided before any production
 * flip):
 * - connector delete and a policy-set rename that rewrite
 *   `agents[].policy_sets`: 403 without `project.agent.write`;
 * - the in-request connector move that rewrites Composio triggers: 403
 *   without `project.trigger.update` (the OAuth finish writes as Kortix);
 * - an agent prompt in a `prompt_file` outside `agents/`: 403 without
 *   `project.file.write`;
 * - the account rename: 403 without `project.settings.write` (the route
 *   checks `account.write` only);
 * - a person's change that adds what looks like a secret: 422
 *   `config_secret_detected` (git saves it; no writer here passes
 *   `allowSecrets`);
 * - a skill removal of more than 500 paths: 400 `config_change_too_large`.
 * The trigger writers (create, update, delete) ask the same
 * `project.trigger.*` actions on both stores. On the volume a trigger prompt
 * that looks like a secret answers the 422 above. A PATCH the route treats as
 * delivery-safe changes only its keys' lines, so the volume asks no source
 * action for it (`project.gitops.read` for `change_request.merged`).
 * The tests: `integration-config-volume-writers-rights.test.ts`, the file
 * editor's secret in `integration-config-volume-writers-direct.test.ts`, and
 * the trigger writers in `integration-config-volume-writers-triggers.test.ts`.
 *
 * A save that may have landed (`CONFIG_SAVE_MAY_HAVE_LANDED`:
 * `config_save_unknown`, `config_head_not_recorded`, …) returns before the
 * writer updates its rows. Those mirrors then stay stale until the next
 * sync reads the volume: `metadata.default_agent`, App rows, the project and
 * account names, connector rows. No job repairs them sooner.
 *
 * Held changes (P4.4, `projects/held-changes.ts`). The change of an agent
 * session (a session principal; My Kortix too, by the rule of the person who
 * starts its session) is held as a change request instead of saved: always
 * when the agent may not automerge (`agentMayAutomerge`), else when check 2,
 * 3, 4 or 5 of `applyConfigChange` refuses it, when a route check the write
 * path does not repeat refused it ({@link heldOnDenial}), or when it joins
 * the open held change of its session (a path that change holds, or a
 * manifest read through it: `ParsedManifest.held`). The answer is
 * {@link ConfigSaveHeld}: status 202, nothing saved. A person and a system
 * write are never held. A writer adds `body` to its own answer; a writer that
 * passes a failure through answers `body` alone, with 202. A change equal to
 * its base holds nothing: it answers `ok`, as its save would.
 * {@link configHoldRule} is the one rule: these writers and the config version
 * routes (`config-versions/service.ts`) both ask it, and both store a held
 * change with {@link storeHeldChange}.
 */
import { CONFIG_CHANGE_MAX_MESSAGE_BYTES, type ConfigChangeFile, type ConfigChangeRefused, type ConfigVersion } from '@kortix/api-contract';
import type { AgentGrant } from '@kortix/db';
import type { ManifestIssue } from '@kortix/manifest-schema';
import { HTTPException } from 'hono/http-exception';
import { DriveStorageError } from '../../drives/volumes';
import { refusalActionOf } from '../../iam/path-access';
import { actorForUser, type Actor } from '../../iam/actor';
import { buildDenialError } from '../../iam/denial-message';
import { accountOwnersByJoinDate } from '../../iam/membership-read';
import { logger } from '../../lib/logger';
import { agentMayAutomerge } from '../change-request-automerge';
import {
  applyConfigChange,
  applyOrHoldConfigChange,
  type ApplyConfigChangeOptions,
  type ConfigChangeHeld,
  type ConfigChangeHoldRule,
  type ConfigChangeOutcome,
} from '../config-source/apply-change';
import type { ConfigStoreProject } from '../config-source/git';
import { actsAsPerson, heldChangeAnswer, heldChangeHolds, holdConfigChange, personSuggests, writerHeldKey, type HeldChangeAnswer } from '../held-changes';
import { VOLUME_VERSION_ID } from '../config-source/types';
import { volumeReadUnavailable } from '../config-source/volume';
import { CONFIG_SAVE_MAY_HAVE_LANDED, ConfigBaseUnsupportedError, ConfigRemovesUnsupportedError } from '../config-volume';
import { ManifestWriteRefusedError } from '../manifest-io';
import { ATTRIBUTION_LIMITS } from '../config-volume/attribution';
import type { HeldRead } from '../trigger-types';
import { boundConfigMessage } from './config-commit-message';
import { triggerSaveCheck } from './config-trigger-check';
import { loadProjectRow } from './project-access';
import { servedConfigVolumeHead } from './config-volume-head';
import type { ProjectRow } from './serializers';

/** Who saves a config change, and what the request says about them. */
export type ConfigWriterContext = { actor: Actor } & (
  | {
      /** Kortix itself writes: the version author is `Kortix`, never the actor's name. */
      system: true;
      authType?: undefined;
      sessionPrincipal?: undefined;
    }
  | {
      system?: false;
      /** `c.get('authType')`. */
      authType: string;
      /** The request acts as a session principal (`isProjectSessionPrincipal`). */
      sessionPrincipal: boolean;
      /** The agent grant the request carries (`getAgentGrant`); null or absent: none. With the actor, decides whether a change is held. */
      agentGrant?: AgentGrant | null;
      /** The Kortix session the request acts for (`callerKortixSessionId`): the one open held change of that session. */
      sessionId?: string | null;
      /** `c.get('onBehalfOfUserId')`: the person an agent session acts for, whom the trigger checks ask. Undefined: read from the credential. */
      onBehalfOfUserId?: string | null;
      /** Whether the request may still answer a hold (`claimRequestAnswer`): asked last, before a hold commits. Absent: always. */
      claimAnswer?: () => boolean;
      /** A route check the write path does not repeat refused this agent ({@link heldOnDenial}): its change is held with this reason. */
      needsPerson?: ConfigChangeRefused | null;
    }
);

/** The writer of a change, resolved only when the change goes to the volume. Null: no writer could be found; the write fails closed. */
export type ConfigWriterRef = () => Promise<ConfigWriterContext | null>;

/** Whether `id` is a config volume version id: the manifest was read from the volume. */
export function isVolumeVersion(id: string | null | undefined): id is string {
  return typeof id === 'string' && VOLUME_VERSION_ID.test(id);
}

/**
 * Kortix itself, for a write with no request (a connector sync, an install
 * on a flag, an OAuth finish). It authorizes as the account's earliest owner,
 * with a verified second factor, so it passes the checks an owner passes and
 * a closing workspace refuses it. The version author is `Kortix`. No owner:
 * null, and the write fails closed.
 */
export function systemConfigWriter(accountId: string): ConfigWriterRef {
  return async () => {
    const [owner] = await accountOwnersByJoinDate([accountId]);
    if (!owner) {
      logger.warn('[config-save] no account owner to save a system config change as; nothing was saved', { accountId });
      return null;
    }
    return { actor: actorForUser(owner.userId, accountId, { mfaAal: 'aal2' }), system: true };
  };
}

/** One change a writer saves on the volume. */
export interface ConfigSaveChange {
  files: ConfigChangeFile[];
  removes: string[];
  /** The volume version the writer read. */
  base: string;
  /** Bounded here to `CONFIG_CHANGE_MAX_MESSAGE_BYTES` and the attribution's 2000 code points, never refused for its size. */
  message: string;
  /** The held copy the change was built on (`ParsedManifest.held`): it joins that held change and replaces those files. */
  heldRead?: HeldRead | null;
}

/** A save that did not land. `conflict`: today's git revision conflict, which a retrying writer reads again on. */
export interface ConfigSaveFailure {
  ok: false;
  held?: false;
  status: 400 | 403 | 409 | 422 | 503;
  error: string;
  /** Absent on a conflict: its answer is today's `{ error }`, unchanged. */
  code?: string;
  conflict: boolean;
  /** The response body: `{ error, code, … }` with the refusal's detail; `{ error }` on a conflict. */
  body: Record<string, unknown>;
}

/**
 * A change held for a person (P4.4): nothing was saved; a person merges
 * change request `changeRequest`. `body` is what a writer adds to its own
 * answer (`held`, `change_request`, `message`), with status 202. `ok` is
 * false so a writer that passes a failure through answers `body` and 202.
 */
export interface ConfigSaveHeld {
  ok: false;
  held: true;
  status: 202;
  code: 'config_change_held';
  /** The one-line message of `body`. */
  error: string;
  conflict: false;
  body: HeldChangeAnswer;
  changeRequest: { crId: string; number: number };
}

export type ConfigSaveResult = { ok: true; held?: false; version: ConfigVersion } | ConfigSaveFailure | ConfigSaveHeld;

/** The text of today's git revision conflict (`GitFileRevisionConflictError`), which the manifest retry recognizes. */
export function revisionConflictMessage(path: string): string {
  return `File "${path}" changed since it was read`;
}

function failure(status: ConfigSaveFailure['status'], code: string, error: string, detail: Record<string, unknown> = {}): ConfigSaveFailure {
  return { ok: false, status, code, error, conflict: false, body: { error, code, ...detail } };
}

const MAY_HAVE_LANDED = new Set<string>(Object.values(CONFIG_SAVE_MAY_HAVE_LANDED));

/** What the hold rule reads of a writer: who it is, and the session it acts for. */
export interface HoldWriter {
  actor: Actor;
  /** Kortix itself writes: never held. */
  system?: boolean;
  /** The request acts as a session principal (`isProjectSessionPrincipal`). */
  sessionPrincipal?: boolean;
  /** The agent grant the request carries (`getAgentGrant`). */
  agentGrant?: AgentGrant | null;
  /** The Kortix session the request acts for (`callerKortixSessionId`): its one open held change. */
  sessionId?: string | null;
  /** Whether the request may still answer a hold (`claimRequestAnswer`). Absent: always. */
  claimAnswer?: () => boolean;
}

/**
 * The one rule (P4.4): whether the change of `writer` is held instead of
 * saved. Never for a system write; for a request that is not a session
 * principal (a person) only with `path_access` on, `when_access_needed`;
 * `when_person_needed` for an agent that may automerge
 * (`agentMayAutomerge`: the flag `change_request_automerge` on, and its grant
 * and role hold `project.config.automerge`; for My Kortix, its grant and the
 * person who starts its session); `always` for any other agent session, My
 * Kortix included. A store that is not a workspace row (a bare git project)
 * is never held. The store decides last: `applyConfigChange` holds only on
 * the config volume.
 *
 * With `path_access` on (Drive-style Access Plan A3.1) the level decides
 * (`decideWrite`, iam/path-access.ts): a person's change is held as their
 * suggestion when their level on a changed path is below what it needs
 * (`when_access_needed`; any other refusal answers as before); an agent
 * session's when the level or any check refuses it (`when_person_needed`:
 * automerge is part of the agent's level, T3).
 */
export async function configHoldRule(writer: HoldWriter, project: ConfigStoreProject): Promise<ConfigChangeHoldRule | undefined> {
  if (writer.system || !('accountId' in project)) return undefined;
  if (!writer.sessionPrincipal) return personSuggests(project) && actsAsPerson(writer.actor) ? 'when_access_needed' : undefined;
  if (personSuggests(project)) return 'when_person_needed';
  return (await agentMayAutomerge(project, { actor: writer.actor, agentGrant: writer.agentGrant ?? null })) ? 'when_person_needed' : 'always';
}

/**
 * The body of a held change a writer passed through as a failure (status
 * 202, {@link ConfigSaveHeld}), or null for a refusal. A route answers it
 * alone, with 202: a held answer carries no `error` or `code`.
 */
export function heldBodyOf(result: { status: number; body?: Record<string, unknown> }): HeldChangeAnswer | null {
  return result.status === 202 && result.body?.held === true ? (result.body as HeldChangeAnswer) : null;
}

/** A writer a route check refused ({@link heldOnDenial}): `routeRefusal` is that check's 403. */
type RefusedConfigWriterRef = ConfigWriterRef & { readonly routeRefusal: HTTPException };

/**
 * The 403 a route check gave `writer` ({@link heldOnDenial}), or null. Read
 * from the reference, without resolving the writer. A write that cannot hold
 * the change throws it: a save to git, a change equal to its base, a mutation
 * that saves nothing. The agent then gets the check's 403, as before P4.4.
 */
export function routeRefusalOf(writer: ConfigWriterRef | undefined): HTTPException | null {
  return (writer as Partial<RefusedConfigWriterRef> | undefined)?.routeRefusal ?? null;
}

/**
 * A route check the write path does not repeat (the trigger source actions,
 * the handler agent, the scope route's `policy_sets`), run for `writerRef`
 * (P4.4). It passes: `writerRef` and the check's answer. It throws a 403, for
 * an agent session (a hold rule) on a workspace served from its config
 * volume: a writer whose change is held for a person with that 403 as the
 * reason (`needs_person`: its code, message and action), as a check the write
 * path repeats holds it; the check's answer is null. A change it cannot hold
 * answers that 403 ({@link routeRefusalOf}). Anyone else (a person, a system
 * write, a workspace served from git) and any other error: thrown.
 */
export async function heldOnDenial<T>(writerRef: ConfigWriterRef, project: ProjectRow, check: () => Promise<T>): Promise<{ writer: ConfigWriterRef; answer: T | null }> {
  try {
    return { writer: writerRef, answer: await check() };
  } catch (err) {
    if (!(err instanceof HTTPException) || err.status !== 403) throw err;
    const writer = await writerRef();
    // A person's hold (`path_access` on) holds only the level's refusals: a route check refuses them as before.
    if (!writer || writer.system || !writer.sessionPrincipal || !(await configHoldRule(writer, project)) || !(await servedConfigVolumeHead(project))) throw err;
    // A clone of `err.res`: `getResponse()` wraps that body stream, and reading it would leave the 403 unsendable.
    const body = ((await err.res?.clone().json().catch(() => null)) ?? {}) as { code?: unknown; action?: unknown };
    const needsPerson: ConfigChangeRefused = {
      status: 'refused',
      http_status: 403,
      code: typeof body.code === 'string' ? body.code : 'forbidden',
      error: err.message,
      ...(typeof body.action === 'string' ? { action: body.action } : {}),
    };
    const refused: RefusedConfigWriterRef = Object.assign(async () => ({ ...writer, needsPerson }), { routeRefusal: err });
    return { writer: refused, answer: null };
  }
}

/**
 * Store `held` as the open held change of the writer's session (or, with
 * `path_access` on, of the person: their suggestion), and answer it (see
 * {@link ConfigSaveHeld}). An agent writer that names no session: 403
 * `config_hold_needs_session`; a held change past its bounds or a busy
 * session: that refusal. Nothing is saved either way.
 */
export async function storeHeldChange(
  writer: HoldWriter,
  project: ConfigStoreProject,
  held: ConfigChangeHeld,
  message: string,
  heldRead: HeldRead | null = null,
): Promise<ConfigSaveHeld | ConfigSaveFailure> {
  if (!('accountId' in project)) throw new Error('A config change was held on a project without a workspace row');
  const pathAccess = personSuggests(project);
  const key = writerHeldKey(writer, pathAccess);
  if (!key) {
    return failure(403, 'config_hold_needs_session', 'This change needs a person to merge it, and this credential names no session to hold it for. Nothing was saved.');
  }
  const claim = writer.system ? undefined : writer.claimAnswer;
  const sessionId = 'session' in key ? key.session : key;
  const stored = await holdConfigChange({ project, sessionId, createdBy: writer.actor.userId, held, message, heldRead, pathAccess, ...(claim ? { claimAnswer: claim } : {}) });
  if (!stored.ok) {
    // The held copy the write read changed since: today's revision conflict, which a retrying writer reads again on.
    if (stored.conflict) return { ok: false, status: 409, error: stored.error, conflict: true, body: { error: stored.error } };
    return failure(stored.status, stored.code, stored.error, stored.detail);
  }
  const changeRequest = { crId: stored.cr.crId, number: stored.cr.number };
  const body = heldChangeAnswer(project.projectId, changeRequest, stored.record);
  logger.info(`[config-save] ${'session' in key ? 'an agent config change' : "a person's config change"} is held for a person`, {
    projectId: project.projectId,
    crId: changeRequest.crId,
    reason: held.needs_person?.code ?? 'automerge',
    updated: stored.updated,
  });
  return { ok: false, held: true, status: 202, code: 'config_change_held', error: body.message, conflict: false, body, changeRequest };
}

/**
 * The hold rule of a write that joins its writer's open held change: a
 * session's is `always` (P4.4); a person's (`when_access_needed`) is
 * `join_when_access_needed`: held whole, and every refusal but the access
 * decision's (a secret, a trigger's agent check) answers as for a write that
 * joins nothing.
 */
export function joiningHold(hold: ConfigChangeHoldRule): ConfigChangeHoldRule {
  return hold === 'when_access_needed' ? 'join_when_access_needed' : 'always';
}

/**
 * Save `change` on the config volume of `project` through `applyConfigChange`,
 * with each answer in the shape the writer answers today:
 * - applied: `ok` with the new version;
 * - `config_conflict`, a git `head_moved`, `config_base_invalid` or
 *   `config_base_unknown` (the head or the flag changed under the request):
 *   today's revision conflict, 409 `{ error: 'File "<path>" changed since it
 *   was read' }`, which a retrying writer reads again on;
 * - a 403 (a permission, `agent_grant_escalation`): thrown as the route's own
 *   permission check throws it (`buildDenialError`);
 * - 422 `MANIFEST_INVALID`: thrown as today's write refusal, 409
 *   `manifest_invalid` with the issues (`ManifestWriteRefusedError`);
 * - any other refusal (`config_secret_detected`, `config_path_invalid`,
 *   `config_change_too_large`, `config_busy`, …): its status, with
 *   `{ error, code, … }`;
 * - a save whose outcome is not known (`CONFIG_SAVE_MAY_HAVE_LANDED`:
 *   `config_save_unknown`, `config_save_queued`, …): its status (503 or 409)
 *   and code, never a conflict, so no writer sends it again;
 * - a storage service without the save contract (it does not echo the base,
 *   or does not count removes): 503 `base_unsupported` or
 *   `removes_unsupported`, nothing saved, as `POST /config/changes` answers;
 * - a volume outage: thrown as `ConfigVolumeUnavailableError` (503
 *   `config_volume_unavailable`);
 * - an agent session's change that waits for a person (see the header):
 *   {@link ConfigSaveHeld}, 202. An agent request that names no session:
 *   403 `config_hold_needs_session`, nothing saved.
 * No writer: 503 `config_writer_missing`, nothing saved.
 */
export async function saveConfigChange(
  writerRef: ConfigWriterRef,
  project: ConfigStoreProject,
  change: ConfigSaveChange,
  conflictPath: string,
): Promise<ConfigSaveResult> {
  const writer = await writerRef();
  if (!writer) return failure(503, 'config_writer_missing', 'No one could be found to save this config change as. Nothing was saved.');
  const conflict = (): ConfigSaveFailure => {
    const error = revisionConflictMessage(conflictPath);
    return { ok: false, status: 409, error, conflict: true, body: { error } };
  };
  // Bound by bytes (the change's limit) and by code points (the version's attribution keeps 2000), so the marker survives both.
  const message = boundConfigMessage(change.message, CONFIG_CHANGE_MAX_MESSAGE_BYTES, ATTRIBUTION_LIMITS.message);
  let outcome: ConfigChangeOutcome | ConfigChangeHeld;
  try {
    // A system write never passes `allowSecrets`; no writer here does.
    const sent = { files: change.files, removes: change.removes, base: change.base, message };
    // Every writer but Kortix itself is asked the agent and pinned-session checks of the triggers its change adds or
    // changes, as the trigger routes ask it. A person's refused save answers 403; an agent's is held for a person,
    // even when it may automerge.
    const check = writer.system
      ? undefined
      : triggerSaveCheck(
          writer.actor,
          { binding: writer.sessionId ?? null, onBehalfOfUserId: writer.onBehalfOfUserId },
          async () => ('accountId' in project ? project : await loadProjectRow(project.projectId)),
          new Set(change.files.map((f) => f.path)),
        );
    const options: ApplyConfigChangeOptions = writer.system ? { system: true } : { authType: writer.authType, sessionPrincipal: writer.sessionPrincipal, check };
    // A person's or a system write saves as before; only an agent session's change has a hold rule.
    const hold = await configHoldRule(writer, project);
    if (!hold) outcome = await applyConfigChange(writer.actor, project, sent, options);
    else {
      // A change built on the session's held copy, or of a path its open held change holds, joins it, even when
      // its agent may save it; a route check that refused the agent (`heldOnDenial`) holds it for a person.
      const paths = [...change.files.map((f) => f.path), ...change.removes];
      const joins = !!change.heldRead || (await heldChangeHolds(project.projectId, writerHeldKey(writer, personSuggests(project)) ?? (writer.system ? null : writer.sessionId), paths));
      const refusedBefore = writer.system ? null : (writer.needsPerson ?? null);
      outcome = await applyOrHoldConfigChange(writer.actor, project, sent, { ...options, hold: joins || refusedBefore ? joiningHold(hold) : hold, ...(joins ? { joinsHeld: true } : {}) });
      if (outcome.status === 'held' && refusedBefore && !outcome.needs_person) outcome = { ...outcome, needs_person: refusedBefore };
      // A change equal to its base holds nothing: the refused check answers, as it did before.
      if (outcome.status === 'applied' && refusedBefore) throw routeRefusalOf(writerRef) ?? buildDenialError(refusalActionOf(refusedBefore.action), refusedBefore.code, refusedBefore.error);
    }
  } catch (err) {
    if (err instanceof DriveStorageError && err.code && MAY_HAVE_LANDED.has(err.code)) {
      logger.warn('[config-save] the outcome of a config save is not known', { projectId: project.projectId, code: err.code, status: err.status });
      return failure(err.status === 409 ? 409 : 503, err.code, 'The config save may have landed. Read the config again before you change it.');
    }
    if (err instanceof ConfigBaseUnsupportedError || err instanceof ConfigRemovesUnsupportedError) return failure(503, err.code, `${err.message}.`);
    throw volumeReadUnavailable(project.projectId, err) ?? err;
  }
  if (outcome.status === 'applied') return { ok: true, version: outcome.version };
  if (outcome.status === 'held') return storeHeldChange(writer, project, outcome, message, change.heldRead ?? null);
  if (outcome.status === 'head_moved') return conflict();
  const { status: _status, http_status: httpStatus, code, error, ...detail } = outcome;
  if (code === 'config_base_invalid' || code === 'config_base_unknown') {
    // The head or the flag changed under the request: the writer reads again. Logged, so a base error that persists
    // (a bug, not a race) is seen, not only read as "kortix.yaml changed" by the caller.
    logger.warn('[config-save] the save base is not a version the store serves; answered as a revision conflict', { projectId: project.projectId, code, base: change.base });
    return conflict();
  }
  if (code === 'config_conflict') return conflict();
  if (httpStatus === 403) throw buildDenialError(refusalActionOf(detail.action), code, error);
  if (code === 'MANIFEST_INVALID') throw new ManifestWriteRefusedError(error, (detail.issues ?? []) as ManifestIssue[]);
  return failure(httpStatus, code, error, detail);
}
