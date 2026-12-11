/**
 * A session's repository access follows its agent's CURRENT grant.
 *
 * `project_sessions.metadata.repository_access` says whether a session may use
 * the repository: the Git proxy, the repository routes (`kortix cr`, files,
 * commits), the full config release and the project image. Session create
 * decides it (`repositoryAccessFor`): the agent's grant must allow
 * `project.gitops.read`, and the person who launched the session must hold
 * `project.file.read`. A service account is governed by its own grant alone.
 *
 * Until 2026-11-30 nothing decided it again. A long-lived session (a pinned
 * trigger session, a session that runs for days) kept the value of its create
 * day: a kortix.yaml merge that granted the agent the repository never reached
 * it, so it could not push its commits or open a change request, and no
 * restart helped. The reverse held too: a revoked grant left the session's
 * box served the full config release until it was replaced.
 *
 * Now the same rule runs again, against the default branch's kortix.yaml of
 * the moment, at these points:
 *
 *   - a repository gate that refuses (`sessionRepositoryAccessNow`): a session
 *     whose stored value is `false` is asked again before the refusal, so a
 *     merged grant works on the session's next push or `kortix cr`;
 *   - the daemon's config-release request (box boot, reload, convergence after
 *     a base move): both directions, so the release it is served matches;
 *   - a new box for an existing session (wake onto a new box, restart onto a
 *     new box): both directions, before the box env and image are chosen.
 *
 * It never widens on doubt: a manifest that cannot be read keeps the stored
 * value, and every repository route and the Git proxy still authorize the
 * session's actor (its owner's role ∩ its agent's grant) on every call.
 *
 * In view mode (`path_access` on, the workspace seeded, its config volume
 * serving it; Drive-style Access Plan A5.1, OQ3 / AD33,
 * `CLONE_NEEDS_WHOLE_CONFIG_READ` in config-releases/view.ts), the session's
 * view must also read the whole config tree and `/Project` (`viewMayClone`):
 * the clone holds every config file and the workspace content, so it would
 * bypass the view. A session with no view (`none`) gets no
 * clone. View mode is decided in full ({@link repositoryAccessDecidedByView}):
 * outside it no query. A view narrows with no manifest change (a grant
 * change), so in view mode a repository gate decides a stored `true` again
 * too: the Git proxy from the project row it reads, a repository route from
 * the project row it reads for a session that holds the marker
 * ({@link REPOSITORY_ACCESS_BY_VIEW}).
 */
import { projectSessions } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { isServiceAccountActive } from '../../repositories/service-accounts';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
import { viewModeOn } from '../../config-releases/view-mode';
// Types only: the agents module loads the manifest stack, and the session
// lifecycle modules that import this one must not pull it in at load time.
import type { LoadedAgents } from '../agents';
import { launcherMayReadRepository } from './launcher-repository-access';
import { loadGitProjectRow } from './project-git-row';
import { repositoryAccessFromSessionMetadata } from './session-sandbox-metadata';

/** `DEFAULT_AGENT_SENTINEL` (projects/agents/grants.ts): a session row with no agent name. */
const DEFAULT_AGENT = 'default';

/** Who launched the session, for the launcher half of the rule. */
export type RepositoryLauncher = { kind: 'service_account' } | { kind: 'person'; userId: string | null };

/**
 * THE rule, at create and at every refresh: the agent's grant allows
 * `project.gitops.read`, and the launcher is a service account or a person who
 * may read the files.
 */
export async function repositoryAccessFor(
  input: {
    agentName: string;
    loadedAgents: LoadedAgents;
    launcher: RepositoryLauncher;
    accountId: string;
    projectId: string;
    /** The project row: its `metadata` decides view mode (OQ3). Absent: the rule as with the flag off. */
    project?: ViewedProject;
  },
  deps: { launcherMayRead: typeof launcherMayReadRepository } = { launcherMayRead: launcherMayReadRepository },
): Promise<boolean> {
  const { agentGrantAllowsRepository } = await import('../agents');
  if (!agentGrantAllowsRepository(input.agentName, input.loadedAgents)) return false;
  if (input.launcher.kind === 'person') {
    if (!input.launcher.userId) return false;
    if (!(await deps.launcherMayRead(input.launcher.userId, input.accountId, input.projectId))) return false;
  }
  return input.project && viewModeOn(input.project) ? viewReadsWholeConfigFor({ ...input, project: input.project }) : true;
}

