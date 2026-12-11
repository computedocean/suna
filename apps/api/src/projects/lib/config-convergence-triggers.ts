/**
 * Convergence triggers: a turn ended, a base branch moved by an API write, and a
 * push to the base branch through the git proxy. None of them ends or delays a
 * turn.
 *
 * TURN END is the guarantee for a running box (`notifyTurnEnded`): when a turn
 * ends and no queued prompt took its place, `convergeConfigIfBehind` compares
 * the release the box runs with the desired one and converges only on a
 * difference. The next turn runs the converged config. A session whose queue
 * keeps promoting prompts converges when the queue drains, at its next wake or
 * restart, or at the next base move. Until 2026-10-13 the same gate ran before
 * every prompt and the prompt waited for it (median 1.46 s on prod).
 *
 * BASE MOVE and PUSH move every running box onto the new config while nobody
 * is waiting, so most turn ends find the box current.
 *
 * Limits, per API process:
 * - Base move: at most one fan-out per `(project, branch)` per
 *   `BASE_MOVE_WINDOW_MS`. A move inside the window schedules one trailing
 *   fan-out at the window's end, so the last move is never lost. One fan-out
 *   reaches at most `MAX_SESSIONS_PER_BASE_MOVE` sessions, and only running
 *   sessions with an active sandbox on that base ref. Never a stopped session.
 * - All triggered convergences share `MAX_CONCURRENT_TRIGGERED_CONVERGENCES`
 *   slots and a queue of `MAX_QUEUED_TRIGGERED_CONVERGENCES`. A session
 *   already queued or running is not queued twice; a trigger that arrives
 *   while it runs re-runs it once afterwards.
 */

import { projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { convergeSessionConfig, type SessionConfigConvergenceOutcome } from './session-config-convergence';
import { convergeConfigIfBehind, invalidateDesiredRelease } from './turn-start-convergence';
import { invalidateProjectMirror, noteSessionBranchPushed } from '../git/mirror';
import { expireBaseTips } from '../../config-releases/base-tip';
import { schedulePublish } from '../../config-releases/publish';
import { servedConfigVolumeHead } from './config-volume-head';
import { isUuid } from '../../shared/validate';
import { projectsView } from '../../workspaces/rows';
import { errorMessage } from '../../shared/error-message';
import { viewModeOn, viewModePossible } from '../../config-releases/view-mode';

export const BASE_MOVE_WINDOW_MS = 30_000;
export const MAX_SESSIONS_PER_BASE_MOVE = 200;
export const MAX_CONCURRENT_TRIGGERED_CONVERGENCES = 8;
export const MAX_QUEUED_TRIGGERED_CONVERGENCES = 2_000;

export interface ConvergenceTriggerDeps {
  /** One convergence on the trigger schedule. */
  converge: (sessionId: string, context: string) => Promise<SessionConfigConvergenceOutcome>;
  /** Running sessions with an active sandbox whose base ref is `branch`. */
  listRunningSessionsOnBase: (projectId: string, branch: string, limit: number) => Promise<string[]>;
  /** Running sessions with an active sandbox, whatever their base ref. Absent: no fan-out on a new config version. */
  listRunningSessionsOfProject?: (projectId: string, limit: number) => Promise<string[]>;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  now: () => number;
}

export interface ConvergenceTriggers {
  baseMoved(projectId: string, branch: string, context: string): void;
  /**
   * A new config volume version is the project's config: every running
   * session converges, whatever its base ref (they all run the volume head).
   * Same window, cap and queue as `baseMoved`.
   */
  versionSaved(projectId: string, context: string): void;
  /** Tests only: resolves when no convergence is queued or running. */
  settled(): Promise<void>;
}

/** `refs/heads/main` → `main`. */
export function branchName(ref: string): string {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

export function createConvergenceTriggers(deps: ConvergenceTriggerDeps): ConvergenceTriggers {
  const queue: Array<{ sessionId: string; context: string }> = [];
  const queued = new Set<string>();
  const running = new Set<string>();
  const rerun = new Map<string, string>();
  let active = 0;
  let waiters: Array<() => void> = [];

  const notifySettled = () => {
    if (active > 0 || queue.length > 0) return;
    const pending = waiters;
    waiters = [];
    for (const resolve of pending) resolve();
  };

  const pump = () => {
    while (active < MAX_CONCURRENT_TRIGGERED_CONVERGENCES && queue.length > 0) {
      const next = queue.shift()!;
      queued.delete(next.sessionId);
      running.add(next.sessionId);
      active++;
      void deps
        .converge(next.sessionId, next.context)
        .then((outcome) => {
          if (outcome !== 'current') {
            logger.info('[projects] triggered config convergence finished', {
              session_id: next.sessionId,
              context: next.context,
              outcome,
            });
          }
        })
        .catch(() => {})
        .finally(() => {
          active--;
          running.delete(next.sessionId);
          const again = rerun.get(next.sessionId);
          rerun.delete(next.sessionId);
          if (again) enqueue(next.sessionId, again);
          pump();
          notifySettled();
        });
    }
    notifySettled();
  };

  const enqueue = (sessionId: string, context: string) => {
    if (running.has(sessionId)) {
      rerun.set(sessionId, context);
      return;
    }
    if (queued.has(sessionId)) return;
    if (queue.length >= MAX_QUEUED_TRIGGERED_CONVERGENCES) {
      logger.warn('[projects] triggered config convergence queue full; dropped', { session_id: sessionId, context });
      return;
    }
    queued.add(sessionId);
    queue.push({ sessionId, context });
    pump();
  };

  const lastFanOut = new Map<string, number>();
  const trailing = new Map<string, unknown>();
  // A config version fans out to the whole project: its window key names no branch.
  const ALL_BRANCHES = '\0*';
  const fanOut = async (projectId: string, branch: string, context: string) => {
    lastFanOut.set(`${projectId}\0${branch}`, deps.now());
    let sessionIds: string[];
    try {
      sessionIds =
        branch === ALL_BRANCHES
          ? ((await deps.listRunningSessionsOfProject?.(projectId, MAX_SESSIONS_PER_BASE_MOVE)) ?? [])
          : await deps.listRunningSessionsOnBase(projectId, branch, MAX_SESSIONS_PER_BASE_MOVE);
    } catch (error) {
      logger.warn('[projects] base-move fan-out could not list sessions', {
        project_id: projectId,
        branch,
        error: errorMessage(error),
      });
      return;
    }
    for (const sessionId of sessionIds) enqueue(sessionId, context);
  };

  const baseMoved = (projectId: string, ref: string, context: string) => {
    const branch = ref === ALL_BRANCHES ? ALL_BRANCHES : branchName(ref);
    const key = `${projectId}\0${branch}`;
    if (trailing.has(key)) return;
    const last = lastFanOut.get(key);
    const now = deps.now();
    if (last === undefined || now - last >= BASE_MOVE_WINDOW_MS) {
      void fanOut(projectId, branch, context);
      return;
    }
    trailing.set(
      key,
      deps.setTimer(() => {
        trailing.delete(key);
        void fanOut(projectId, branch, context);
      }, last + BASE_MOVE_WINDOW_MS - now),
    );
  };

  return {
    baseMoved,
    versionSaved: (projectId, context) => baseMoved(projectId, ALL_BRANCHES, context),
    settled: () =>
      active === 0 && queue.length === 0 ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve)),
  };
}

export async function listRunningSessionsOnBase(projectId: string, branch: string, limit: number): Promise<string[]> {
  const rows = await db
    .select({ sessionId: projectSessions.sessionId })
    .from(projectSessions)
    .innerJoin(projectsView, eq(projectsView.projectId, projectSessions.projectId))
    .innerJoin(
      sessionSandboxes,
      and(eq(sessionSandboxes.sessionId, projectSessions.sessionId), eq(sessionSandboxes.status, 'active')),
    )
    .where(
      and(
        eq(projectSessions.projectId, projectId),
        eq(projectSessions.status, 'running'),
        or(
          inArray(projectSessions.baseRef, [branch, `refs/heads/${branch}`]),
          and(sql`${projectSessions.baseRef} IS NULL`, eq(projectsView.defaultBranch, branch)),
        ),
      ),
    )
    .limit(limit);
  return [...new Set(rows.map((row) => row.sessionId))];
}

/** Running sessions of the project with an active sandbox, whatever their base ref. */
export async function listRunningSessionsOfProject(projectId: string, limit: number): Promise<string[]> {
  const rows = await db
    .select({ sessionId: projectSessions.sessionId })
    .from(projectSessions)
    .innerJoin(
      sessionSandboxes,
      and(eq(sessionSandboxes.sessionId, projectSessions.sessionId), eq(sessionSandboxes.status, 'active')),
    )
    .where(and(eq(projectSessions.projectId, projectId), eq(projectSessions.status, 'running')))
    .limit(limit);
  return [...new Set(rows.map((row) => row.sessionId))];
}

