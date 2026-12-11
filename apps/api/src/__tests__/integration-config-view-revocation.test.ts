/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * a config grant removed or lapsed reaches the running boxes of a workspace
 * in view mode (Drive-style Access Plan A5.2, PR7c).
 *
 * - An agent's config grant removed in Files (`DELETE /v1/drives/:id/access/:grantId`,
 *   204: the 409 `agent_view_follows_release` of T15 is gone): the desired
 *   release drops on every API process and every running session of the
 *   project converges (`notifyConfigViewChanged`). The session's descriptor
 *   carries a new `view.key` and no longer lists the file.
 * - A config grant of an agent that lapses (the expiry sweeper): the same
 *   fan-out (T26).
 * - `path_access` off: a notice moves no box, and the descriptor has no view.
 *
 * The other notices (a service account's role, the order of a save's grants,
 * the switch) are integration-config-view-notice; a daemon without
 * `config.view.v1` (T31) is integration-config-view-old-daemon. The fan-out's
 * own convergence (`convergeSessionConfig`) is spied: this suite has no box.
 * Every id, name and file is synthetic.
 */
import { describe, expect, test } from 'bun:test';

const { useConfigViewWorld, NEW_DAEMON, OLD_DAEMON, SKILL_FILE } = await import('./helpers/config-view-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { eq, sql } = await import('drizzle-orm');
const { projectSessions, roleAssignments, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { ensureProjectDrive } = await import('../drives/service');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const iam = await import('../iam/assignments');
const { runGrantExpirySweepOnce } = await import('../iam/expiry-sweeper');
const { toggleEffectsSettled } = await import('../feature-flags/toggle-effects');
const triggers = await import('../projects/lib/config-convergence-triggers');
const purge = await import('../projects/lib/view-purge-restart');

const { world, s, until, quiet, running, descriptorOf, agentGrantId, unshare, boxMetadata, viewMode, convergedSessions } = useConfigViewWorld(
  'kortix-view-revocation-',
  'integration-config-view-revocation',
);
const { workspaceAt, configRows } = world;

describe('a config grant removed in Files reaches the running boxes (A5.2)', () => {
  test("an agent's read on /Skills removed: 204, the desired release drops, every running session converges, and its descriptor has a new view without the skill", async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const second = await running(w, 'drafter');
    const reader = await running(w, 'reader');
    // A stopped session on a stopped box: never converged.
    const stopped = await running(w, 'drafter');
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.sessionId, stopped.sessionId));
    await db.update(sessionSandboxes).set({ status: 'stopped' }).where(eq(sessionSandboxes.sandboxId, stopped.sessionId));

    const before = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(before.view?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(before.paths).toContain(SKILL_FILE);

    expect(await unshare(w, await agentGrantId(w, '/Skills', 'drafter'))).toBe(204);
    await until('the fan-out converged the 3 running sessions', () => s.converge.mock.calls.length >= 3);
    await quiet();

    expect(s.notices).toEqual([{ projectId: w.projectId, notice: 'view-mode' }]);
    expect(s.invalidate.mock.calls).toEqual([[w.projectId]]);
    expect(convergedSessions()).toEqual([drafter.sessionId, second.sessionId, reader.sessionId].sort());

    const after = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(after.view?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(after.view?.key).not.toBe(before.view?.key);
    expect(after.releaseId).not.toBe(before.releaseId);
    expect(after.paths).not.toContain(SKILL_FILE);
    expect((await configRows(w)).some((r) => r.who === 'agent:drafter' && r.path === '/Skills')).toBe(false);
  });

  test("a person's config grant shared and removed: no notice, no fan-out (AD12: a person's grant moves no view)", async () => {
    const w = await viewMode();
    await running(w, 'drafter');
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const access = `/v1/drives/${drive.driveId}/access`;
    // The owner is a person of the workspace: a share with them is a person's config grant.
    const shared = await call(w, 'PUT', access, { path: '/Skills/triage', principalType: 'user', principalId: w.owner, level: 'write' });
    expect(shared.status).toBe(200);
    expect((await call(w, 'DELETE', `${access}/${(shared.body as { grantId: string }).grantId}`)).status).toBe(204);
    await quiet();
    expect([s.notices, s.invalidate.mock.calls.length, s.converge.mock.calls.length]).toEqual([[], 0, 0]);
  });

  test('an agent shared a path: the same fan-out (a grant that widens a view moves it too)', async () => {
    const w = await viewMode();
    const reader = await running(w, 'reader');
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const shared = await call(w, 'PUT', `/v1/drives/${drive.driveId}/access`, { path: '/Skills/triage', principalType: 'agent', principalId: 'reader', level: 'read' });
    expect(shared.status).toBe(200);
    await until('the fan-out converged the reader session', () => s.converge.mock.calls.length >= 1);
    expect([s.notices, convergedSessions()]).toEqual([[{ projectId: w.projectId, notice: 'view-mode' }], [reader.sessionId]]);
  });
});

describe('a config grant that lapses moves an agent view too (T26)', () => {
  test("a config grant of an agent that lapses: the sweep's notice converges every running session", async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const before = await descriptorOf(w, drafter, NEW_DAEMON);
    const grantId = await agentGrantId(w, '/Skills', 'drafter');
    await db
      .update(roleAssignments)
      .set({ expiresAt: sql`now() - interval '1 minute'`, updatedAt: sql`now() - interval '2 minutes'` })
      .where(eq(roleAssignments.assignmentId, grantId));
    await runGrantExpirySweepOnce();
    await until('the sweep fan-out converged the drafter session', () => s.converge.mock.calls.length >= 1);
    expect([s.notices, s.invalidate.mock.calls, convergedSessions()]).toEqual([
      [{ projectId: w.projectId, notice: 'view-mode' }],
      [[w.projectId]],
      [drafter.sessionId],
    ]);
    const after = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(after.view?.key).not.toBe(before.view?.key);
    expect(after.paths).not.toContain(SKILL_FILE);
  });
});

describe('not view mode: no fan-out', () => {
  test("path_access off (never seeded): a role of an agent written and revoked: a notice each and no fan-out; the descriptor has no view and writes nothing", async () => {
    const w = await workspaceAt('off');
    await toggleEffectsSettled();
    const drafter = await running(w, 'drafter');
    triggers.__resetConvergenceTriggersForTests();
    const serviceAccountId = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'drafter' });
    const bound = await iam.assignRole(iam.SYSTEM_ACTOR, w.accountId, {
      principal: { type: 'service_account', id: serviceAccountId },
      roleKey: 'member',
      scope: { type: 'project', id: w.projectId },
    });
    await until('the notice of the role write', () => s.notices.length >= 1);
    await iam.revokeAssignment(iam.SYSTEM_ACTOR, w.accountId, bound.assignmentId, { skipWriterAuthz: true });
    await until('the notice of the revoke', () => s.notices.length >= 2);
    await quiet();
    expect([s.notices.map((n) => n.notice), s.invalidate.mock.calls.length, s.converge.mock.calls.length]).toEqual([['not-view-mode', 'not-view-mode'], 0, 0]);
    const answer = await descriptorOf(w, drafter, OLD_DAEMON);
    expect(answer.hasView).toBe(false);
    expect(await boxMetadata(drafter.sessionId)).not.toHaveProperty(purge.SERVED_VIEW_KEY);
    expect((await descriptorOf(w, drafter, NEW_DAEMON)).hasView).toBe(false);
  });
});
