/**
 * The world of the view revocation suites (Drive-style Access Plan A5.2,
 * PR7c): a seeded workspace in view mode on the real routes
 * (`pathAccessSeedWorld`), running sessions on active boxes, the descriptor
 * as a daemon asks it, and spies on what a view notice starts: the desired
 * release drop, each session's convergence, and the box replacement timer.
 *
 * Call {@link useConfigViewWorld} once at the top of a suite: it registers
 * the hooks. Every id, name and file is synthetic.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn } from 'bun:test';
import { eq } from 'drizzle-orm';
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { db } from '../../shared/db';
import { ensureProjectDrive } from '../../drives/service';
import { toggleEffectsSettled } from '../../feature-flags/toggle-effects';
import * as triggers from '../../projects/lib/config-convergence-triggers';
import * as turnStart from '../../projects/lib/turn-start-convergence';
import * as convergence from '../../projects/lib/session-config-convergence';
import * as purge from '../../projects/lib/view-purge-restart';
import * as archiveStore from '../../config-releases/store';
import { MemoryConfigArchiveStore } from '../../config-releases/__tests__/fakes';
import { call, type Workspace } from './config-volume-write-refusal';
import { LISTS, pathAccessSeedWorld } from './path-access-seed-world';

/** What a kortixd with PR7b declares: it cuts the releases kept on its disk to the descriptor's view. */
export const NEW_DAEMON = ['agent-config.env-gz.v1', 'config.view.v1'];
/** A kortixd before PR7b: it keeps every release it ran (T31). */
export const OLD_DAEMON = ['agent-config.env-gz.v1'];
/** The one skill of the world's config. */
export const SKILL_FILE = 'skills/triage/SKILL.md';

/** What a test reads back: the notices, and the spies, fresh for each test. */
export interface ViewSpies {
  notices: Array<{ projectId: string; notice: string }>;
  scheduled: string[];
  invalidate: ReturnType<typeof spyOn>;
  converge: ReturnType<typeof spyOn>;
}

export function useConfigViewWorld(prefix: string, suite: string) {
  // The release archives go to memory: the real store resolves to AWS.
  const routeStore = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
  const world = pathAccessSeedWorld(prefix);
  beforeAll(() => world.setup(suite));
  afterAll(async () => {
    await world.teardown();
    routeStore.mockRestore();
  });

  const s = {} as ViewSpies;
  beforeEach(() => {
    s.notices = [];
    s.scheduled = [];
    triggers.__recordConfigViewNoticesForTests((projectId, notice) => s.notices.push({ projectId, notice }));
    s.invalidate = spyOn(turnStart, 'invalidateDesiredRelease');
    s.converge = spyOn(convergence, 'convergeSessionConfig').mockImplementation(async () => 'current');
    purge.__setViewPurgeReplacementSchedulerForTests((sandboxId) => s.scheduled.push(sandboxId));
  });
  afterEach(async () => {
    // A notice queued by the test's last write lands here, not in the next test.
    await quiet();
    triggers.__recordConfigViewNoticesForTests(null);
    s.invalidate.mockRestore();
    s.converge.mockRestore();
    purge.__setViewPurgeReplacementSchedulerForTests(null);
  });

  /** Wait for `check`, on the real event loop (the notice runs after the commit, on the next tick). */
  async function until(label: string, check: () => boolean): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for: ${label}`);
  }

  /** A few ticks with nothing pending: long enough for a notice and its fan-out to run. */
  async function quiet(): Promise<void> {
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  }

  /** A running session of `agent` on an active box, and its sandbox bearer. */
  async function running(w: Workspace, agent: string) {
    const session = await world.fx.agentSession(w, w.owner, LISTS[agent] ?? [], agent);
    await db.update(projectSessions).set({ status: 'running' }).where(eq(projectSessions.sessionId, session.sessionId));
    return session;
  }

  /** The session's descriptor, as its daemon asks it with `capabilities`. */
  async function descriptorOf(w: Workspace, session: { sessionId: string; bearer: Workspace }, capabilities: string[]) {
    const r = await call(session.bearer, 'POST', `/v1/projects/${w.projectId}/sessions/${session.sessionId}/config-release`, {
      accept: ['config-release-v3'],
      capabilities,
    });
    expect(r.status).toBe(200);
    const body = r.body as { release_id: string | null; files: Array<[string, string, string]> | null; view?: { key: string } };
    return { releaseId: body.release_id, paths: (body.files ?? []).map(([path]) => path), view: body.view, hasView: 'view' in body };
  }

  /** The config grant of `agent` on `path`, as the access listing shows it to the owner. */
  async function agentGrantId(w: Workspace, path: string, agent: string): Promise<string> {
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const r = await call(w, 'GET', `/v1/drives/${drive.driveId}/access?path=${encodeURIComponent(path)}`);
    const grants = (r.body as { grants: Array<{ grantId: string; path: string; label: string }> }).grants;
    return grants.find((g) => g.path === path && g.label === agent)!.grantId;
  }

  /** `DELETE /v1/drives/:id/access/:grantId` as the owner: the status. */
  async function unshare(w: Workspace, grantId: string): Promise<number> {
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    return (await call(w, 'DELETE', `/v1/drives/${drive.driveId}/access/${grantId}`)).status;
  }

  /** The sandbox row's metadata. */
  async function boxMetadata(sandboxId: string): Promise<Record<string, unknown>> {
    const [row] = await db.select({ metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sandboxId));
    return (row?.metadata ?? {}) as Record<string, unknown>;
  }

  /** A seeded workspace in view mode; its switch's own notice and fan-out are done, and its fan-out window forgotten. */
  async function viewMode(): Promise<Workspace> {
    const w = await world.workspaceAt('seeded');
    await toggleEffectsSettled();
    await quiet();
    triggers.__resetConvergenceTriggersForTests();
    s.notices = [];
    s.invalidate.mockClear();
    s.converge.mockClear();
    return w;
  }

  const convergedSessions = () => s.converge.mock.calls.map((args: unknown[]) => args[0] as string).sort();

  return { world, s, until, quiet, running, descriptorOf, agentGrantId, unshare, boxMetadata, viewMode, convergedSessions };
}