let triggers: ConvergenceTriggers | null = null;

/** Tests: forget every fan-out window, so the next change of a project fans out at once. */
export function __resetConvergenceTriggersForTests(): void {
  triggers = null;
}

function productionTriggers(): ConvergenceTriggers {
  triggers ??= createConvergenceTriggers({
    converge: (sessionId) => convergeSessionConfig(sessionId, undefined, { schedule: 'trigger', refreshRepo: false }),
    listRunningSessionsOnBase,
    listRunningSessionsOfProject,
    setTimer: (fn, ms) => {
      const handle = setTimeout(fn, ms);
      (handle as { unref?: () => void }).unref?.();
      return handle;
    },
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  });
  return triggers;
}

/**
 * An API write or a proxied push moved `ref` in the project. Sessions whose
 * base ref is that branch converge; every other session is untouched.
 * Never throws, never waits.
 */
/**
 * A turn ended and no queued prompt took its place: converge the box if it is
 * behind. Fire-and-forget; never throws. Called from `promoteAfterTurnEnd`.
 */
export function notifyTurnEnded(sessionId: string): void {
  void convergeConfigIfBehind(sessionId).then((result) => {
    if (result.decision !== 'converged') return;
    logger.info('[projects] turn-end config convergence', {
      session_id: sessionId,
      outcome: result.outcome,
      ms: result.ms,
    });
  });
}

export function notifyBaseBranchMoved(projectId: string, ref: string, context: string): void {
  try {
    // FIRST, and unconditionally: the turn-start gate must not answer a turn
    // from a desired release resolved before this move. The fan-out below is
    // capped and debounced; this is neither, and it is a Map delete.
    invalidateDesiredRelease(projectId);
    // Page views serve the warm mirror (`allowStaleMirrorReads`); a moved base
    // must make the next one fetch. Other api processes drop theirs through the
    // base-move broadcast (`startReplicaServices`).
    invalidateProjectMirror(projectId);
    // The descriptor route shares one upstream check per interval (config-releases/base-tip.ts): the next one asks.
    void expireBaseTips(projectId).catch(() => {});
    // Build the new tip's release now, so the next box finds it ready (config-releases/publish.ts).
    schedulePublish(projectId, branchName(ref));
    productionTriggers().baseMoved(projectId, ref, context);
    // An environment `network` may have changed: running boxes take it now, not at their next turn.
    void import('./session-network-apply')
      .then(({ scheduleProjectNetworkApply }) => scheduleProjectNetworkApply(projectId, branchName(ref), context))
      .catch(() => {});
  } catch {
    // A trigger must never fail the write that moved the branch.
  }
}

/**
 * A new config volume version `versionId` is the project's config (Config
 * Volume Plan P3.6): what `notifyBaseBranchMoved` does for a git push, for a
 * workspace served from its config volume. Nothing calls it in production
 * yet: the config write path (plan task P4.1) calls it after each save.
 *
 * 1. Drops the desired release, here and on every other API process.
 * 2. Publishes the served head under the default branch's
 *    `config_release_heads` row, so the next box boots on it, only while the
 *    workspace is served from its volume: with the flag off a volume release
 *    must not replace the git head row. The publish reads the head itself
 *    (`commit` null), after it takes the time its row is ordered by
 *    (`resolvedAt`): a late call never writes an older version over a newer
 *    one, also across API processes. Not by version id: a restore may point
 *    the head at an older version.
 * 3. Converges every running session of the project (whatever its base ref),
 *    through the shared window, cap and queue. Each box fetches its descriptor
 *    and gets the release of the volume head. A box that cannot converge keeps
 *    the release it runs, also a git release.
 * 4. Re-applies the environment network policies to running boxes.
 *
 * No git call. Never throws, never waits: a failure is a log line.
 */
export function notifyConfigVersionSaved(projectId: string, versionId: string, context: string): void {
  fanOutConfigChange(projectId, context, { publish: 'when-volume', versionId });
}

/**
 * The flag `config_volume` turned on or off for the project (the operator
 * route's toggle effect, `feature-flags/toggle-effects.ts`): the config kind
 * the workspace is served from changed. Without this the default branch's
 * `config_release_heads` row keeps the other kind until the next push or save
 * (up to `REPUBLISH_AFTER_MS`). The steps of {@link notifyConfigVersionSaved},
 * and the publish always runs: it reads the served tip (the volume head, or
 * the git tip again) after it takes its time. The publish rebuilds the git
 * config summary when its tip is a git commit.
 */