/**
 * View mode, decided in full: `path_access` on, the workspace seeded, and its
 * config volume serving it (`viewVersion`, config-releases/view.ts). A
 * workspace whose volume no longer serves it keeps today's rule. Off or
 * unseeded: no query.
 */
export async function repositoryAccessDecidedByView(project: ViewedProject): Promise<boolean> {
  if (!viewModeOn(project)) return false;
  // Loaded on use: the config release modules must not load with the session lifecycle modules.
  const view = await import('../../config-releases/view');
  return (await view.viewVersion(project)) !== null;
}

/** The project fields the view reads. */
export interface ViewedProject {
  projectId: string;
  manifestPath?: string | null;
  metadata?: unknown;
}

/**
 * OQ3: does the session's view read the whole config tree and `/Project`
 * (`viewMayClone`)? True when the
 * switch is off or git serves the workspace (the rule as with the flag off).
 * The view is the one the session's release gets (`viewSessionAgent`,
 * `viewVariantFor`): its stored agent's, never the project default's; in a
 * workspace that declares no agents, the launching person's. A session with
 * no view (`none`: bound to `default`, or its agent dropped) reads nothing.
 */
async function viewReadsWholeConfigFor(input: {
  agentName: string;
  loadedAgents: LoadedAgents;
  launcher: RepositoryLauncher;
  project: ViewedProject;
}): Promise<boolean> {
  // Loaded on use: the config release modules must not load with the session lifecycle modules.
  const view = await import('../../config-releases/view');
  if (!view.CLONE_NEEDS_WHOLE_CONFIG_READ || !(await view.viewVersion(input.project))) return true;
  const { rosterFromLoadedAgents, viewSessionAgent, viewVariantFor } = await import('../../config-releases/session-agent');
  const roster = rosterFromLoadedAgents(input.loadedAgents);
  const own = viewVariantFor(viewSessionAgent(input.agentName, roster), roster);
  // My Kortix keeps the view of its agent name (a product decision, F7). `none` loads no view.
  const variant = own === 'mykortix' ? (`view:${input.agentName}` as const) : own;
  const owner = input.launcher.kind === 'person' ? input.launcher.userId : null;
  const loaded = await view.loadConfigView(input.project, variant, owner);
  return !!loaded && view.viewMayClone(loaded, input.project.manifestPath ?? 'kortix.yaml');
}

export interface SessionRepositoryAccessRow {
  sessionId: string;
  projectId: string;
  accountId: string;
  agentName: string | null;
  createdBy: string | null;
  metadata: unknown;
}

export interface RefreshRepositoryAccessDeps {
  /** The agents, and the project row they were read for (`project`: its `metadata` decides view mode, OQ3). */
  loadAgents: (projectId: string) => Promise<(LoadedAgents & { project?: ViewedProject }) | null>;
  /** The project row, for a repository route's gate on a session that holds the view-mode marker. Default: one row read. */
  loadProject?: (projectId: string) => Promise<ViewedProject | null>;
  isServiceAccount: (accountId: string, userId: string) => Promise<boolean>;
  launcherMayRead: typeof launcherMayReadRepository;
  /**
   * Store the decided value; `projectId` is the session's project. `byView`:
   * set ({@link REPOSITORY_ACCESS_BY_VIEW}) or clear the view-mode marker;
   * absent, leave it.
   */
  persist: (sessionId: string, access: boolean, projectId: string, byView?: boolean) => Promise<void>;
}

/**
 * The agents of the project's current manifest. `maxListPages` (a request's
 * gate): a compile of a config volume head that has no stored compile lists
 * each folder in at most that many pages, and past them the read fails, so
 * the stored value stands.
 */
async function loadAgentsForProject(projectId: string, maxListPages?: number): Promise<(LoadedAgents & { project: ViewedProject }) | null> {
  const project = await loadGitProjectRow(projectId);
  if (!project?.defaultBranch) return null;
  const { loadProjectAgents } = await import('../agents');
  // The read session create makes: the default branch, no `ls-remote` when the
  // tip was proven inside the refresh interval, and a read error rethrown.
  const loaded = await loadProjectAgents(
    {
      projectId,
      repoUrl: project.repoUrl ?? '',
      defaultBranch: project.defaultBranch,
      manifestPath: project.manifestPath ?? 'kortix.yaml',
      gitAuthToken: null,
      metadata: project.metadata,
    },
    { forceRefresh: 'tip-proof', rethrowReadErrors: true, ...(maxListPages !== undefined ? { maxListPages } : {}) },
  );
  // A copy: the loaded agents may be a shared memo entry.
  return { ...loaded, project: { projectId, manifestPath: project.manifestPath, metadata: project.metadata } };
}

