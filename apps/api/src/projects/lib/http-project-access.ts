/**
 * The project gates as route handlers call them: they read the request's
 * principal (`actorOf`), its agent-session binding and its `account_id`, and
 * hand plain values to the cores in
 * `project-access.ts` and `project-quota.ts`. Re-exported by `./access`.
 */
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { HTTPException } from 'hono/http-exception';
// Straight from the engine + the actor builder, not the barrel: the barrel is
// replaced wholesale by `mock.module` in several route tests, so every name
// imported from it is a name those stubs must also declare.
import { authorize, assertAuthorized } from '../../iam/authorize';
import { actorOf, type Actor } from '../../iam/actor';
import { buildDenialError } from '../../iam/denial-message';
import { MANIFEST_FILENAME } from '@kortix/manifest-schema';
import type { ProjectAccessAction } from '../access';
import type { ConfigStoreProject } from '../config-source';
import { authorizeProjectAccess, loadProjectRow, resolveRequestedProjectAccount } from './project-access';
import { projectCreationDenial } from './project-quota';
import { normalizeString } from './serializers';
import {
  SESSION_REPOSITORY_ACCESS_DENIED_HINT,
  SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE,
  isRepositoryProjectAction,
  sessionWorkspaceAllowsRepositoryAccess,
} from './session-workspace-access';

export async function resolveProjectAccount(c: Context<AppEnv>, body?: Record<string, unknown>) {
  const userId = c.get('userId') as string;
  const requested = normalizeString(
    c.req.query('account_id') ??
    c.req.query('accountId') ??
    body?.account_id ??
    body?.accountId,
  );
  // A workspace-bound key with no account named acts in its own workspace's
  // account (the fence's `reach: 'credential'`), never the person's first one.
  const bound = c.get('tokenProjectId') ? (c.get('accountId') as string | undefined) : undefined;
  // A service account acts in the account its credential belongs to, never another.
  const serviceAccountOf = c.get('authType') === 'service_account' ? (c.get('accountId') ?? '') : null;
  const scope = await resolveRequestedProjectAccount(userId, requested ?? bound ?? null, serviceAccountOf);
  c.set('accountId', scope.accountId);
  return scope;
}

/**
 * Assert a SPECIFIC project capability (a leaf action like project.gitops.push)
 * for the current request. 403s on denial.
 *
 * The acting credential no longer has to be threaded by hand: it is part of the
 * `Actor` that `middleware/auth.ts` built, so the agent-grant fold and the token
 * project-scope check cannot be skipped by forgetting an argument. `userId` is
 * kept in the signature (194 call sites pass it) but is only used to assert that
 * the caller and the request agree.
 */
export async function assertProjectCapability(
  c: Context,
  userId: string,
  accountId: string,
  projectId: string,
  action: string,
  // Optional per-OBJECT narrowing: when supplied, the verdict is additionally
  // intersected with the object grants for this specific agent/skill.
  resource?: { type: 'agent' | 'skill' | 'trigger'; id: string },
  // The config paths the request reads or writes (`project.file.read` only): see {@link ConfigRequestPaths}.
  configPaths?: ConfigRequestPaths,
): Promise<void> {
  if (isRepositoryProjectAction(action)) {
    await assertAgentSessionWorkspaceAllowsRepository(c, accountId, projectId);
  }
  const actor = await actorOf(c, accountId);
  const obj = { type: 'project' as const, id: projectId, ...(resource ? { resource } : {}) };
  if (configPaths && action === 'project.file.read') {
    await configReadVerdict(actor, projectId, configPaths);
    return;
  }
  await assertAuthorized(actor, action, obj);
}

/**
 * The read gate of a config content route (Drive-style Access Plan S4,
 * A2.11): `project.file.read`, or with `path_access` on the caller's level
 * on `request` ({@link ConfigRequestPaths}). An agent session first needs
 * its repository access (403 `session_repository_access_denied`). Answers
 * `fileRead: false` when only the level opened the gate: the route's read
 * scope then filters every path by level (`fileRead` of
 * projects/lib/project-resources.ts `ResourceAccessContext`). Throws the
 * read's 403 otherwise. Flag off: the queries and the answers of
 * `assertProjectCapability` with `project.file.read`.
 */