export function notifyConfigSourceSwitched(projectId: string, context: string): void {
  fanOutConfigChange(projectId, context, { publish: 'always' });
}

/** What {@link createConfigViewNotifier} reads and starts; the production wiring is {@link notifyConfigViewChanged}. */
export interface ConfigViewNotifierDeps {
  /** Can any workspace of this platform be in view mode (`viewModePossible`, no query)? */
  possible: () => boolean;
  /** The project row's `metadata`, or null when the project does not exist. */
  loadProject: (projectId: string) => Promise<{ metadata: unknown } | null>;
  /** The config volume head that serves the workspace, or null when git serves it (`servedConfigVolumeHead`). */
  servedHead: (project: { projectId: string; metadata: unknown }) => Promise<string | null>;
  /** Drop the desired release here and on every other API process (`invalidateDesiredRelease`). */
  invalidate: (projectId: string) => void;
  /** Converge every running session of the project (`ConvergenceTriggers.versionSaved`). */
  fanOut: (projectId: string, context: string) => void;
  /** PR7d: publish each agent's view head. A no-op until then ({@link scheduleViewHeadPublish}). */
  publishViewHeads: (projectId: string) => void;
}

/**
 * What one notice of a view change did: `view-mode` (the workspace is in view
 * mode: every step ran), `switched` (the `path_access` switch: every step ran,
 * whatever the mode), `not-view-mode` (one read of the project row, nothing
 * else: no grant decides a box's config there), `not-possible` (no workspace
 * of the platform can be in view mode: no read at all).
 */
export type ConfigViewNotice = 'view-mode' | 'switched' | 'not-view-mode' | 'not-possible';

/**
 * Who reads the config changed with no new config version (Drive-style Access
 * Plan A5.2): a config grant to an agent was made, removed or lapsed, a role
 * on an agent's service account changed, or `path_access` was switched. In
 * view mode each session's box holds its agent's view (config-releases/view.ts),
 * so a running box must take the new view now, not at its next turn:
 *
 * 1. drop the desired release here and on every other API process;
 * 2. converge every running session of the project, through the window, cap
 *    and queue of a new config version (`versionSaved`): one fan-out at the
 *    first change, one trailing fan-out per {@link BASE_MOVE_WINDOW_MS}, at
 *    most {@link MAX_SESSIONS_PER_BASE_MOVE} sessions (trap T34: the rest take
 *    it at their 60 s box tick). Each box asks its descriptor, which computes
 *    the session's view of now;
 * 3. PR7d's view heads ({@link scheduleViewHeadPublish}, a no-op today).
 *
 * No view memo is dropped: the API reads a view's facts on every load
 * (config-releases/view.ts `loadConfigView`).
 *
 * Not view mode (`path_access` off, the workspace not seeded, or git serves
 * it): nothing runs after the one read of the project row, so a grant written
 * with the flag off (a seeded workspace keeps its grants in line) moves no box.
 * When no workspace of the platform can be in view mode (`viewModePossible`:
 * `KORTIX_PATH_ACCESS=off`, or no config volume), not even that read.
 * `switched`: the `path_access` switch itself, after its write: every session
 * moves between its view and today's release, so every step runs whatever the
 * mode is now, with no read.
 */
export function createConfigViewNotifier(deps: ConfigViewNotifierDeps) {
  return async (projectId: string, context: string, opts: { switched?: boolean } = {}): Promise<ConfigViewNotice> => {
    if (!opts.switched) {
      if (!deps.possible()) return 'not-possible';
      const project = await deps.loadProject(projectId);
      if (!project || !viewModeOn(project) || !(await deps.servedHead({ projectId, metadata: project.metadata }))) return 'not-view-mode';
    }
    deps.invalidate(projectId);
    deps.fanOut(projectId, context);
    deps.publishViewHeads(projectId);
    return opts.switched ? 'switched' : 'view-mode';
  };
}

/**
 * PR7d (Drive-style Access Plan A5.2 step 4): publish each agent's view head
 * (`kortix.config_view_heads`), so a box boots on its view with no API call.
 * Until PR7d there is no view head: a box in view mode asks the descriptor
 * route, which computes the view of now. PR7d calls `schedulePublish` here.
 */
export function scheduleViewHeadPublish(projectId: string): void {
  void projectId;
}

