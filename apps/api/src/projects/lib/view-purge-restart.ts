/**
 * Trap T31 (Drive-style Access Plan A5.2): a daemon that predates PR7b does
 * not declare `config.view.v1` in its descriptor request. It drops the
 * descriptor's `view`, applies the narrower release at idle, and keeps every
 * release it ran on its disk (`/opt/kortix/config/<id>/`): a file the
 * session's view no longer shows stays readable there. Such a box is replaced
 * by a new one at its next idle; a new box holds only the view it boots on.
 *
 * The descriptor route (config-releases/routes.ts, `viewForDaemon` in
 * desired.ts) asks {@link oldDaemonViewDecision} on each view-mode request
 * from such a daemon, with what the box's sandbox row records:
 * - `current`: the box was given this view before, and nothing is queued;
 * - `stamp`: the box's first view, and the box was created after the
 *   workspace was seeded: it holds only views. Record the key;
 * - `restart`: the box was given another view, or it was created before the
 *   seed (it holds releases of the whole tree), or a restart is queued. The
 *   first time: the log line `view purge unsupported` and the queue mark.
 *
 * Then {@link replaceBoxForViewPurge}, scheduled after the response, replaces
 * the box when no turn holds it: the box asks its descriptor only while idle
 * (its 60 s tick, a convergence), so each later request tries again. The
 * replacement is the one a box that failed admission gets
 * (session-open-provision.ts `replaceRefusedRuntimeOnOpen`): the box is
 * retired, a fresh one is allocated on the same session, and the shared
 * replacement budget bounds it.
 *
 * Known gap: the seed marker keeps the FIRST seed's time. A box created while
 * `path_access` was off between two seeds is taken for one created in view
 * mode. Its daemon updates itself at its next idle (~5 min), and a daemon
 * with `config.view.v1` cuts every release not stamped with the view.
 */
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { errorMessage } from '../../shared/error-message';
import { mergeMetadata } from '../reaping/sandbox-state-sync';
import { sessionHoldsTurnAuthority } from '../session-lifecycle/inbox-admission';
import type { ProjectRow } from './serializers';

/** The reason of the replacement, in the replacement budget and its log. */
export const VIEW_PURGE_UNSUPPORTED_REASON = 'view_purge_unsupported';
/** Sandbox metadata: the view key this box was last given (a daemon without the capability only). */
export const SERVED_VIEW_KEY = 'configViewKey';
/** Sandbox metadata: when this box's replacement was queued. */
export const VIEW_RESTART_QUEUED_AT = 'configViewRestartQueuedAt';
/** The first replacement try waits this long after the descriptor answer: the box finishes applying it. */
export const VIEW_RESTART_DELAY_MS = 10_000;

export type OldDaemonViewDecision = 'current' | 'stamp' | 'restart';

/** What to do for one view-mode descriptor request from a daemon without `config.view.v1`. Pure. */
export function oldDaemonViewDecision(input: {
  /** The key the box was last given ({@link SERVED_VIEW_KEY}), or null. */
  served: string | null;
  /** The key of the view this request gets. */
  key: string;
  /** A replacement is queued ({@link VIEW_RESTART_QUEUED_AT}). */
  queued: boolean;
  /** The sandbox row's `created_at`. */
  boxCreatedAt: Date;
  /** The workspace's seed time (`path_access_seed.at`). */
  seededAt: Date;
}): OldDaemonViewDecision {
  if (input.queued) return 'restart';
  if (input.served === input.key) return 'current';
  if (input.served === null && input.boxCreatedAt.getTime() >= input.seededAt.getTime()) return 'stamp';
  return 'restart';
}

/**
 * Record one view-mode descriptor answer to a daemon without
 * `config.view.v1` on its sandbox row, and queue its replacement when it
 * holds files of another view ({@link oldDaemonViewDecision}). One read of
 * the row, and one write for `stamp` or a new `restart`. True when a
 * replacement is queued: the caller schedules {@link replaceBoxForViewPurge}.
 */