export async function assertConfigRead(c: Context, accountId: string, projectId: string, request: ConfigRequestPaths): Promise<{ fileRead: boolean }> {
  await assertAgentSessionWorkspaceAllowsRepository(c, accountId, projectId);
  return configReadVerdict(await actorOf(c, accountId), projectId, request);
}

async function configReadVerdict(actor: Actor, projectId: string, request: ConfigRequestPaths): Promise<{ fileRead: boolean }> {
  const action = 'project.file.read';
  // `assertAuthorized`, keeping the verdict's reason: only a role that lacks the read may take the level for it.
  const verdict = await authorize(actor, action, { type: 'project', id: projectId });
  if (verdict.allowed) return { fileRead: true };
  if (verdict.reason === 'project_role_insufficient' && (await configLevelReads(actor, projectId, request))) return { fileRead: false };
  throw buildDenialError(action, verdict.reason);
}

/**
 * The config paths one request reads (the path read, or with `under` the
 * folder it lists) or writes (every path it changes), for the
 * `project.file.read` gate of the config routes (Drive-style Access Plan S4,
 * A2.11). With `path_access` on, the caller's level satisfies the gate for
 * that request (iam/path-access.ts `configLevelReads`): the role rule (read
 * in `/Agents`; `/Skills` and `/Config` read only with `project.file.read`)
 * and the config grants that reach the caller. A person whose role lacks
 * `project.file.read` (the built-in member) reads `/Agents`, and reads and
 * saves where a grant opens the config. The scope and the write path still
 * decide each path after the gate, and a read the level opened filters every
 * path by level (`fileRead: false`). With the flag off (read from `row`, no
 * query), or for a request that names no path, the gate answers as before.
 * Only a person counts: a session never reaches its person's grants, and an
 * agent keeps its own read right. Only where IAM refused for the role
 * (`project_role_insufficient`), and only for a credential with no key scope
 * (a browser login, an unscoped PAT): a workspace key whose scope leaves the
 * read out, or any other refusal, answers as before.
 */
export interface ConfigRequestPaths {
  row: ConfigStoreProject & { metadata: unknown; manifestPath: string | null };
  /** The files read or written; with `under`, the folders listed (`''`: the whole config). */
  paths: readonly string[];
  /**
   * A listing, an archive, a search or the config versions: the level must
   * read some path in each folder of `paths` (`gateReadsUnder`), and the
   * route's read scope filters every path it answers by level.
   */
  under?: boolean;
  /**
   * A read (a file, a listing, an archive, a search, the config versions):
   * whether the config volume head serves it. The level opens a read only
   * there, and a file read only for paths the served config holds
   * (`refusedServedConfigPaths`, the predicate that decides what the volume
   * holds): never a git ref, never an older version, never a file outside
   * the config. The config versions ask only that the volume has a head:
   * their scope then hides, at each version, every path at level none.
   * Absent for a write, which the config store checks itself (check 1 of
   * apply-change.ts).
   */
  readAtHead?: () => Promise<boolean>;
}

/**
 * Whether the level of `actor` reads `request` ({@link ConfigRequestPaths}).
 * Asked only after IAM refused `project.file.read`. False with no query when
 * `path_access` is off or a path is no config path (workspace content,
 * `memory/` and `apps/`, is in `/Project`).
 */
async function configLevelReads(actor: Actor, projectId: string, request: ConfigRequestPaths): Promise<boolean> {
  if (request.paths.length === 0) return false;
  const { resolveFeatureFlag } = await import('../../feature-flags/registry');
  if (!resolveFeatureFlag(request.row.metadata, 'path_access')) return false;
  const [{ isContentPath }, { configRelativePath }, { configLevelReads: levelReads }] = await Promise.all([
    import('../config-source/config-paths'),
    import('../../shared/config-folders'),
    import('../../iam/path-access'),
  ]);
  const named = (path: string) => (request.under && path === '') || configRelativePath(path) !== null;
  if (request.paths.some((path) => !named(path) || isContentPath(path))) return false;
  const root = request.row.manifestPath ?? MANIFEST_FILENAME;
  if (!(await levelReads(actor, projectId, root, { paths: request.paths, ...(request.under ? { under: true } : {}) }))) return false;
  if (!request.readAtHead) return true;
  // A file read: only config paths of the served config. Any read: only at its volume head (no volume head: git serves it).
  if (!request.under) {
    const { refusedServedConfigPaths, servedConfigWriteRule } = await import('./config-volume-head');
    const rule = await servedConfigWriteRule(request.row);
    if (!rule || refusedServedConfigPaths(rule, request.paths).length !== request.paths.length) return false;
  }
  return request.readAtHead();
}