let viewNotifier: ReturnType<typeof createConfigViewNotifier> | null = null;
/** Tests: what each notice of {@link notifyConfigViewChanged} did. Null in production. */
let viewNoticeRecorder: ((projectId: string, notice: ConfigViewNotice) => void) | null = null;

export function __recordConfigViewNoticesForTests(recorder: ((projectId: string, notice: ConfigViewNotice) => void) | null): void {
  viewNoticeRecorder = recorder;
}

/**
 * The project row as the config triggers read it: its default branch and
 * metadata. One statement, the same for every trigger.
 */
async function projectOfTrigger(projectId: string): Promise<{ defaultBranch: string | null; metadata: unknown } | null> {
  const [project] = await db
    .select({ defaultBranch: projectsView.defaultBranch, metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  return project ?? null;
}

/**
 * {@link createConfigViewNotifier} on the production triggers. Never throws,
 * never waits: a failure is a log line. Call it after the write commits: the
 * fan-out reads the grants (iam/assignments.ts `followAssignment` queues it
 * for the commit).
 */
export function notifyConfigViewChanged(projectId: string, context: string, opts: { switched?: boolean } = {}): void {
  try {
    viewNotifier ??= createConfigViewNotifier({
      possible: () => viewModePossible(),
      loadProject: (id) => projectOfTrigger(id),
      servedHead: (project) => servedConfigVolumeHead(project),
      invalidate: (id) => invalidateDesiredRelease(id),
      fanOut: (id, ctx) => productionTriggers().versionSaved(id, ctx),
      publishViewHeads: (id) => scheduleViewHeadPublish(id),
    });
    void viewNotifier(projectId, context, opts)
      .then((notice) => viewNoticeRecorder?.(projectId, notice))
      .catch((error: unknown) => logger.warn('[projects] config view change trigger failed', { project_id: projectId, context, error: errorMessage(error) }));
  } catch {
    // A trigger must never fail the write that changed who reads the config.
  }
}

/** The steps of {@link notifyConfigVersionSaved} and {@link notifyConfigSourceSwitched}. Never throws, never waits. */
function fanOutConfigChange(projectId: string, context: string, opts: { publish: 'when-volume' | 'always'; versionId?: string }): void {
  try {
    invalidateDesiredRelease(projectId);
    productionTriggers().versionSaved(projectId, context);
    void (async () => {
      const project = await projectOfTrigger(projectId);
      if (!project?.defaultBranch) return;
      const served = await servedConfigVolumeHead({ projectId, metadata: project.metadata });
      if (served || opts.publish === 'always') {
        schedulePublish(projectId, project.defaultBranch);
      }
      const { scheduleProjectNetworkApply } = await import('./session-network-apply');
      scheduleProjectNetworkApply(projectId, project.defaultBranch, context);
    })().catch((error: unknown) =>
      logger.warn('[projects] config change trigger failed', {
        project_id: projectId,
        context,
        ...(opts.versionId ? { version_id: opts.versionId } : {}),
        error: errorMessage(error),
      }),
    );
  } catch {
    // A trigger must never fail the write that changed the config.
  }
}

/** A session branch is named by its session ID. No session uses one as its base. */
const ZERO_OID = /^0+$/;

/**
 * The branches a receive-pack created or moved, minus deletions and session
 * branches. A 2xx from the upstream does not prove it accepted every ref; a
 * convergence against an unchanged base is a no-op.
 */
export function pushedBaseCandidates(updates: ReadonlyArray<{ ref: string; newSha: string }>): string[] {
  const branches = new Set<string>();
  for (const update of updates) {
    if (!update.ref.startsWith('refs/heads/') || ZERO_OID.test(update.newSha)) continue;
    const branch = update.ref.slice('refs/heads/'.length);
    if (!isUuid(branch)) branches.add(branch);
  }
  return [...branches];
}

/** A push through the git proxy succeeded. Never throws, never waits. */
export function notifyPushedRefs(projectId: string, updates: ReadonlyArray<{ ref: string; newSha: string }>): void {
  for (const branch of pushedBaseCandidates(updates)) notifyBaseBranchMoved(projectId, branch, 'git-push');
  // A pushed session branch is not a base move, but a read at that branch must
  // see it now, not after the 60 s mirror interval. The next unforced read
  // fetches; base proofs stand. No broadcast (hot path: every agent push),
  // other replicas use the read fallback.
  if (updates.some((u) => u.ref.startsWith('refs/heads/') && isUuid(u.ref.slice('refs/heads/'.length)))) {
    noteSessionBranchPushed(projectId);
  }
}