export async function noteOldDaemonView(input: { sandboxId: string; sessionId: string; projectId: string; key: string; seededAt: Date }): Promise<boolean> {
  const [row] = await db
    .select({ metadata: sessionSandboxes.metadata, createdAt: sessionSandboxes.createdAt })
    .from(sessionSandboxes)
    .where(eq(sessionSandboxes.sandboxId, input.sandboxId))
    .limit(1);
  if (!row) return false;
  const metadata = (row.metadata as Record<string, unknown> | null) ?? {};
  const served = typeof metadata[SERVED_VIEW_KEY] === 'string' ? (metadata[SERVED_VIEW_KEY] as string) : null;
  const queued = typeof metadata[VIEW_RESTART_QUEUED_AT] === 'string';
  const decision = oldDaemonViewDecision({ served, key: input.key, queued, boxCreatedAt: row.createdAt, seededAt: input.seededAt });
  if (decision === 'current') return false;
  if (decision === 'stamp') {
    await db.update(sessionSandboxes).set({ metadata: mergeMetadata({ [SERVED_VIEW_KEY]: input.key }) }).where(eq(sessionSandboxes.sandboxId, input.sandboxId));
    return false;
  }
  if (!queued) {
    logger.warn('[config-views] view purge unsupported', {
      session_id: input.sessionId,
      project_id: input.projectId,
      sandbox_id: input.sandboxId,
      had_view: served !== null,
    });
    await db
      .update(sessionSandboxes)
      .set({ metadata: mergeMetadata({ [SERVED_VIEW_KEY]: input.key, [VIEW_RESTART_QUEUED_AT]: new Date().toISOString() }) })
      .where(eq(sessionSandboxes.sandboxId, input.sandboxId));
  }
  return true;
}

export type ViewPurgeReplacement = 'replaced' | 'not-queued' | 'busy' | 'gone' | 'not-replaced';

export interface ViewPurgeReplaceDeps {
  /** The replacement of a box that failed admission (session-open-provision.ts `replaceRefusedRuntimeOnOpen`): its `stage`. */
  replace: (input: {
    project: ProjectRow;
    session: typeof projectSessions.$inferSelect;
    box: typeof sessionSandboxes.$inferSelect;
    userId: string;
  }) => Promise<string>;
}

const defaultReplaceDeps: ViewPurgeReplaceDeps = {
  replace: async ({ project, session, box, userId }) => {
    // Loaded on use: the session-open graph is large and imports this directory.
    const { replaceRefusedRuntimeOnOpen } = await import('../session-open/session-open-provision');
    const result = await replaceRefusedRuntimeOnOpen(
      { row: project, userId },
      { row: { sandboxProvider: session.sandboxProvider, baseRef: session.baseRef, agentName: session.agentName, metadata: session.metadata as Record<string, unknown> | null } },
      session.projectId,
      session.sessionId,
      box,
      VIEW_PURGE_UNSUPPORTED_REASON,
    );
    return result.stage;
  },
};

/**
 * Replace the box `sandboxId` when its replacement is queued
 * ({@link noteOldDaemonView}) and no turn holds it. `busy`: a turn holds it;
 * the box's next idle descriptor request queues another try. `gone`: the box
 * is no longer active, or its session has no person to open it for. Never
 * throws.
 */
export async function replaceBoxForViewPurge(sandboxId: string, deps: ViewPurgeReplaceDeps = defaultReplaceDeps): Promise<ViewPurgeReplacement> {
  try {
    const [box] = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sandboxId)).limit(1);
    if (!box || box.status !== 'active' || !box.sessionId) return 'gone';
    const metadata = (box.metadata as Record<string, unknown> | null) ?? {};
    if (typeof metadata[VIEW_RESTART_QUEUED_AT] !== 'string') return 'not-queued';
    if (sessionHoldsTurnAuthority({ status: box.status, metadata })) return 'busy';
    const [session] = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, box.sessionId)).limit(1);
    const { loadProjectRow } = await import('./project-access');
    const project = session ? await loadProjectRow(session.projectId) : null;
    if (!session || !project || !session.createdBy) return 'gone';
    const stage = await deps.replace({ project, session, box, userId: session.createdBy });
    const outcome: ViewPurgeReplacement = stage === 'provisioning' ? 'replaced' : 'not-replaced';
    logger.info('[config-views] box replaced: its daemon keeps files of another view', { session_id: box.sessionId, sandbox_id: sandboxId, outcome, stage });
    return outcome;
  } catch (error) {
    logger.warn('[config-views] the replacement of a box that keeps files of another view failed', { sandbox_id: sandboxId, error: errorMessage(error) });
    return 'not-replaced';
  }
}

/** The timer that runs {@link replaceBoxForViewPurge} after the answer; tests replace it. */
const onTimer = (sandboxId: string): void => {
  const handle = setTimeout(() => void replaceBoxForViewPurge(sandboxId), VIEW_RESTART_DELAY_MS);
  (handle as { unref?: () => void }).unref?.();
};
let scheduleReplacement = onTimer;

/** Run {@link replaceBoxForViewPurge} for the box `sandboxId` after {@link VIEW_RESTART_DELAY_MS}. Never throws. */
export function scheduleViewPurgeReplacement(sandboxId: string): void {
  scheduleReplacement(sandboxId);
}

export function __setViewPurgeReplacementSchedulerForTests(schedule: ((sandboxId: string) => void) | null): void {
  scheduleReplacement = schedule ?? onTimer;
}