/**
 * Non-throwing sibling of assertProjectCapability: returns WHETHER the leaf is
 * allowed for the current request (threading the acting token so the agent-grant
 * fold fires), instead of 403-ing. For response-level filtering where a coarse
 * gate already passed but individual sections must be hidden per-capability —
 * e.g. GET /detail returns the project shell to any member but omits the file
 * list / a config sub-section the caller can't read, rather than denying the
 * whole bundle (which would lock a plain `member`, who lacks file.read, out of
 * the workspace entirely).
 */
export async function projectCapabilityAllowed(
  c: Context,
  userId: string,
  accountId: string,
  projectId: string,
  action: string,
): Promise<boolean> {
  if (
    isRepositoryProjectAction(action) &&
    !(await agentSessionWorkspaceAllowsRepository(c, accountId, projectId))
  ) {
    return false;
  }
  const verdict = await authorize(await actorOf(c, accountId), action, { type: 'project', id: projectId });
  return verdict.allowed;
}

function agentSessionIdFromRequest(c: Context): string | null {
  if (c.get('authType') !== 'pat') return null;
  const sessionId = c.get('sessionId');
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

export async function agentSessionWorkspaceAllowsRepository(
  c: Context,
  accountId: string,
  projectId: string,
): Promise<boolean> {
  const sessionId = agentSessionIdFromRequest(c);
  if (!sessionId) return true;
  return sessionWorkspaceAllowsRepositoryAccess({ sessionId, accountId, projectId });
}

export const SESSION_REPOSITORY_ACCESS_DENIED = 'session_repository_access_denied';

export async function assertAgentSessionWorkspaceAllowsRepository(
  c: Context,
  accountId: string,
  projectId: string,
): Promise<void> {
  if (await agentSessionWorkspaceAllowsRepository(c, accountId, projectId)) return;
  // Typed: the CLI keys its remedy on the code. The check above already asked
  // the current kortix.yaml again, so `hint` names the grant that is missing.
  const message = SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE;
  throw new HTTPException(403, {
    message,
    res: new Response(
      JSON.stringify({
        error: true,
        message,
        hint: SESSION_REPOSITORY_ACCESS_DENIED_HINT,
        status: 403,
        code: SESSION_REPOSITORY_ACCESS_DENIED,
      }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    ),
  });
}

export async function loadProjectForUser(c: Context<AppEnv>, projectId: string, action: ProjectAccessAction) {
  const userId = c.get('userId') as string;
  const row = await loadProjectRow(projectId);
  if (!row) return null;

  // ONE structured principal for the whole request, built from the credential
  // that authenticated it. Rebuilt here only when the project's account differs
  // from the one auth resolved (the dashboard case).
  const actor = await actorOf(c, row.accountId);
  const access = await authorizeProjectAccess({
    userId,
    projectId,
    row,
    action,
    actor,
    // A service account has NO account_members row: the gate skips the human
    // membership hard-gate for it.
    isServiceAccount: c.get('authType') === 'service_account',
  });
  c.set('accountId', row.accountId);

  return access;
}

// Refuse one more project in the account: 409 `workspace_has_project` when the
// account already holds its one active project (Workspaces 1:1). Returns the
// response to send, or null when the account may create its project
// (`projectCreationDenial`).
export async function enforceProjectQuota(
  c: Context,
  accountId: string,
) {
  const denial = await projectCreationDenial(accountId);
  return denial ? c.json(denial.body, denial.status) : null;
}
