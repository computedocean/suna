/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * what else sends a view notice in a workspace in view mode (Drive-style
 * Access Plan A5.2, PR7c), and when a notice moves nothing.
 *
 * - A role bound to an agent's service account, and its revoke: one notice
 *   per write, each a fan-out to the running sessions (T26).
 * - A save that adds an agent writes its grants before the notice of the new
 *   version (T36), and the grants send one view notice for the commit.
 * - The `path_access` switch turned off in a seeded workspace fans out once
 *   (`switched`); a later grant moves no box.
 * - `KORTIX_PATH_ACCESS=off` on the platform: the notice reads nothing.
 *
 * The fan-out's own convergence (`convergeSessionConfig`) is spied: this
 * suite has no box. Every id, name and file is synthetic.
 */
import { describe, expect, spyOn, test } from 'bun:test';

const { useConfigViewWorld, NEW_DAEMON } = await import('./helpers/config-view-world');
const { config } = await import('../config');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const iam = await import('../iam/assignments');
const pathAccess = await import('../iam/path-access');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const triggers = await import('../projects/lib/config-convergence-triggers');

const { world, s, until, quiet, running, descriptorOf, viewMode, convergedSessions } = useConfigViewWorld(
  'kortix-view-notice-',
  'integration-config-view-notice',
);
const { operatorPut, send } = world;

describe('a role bound to an agent moves its view (T26)', () => {
  test("a role bound to an agent's service account and revoked: one notice per write, each a fan-out", async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
    const bound = await iam.assignRole(iam.SYSTEM_ACTOR, w.accountId, {
      principal: { type: 'service_account', id: serviceAccountId },
      roleKey: 'member',
      scope: { type: 'project', id: w.projectId },
    });
    await until('the role write converged the drafter session', () => s.converge.mock.calls.length >= 1);
    triggers.__resetConvergenceTriggersForTests();
    await iam.revokeAssignment(iam.SYSTEM_ACTOR, w.accountId, bound.assignmentId, { skipWriterAuthz: true });
    await until('the revoke converged the drafter session', () => s.converge.mock.calls.length >= 2);
    expect([s.notices.map((n) => n.notice), convergedSessions()]).toEqual([['view-mode', 'view-mode'], [drafter.sessionId, drafter.sessionId]]);
  });
});

describe('a save that adds an agent writes its grants before the notice of the version (T36)', () => {
  test('new-agent by writer: every grant of the new agent and its creator is written before notifyConfigVersionSaved', async () => {
    const w = await viewMode();
    const events: string[] = [];
    const setGrant = pathAccess.setConfigGrant;
    const grants = spyOn(pathAccess, 'setConfigGrant').mockImplementation(async (input) => {
      events.push(`grant ${input.path}`);
      return setGrant(input);
    });
    const saved = spyOn(triggers, 'notifyConfigVersionSaved').mockImplementation(() => {
      events.push('notice');
    });
    try {
      const answer = await send(w, 'writer', 'new-agent');
      expect(answer.status).toBe(200);
      expect(events.filter((e) => e.startsWith('grant /Agents/writer-new.yaml')).length).toBeGreaterThan(0);
      expect(events.at(-1)).toBe('notice');
      expect(events.filter((e) => e === 'notice')).toHaveLength(1);
      // The grants the save wrote are a view change of their own: one notice for the commit.
      await until('the view notice of the new grants', () => s.notices.length >= 1);
      await quiet();
      expect(s.notices).toEqual([{ projectId: w.projectId, notice: 'view-mode' }]);
    } finally {
      grants.mockRestore();
      saved.mockRestore();
    }
  });
});

describe('the switch, on the workspace and on the platform', () => {
  test('a seeded workspace switched off: the switch fans out once; a config grant kept in line after it moves no box', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    await toggleEffectsSettled();
    await until('the switch converged the drafter session', () => s.converge.mock.calls.length >= 1);
    expect(s.notices).toEqual([{ projectId: w.projectId, notice: 'switched' }]);
    triggers.__resetConvergenceTriggersForTests();
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
    await pathAccess.withConfigGrantLock(w.projectId, () =>
      pathAccess.setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Skills/triage', principal: { type: 'agent', id: serviceAccountId }, level: 'read', source: 'system', grantedBy: null }),
    );
    await until('the notice of the grant', () => s.notices.length >= 2);
    await quiet();
    expect([s.notices.map((n) => n.notice), convergedSessions()]).toEqual([['switched', 'not-view-mode'], [drafter.sessionId]]);
    expect((await descriptorOf(w, drafter, NEW_DAEMON)).hasView).toBe(false);
  });

  test('KORTIX_PATH_ACCESS=off on the platform: the notice reads nothing', async () => {
    const w = await viewMode();
    await running(w, 'drafter');
    const saved = config.KORTIX_PATH_ACCESS;
    config.KORTIX_PATH_ACCESS = 'off';
    try {
      const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
      await iam.assignRole(iam.SYSTEM_ACTOR, w.accountId, {
        principal: { type: 'service_account', id: serviceAccountId },
        roleKey: 'member',
        scope: { type: 'project', id: w.projectId },
      });
      await until('the notice of the role write', () => s.notices.length >= 1);
      await quiet();
      expect([s.notices.map((n) => n.notice), s.converge.mock.calls.length]).toEqual([['not-possible'], 0]);
    } finally {
      config.KORTIX_PATH_ACCESS = saved;
    }
  });
});