/** The gate's read: the head compile a request may start is bounded as every compile on a request path (`CONFIG_LIST_MAX_PAGES` pages a listing, `CONFIG_COMPILE_MAX_LIST_PAGES` in all, `CONFIG_COMPILE_MAX_READ_BYTES` of files). */
async function loadAgentsAtGate(projectId: string): Promise<LoadedAgents | null> {
  const { CONFIG_LIST_MAX_PAGES } = await import('../config-volume');
  return loadAgentsForProject(projectId, CONFIG_LIST_MAX_PAGES);
}

/**
 * The session metadata key that marks repository access decided in view
 * mode: a repository route's gate, which reads no project row, decides a
 * stored `true` again only for a session that holds it. Session create sets
 * it in view mode, and every refresh sets or clears it with the decision.
 */
export const REPOSITORY_ACCESS_BY_VIEW = 'repository_access_view';

function decidedByView(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>)[REPOSITORY_ACCESS_BY_VIEW] === true;
}

async function loadViewedProject(projectId: string): Promise<ViewedProject | null> {
  const project = await loadGitProjectRow(projectId);
  return project ? { projectId, manifestPath: project.manifestPath, metadata: project.metadata } : null;
}

/** One statement: a concurrent metadata write keeps every other key. */
async function persistRepositoryAccess(sessionId: string, access: boolean, projectId: string, byView?: boolean): Promise<void> {
  const patch = { repository_access: access, workspace_mode: access ? 'branch' : 'runtime', ...(byView === undefined ? {} : { [REPOSITORY_ACCESS_BY_VIEW]: byView }) };
  await db
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` })
    .where(eq(projectSessions.sessionId, sessionId));
  followRepositoryAccessLater(sessionId, projectId);
}

// replica-local: the mount follows this process started; tests await them (repositoryAccessFollowsSettled).
const following = new Set<Promise<void>>();

/**
 * The project folder mount follows repository access (drives/project-folder.ts),
 * after the answer: the caller never waits for a box. Loaded here: the drive
 * service must not load with the session lifecycle modules.
 */
function followRepositoryAccessLater(sessionId: string, projectId: string): void {
  const follow = import('../../drives/service')
    .then(({ followRepositoryAccess }) => followRepositoryAccess(sessionId, projectId))
    .catch((error: unknown) => {
      logger.warn('[session-repository-access] the project folder mount did not follow the change; the session\'s next mount pass brings it in line', {
        session_id: sessionId,
        error: errorMessage(error),
      });
    })
    .finally(() => following.delete(follow));
  following.add(follow);
}

/** Resolves when every project folder follow this process started has finished. */
export async function repositoryAccessFollowsSettled(): Promise<void> {
  await Promise.all([...following]);
}

const defaultDeps: RefreshRepositoryAccessDeps = {
  loadAgents: loadAgentsForProject,
  isServiceAccount: isServiceAccountActive,
  launcherMayRead: launcherMayReadRepository,
  persist: persistRepositoryAccess,
};

/** {@link defaultDeps} for a request's gate ({@link sessionRepositoryAccessNow}): its head read is bounded by pages ({@link loadAgentsAtGate}). */
const gateDeps: RefreshRepositoryAccessDeps = { ...defaultDeps, loadAgents: loadAgentsAtGate };

/**
 * Decide the session's repository access from the current kortix.yaml and
 * store it when it changed. Returns the value the caller must use now.
 *
 * `only: 'grant'` asks only to turn access on (a refusing gate); a stored
 * `true` is then returned as is, but in view mode: a view narrows with no
 * manifest change, so the gate decides a stored `true` again (OQ3). View
 * mode is decided in full ({@link repositoryAccessDecidedByView}) on
 * `project`, the project row the gate read (the Git proxy); a repository
 * route reads the row only for a session that holds the marker
 * ({@link REPOSITORY_ACCESS_BY_VIEW}). Outside view mode (the flag off, the
 * workspace unseeded, its volume no longer serving) a stored `true` stands,
 * marker or not. The view's facts are read on every decision
 * (config-releases/view.ts `loadConfigView`).
 *
 * A failed read decides nothing: the stored value stands. In view mode a
 * gate (`only: 'grant'`) fails closed instead: it answers `false` for this
 * request and stores nothing, so the next good read restores access. A clone
 * on a read that failed could bypass the view (OQ3).
 */
export async function refreshSessionRepositoryAccess(
  session: SessionRepositoryAccessRow,
  opts: { only?: 'grant'; project?: ViewedProject } = {},
  deps: RefreshRepositoryAccessDeps = defaultDeps,
): Promise<boolean> {
  const stored = repositoryAccessFromSessionMetadata(session.metadata);
  const storedByView = decidedByView(session.metadata);
  let viewed = false;
  if (stored && opts.only === 'grant') {
    try {
      const project = opts.project ?? (storedByView ? await (deps.loadProject ?? loadViewedProject)(session.projectId) : null);
      viewed = !!project && (await repositoryAccessDecidedByView(project));
    } catch (error) {
      // Reached only in view mode (its flags, or the session's marker): fail closed for this request, store nothing.
      logger.warn('[session-repository-access] could not tell view mode; this request is refused, the stored value stays', {
        session_id: session.sessionId,
        project_id: session.projectId,
        error: errorMessage(error),
      });
      return false;
    }
    if (!viewed) return true;
  }
  let byView = storedByView;
  let decided: boolean;
  try {
    const loadedAgents = await deps.loadAgents(session.projectId);
    // No default branch: no kortix.yaml to decide from. Keep what create decided.
    if (!loadedAgents) return stored;
    byView = !!loadedAgents.project && (await repositoryAccessDecidedByView(loadedAgents.project));
    // Trigger runs are re-owned to the agent's service account
    // (trigger-session-access.ts); that account is governed by its grant.
    const launcher: RepositoryLauncher =
      session.createdBy && (await deps.isServiceAccount(session.accountId, session.createdBy))
        ? { kind: 'service_account' }
        : { kind: 'person', userId: session.createdBy };
    decided = await repositoryAccessFor(
      {
        agentName: session.agentName ?? DEFAULT_AGENT,
        loadedAgents,
        launcher,
        accountId: session.accountId,
        projectId: session.projectId,
        ...(loadedAgents.project ? { project: loadedAgents.project } : {}),
      },
      { launcherMayRead: deps.launcherMayRead },
    );
  } catch (error) {
    // Never decide on a failed read: nothing is stored.
    if (opts.only === 'grant' && (viewed || byView)) {
      logger.warn('[session-repository-access] could not decide repository access in view mode; this request is refused, the stored value stays', {
        session_id: session.sessionId,
        project_id: session.projectId,
        error: errorMessage(error),
      });
      return false;
    }
    logger.warn('[session-repository-access] could not decide repository access; the stored value stands', {
      session_id: session.sessionId,
      project_id: session.projectId,
      error: errorMessage(error),
    });
    return stored;
  }
  if (decided === stored && byView === storedByView) return stored;
  // The marker moves only when view mode did: outside it, the statement of today.
  await deps.persist(session.sessionId, decided, session.projectId, byView === storedByView ? undefined : byView);
  if (decided !== stored) {
    logger.info('[session-repository-access] repository access follows the current agent grant', {
      session_id: session.sessionId,
      project_id: session.projectId,
      agent: session.agentName,
      from: stored,
      to: decided,
    });
  }
  return decided;
}

/**
 * May this session use the repository right now? The stored value, and for a
 * stored `false` the rule asked again: a grant merged since the session started
 * takes effect at the gate that would otherwise refuse. The gate runs on a
 * request: when the config volume head has no stored compile, its compile
 * lists each folder in at most `CONFIG_LIST_MAX_PAGES` pages, all its folders
 * in at most `CONFIG_COMPILE_MAX_LIST_PAGES`, and reads at most
 * `CONFIG_COMPILE_MAX_READ_BYTES` of files; past one of them the stored value
 * stands until a full compile of the head is stored (a session start, the
 * publish after a save).
 */
export async function sessionRepositoryAccessNow(
  input: { sessionId: string; accountId: string; projectId: string },
  deps?: RefreshRepositoryAccessDeps,
): Promise<boolean> {
  const [session] = await db
    .select({
      agentName: projectSessions.agentName,
      createdBy: projectSessions.createdBy,
      metadata: projectSessions.metadata,
    })
    .from(projectSessions)
    .where(
      and(
        eq(projectSessions.sessionId, input.sessionId),
        eq(projectSessions.accountId, input.accountId),
        eq(projectSessions.projectId, input.projectId),
      ),
    )
    .limit(1);
  if (!session) return false;
  return refreshSessionRepositoryAccess({ ...input, ...session }, { only: 'grant' }, deps ?? gateDeps);
}
