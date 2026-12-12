import assert from 'node:assert/strict';
import { afterAll, expect } from 'bun:test';
import { projectGoals, projectGoalEvents, projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensureProjectDrive } from '../drives/service';
// eslint-disable-next-line kortix-api/projects-surface -- Seed local domain fixtures; exercise authorization only through HTTP.
import { setGoalEffectsForTests } from '../projects/goals/effects';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { FakeVolume } from './helpers/memory-fake-volume';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { handBackClaims } from '../projects/surface';

// Approvals persist their resume commands, but this test never delivers a turn.
await handBackClaims(0);

// Only external effects are replaced. Goal routes, actor resolution, lifecycle
// rules, compare-and-set writes and their audit rows use the migrated database.
// Goals need Files available; every external session/prompt effect below is synthetic.
config.PLATINUM_API_KEY ||= 'synthetic-not-a-provider-key';
const volume = new FakeVolume();
setVolumeOpsForTests(volume);
afterAll(() => setVolumeOpsForTests(null));
const prompts: Array<{ key: string; sessionId: string; text: string }> = [];
const aborted: string[] = [];
setGoalEffectsForTests({
  createSession: async input => {
    await db.insert(projectSessions).values({ sessionId: input.sessionId, accountId: input.project.accountId, projectId: input.project.projectId, branchName: input.sessionId, createdBy: input.userId, agentName: input.agent, metadata: input.metadata });
    return { sessionId: input.sessionId };
  },
  queuePrompt: async input => { prompts.push(input); return true; },
  abortTurn: async id => { aborted.push(id); },
});
afterAll(() => setGoalEffectsForTests(null));

async function goal(cell: AuthorizationMatrixCell, state: 'draft' | 'active' | 'stopped' | 'waiting_on_user' = 'draft', paused = false) {
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  let userId: string = cell.userId;
  if (cell.caller === 'service-account') {
    const [sa] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
    assert(sa, 'Synthetic sa was inserted');
    userId = sa.serviceAccountId;
  }
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: cell.userId });
  const goalId = crypto.randomUUID();
  const [row] = await db.insert(projectGoals).values({ goalId, projectId: cell.projectId, accountId: cell.accountId, title: 'Synthetic goal', createdByUserId: userId, driveId: drive.driveId, folder: `/Goals/${goalId}`, boxFolder: `/drives/project/Goals/${goalId}`, slug: goalId, ownerSessionId: sessionId, sessions: [{ id: sessionId, role: 'owner', since: '2035-01-01T00:00:00Z' }], state, pausedAt: paused ? new Date() : null, criteria: [{ id: 'c1', text: 'Publish the synthetic ledger.', reported_met: false, verified: false, evidence: null }] }).returning();
  assert(row, 'Synthetic row was inserted');
  return row;
}

type Input = NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>;
async function execute(cell: AuthorizationMatrixCell, operation: string, input: Input, permitted: boolean, output: object, check: (ran: boolean) => Promise<void>) {
  if (cell.sessionCaller && cell.caller !== 'my-kortix') {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await assignRole(SYSTEM_ACTOR, cell.accountId, { principal: { type: 'service_account', id }, roleKey: 'member', scope: { type: 'project', id: cell.projectId }, source: 'seed' });
  }
  const response = await cell.request(operation, input);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    await check(false);
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    await check(false);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : permitted ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      await check(cell.decision === 'approve' && permitted);
    }
  } else {
    const accessible = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status, operation).toBe(accessible && permitted ? 200 : 403);
    if (accessible && permitted) expect(await response.json()).toMatchObject(output);
    await check(accessible && permitted);
  }
}

const unchanged = async () => {};
async function mutation(cell: AuthorizationMatrixCell, operation: string, body: object, permitted: boolean, patch: object, state: 'draft' | 'active' | 'stopped' | 'waiting_on_user' = 'draft', paused = false) {
  const row = await goal(cell, state, paused);
  await execute(cell, operation, { params: { goalId: row.goalId }, body: { revision: 1, ...body } }, permitted, { goal: { goal_id: row.goalId, revision: 2 } }, async ran => {
    const [stored] = await db.select().from(projectGoals).where(eq(projectGoals.goalId, row.goalId));
    assert(stored, 'Synthetic stored was inserted');
    expect(stored.revision).toBe(ran ? 2 : 1);
    if (ran) expect(stored).toMatchObject(patch);
    const events = await db.select().from(projectGoalEvents).where(eq(projectGoalEvents.goalId, row.goalId));
    expect(events).toHaveLength(ran ? 1 : 0);
  });
}

registerAuthorizationMatrix('automations-goals', {
  'goals.list': async cell => {
    const row = await goal(cell);
    await execute(cell, 'goals.list', {}, true, { goals: expect.arrayContaining([expect.objectContaining({ goal_id: row.goalId, title: 'Synthetic goal' })]) }, unchanged);
  },
  'goals.get': async cell => {
    const row = await goal(cell);
    await execute(cell, 'goals.get', { params: { goalId: row.goalId } }, true, { goal: { goal_id: row.goalId, title: 'Synthetic goal', state: 'draft', revision: 1 } }, unchanged);
  },
  'goals.events.list': async cell => {
    const row = await goal(cell);
    const [event] = await db.insert(projectGoalEvents).values({ goalId: row.goalId, projectId: cell.projectId, kind: 'created', actorKind: 'user', actorId: cell.userId, message: 'Synthetic goal created.' }).returning();
    assert(event, 'Synthetic event was inserted');
    await execute(cell, 'goals.events.list', { params: { goalId: row.goalId } }, true, { events: [expect.objectContaining({ id: event.id, kind: 'created', message: 'Synthetic goal created.' })], next_cursor: null }, unchanged);
  },
  'goals.update': async cell => mutation(cell, 'goals.update', { title: 'Renamed synthetic goal' }, !cell.sessionCaller, { title: 'Renamed synthetic goal' }),
  'goals.criteria.set': async cell => mutation(cell, 'goals.criteria.set', { criteria: ['Check the synthetic ledger.'] }, true, { criteriaRevision: 1, criteria: [{ id: 'c1', text: 'Check the synthetic ledger.', reported_met: false, evidence: null, verified: false }] }),
  'goals.progress': async cell => mutation(cell, 'goals.progress', { summary: 'Synthetic progress', criteria: [{ id: 'c1', reported_met: true }] }, cell.sessionCaller, { summary: 'Synthetic progress', criteria: [{ id: 'c1', text: 'Publish the synthetic ledger.', reported_met: true, evidence: null, verified: false }] }, 'active'),
  'goals.activate': async cell => mutation(cell, 'goals.activate', { reason: 'Synthetic criteria are checkable.' }, cell.sessionCaller, { state: 'active' }),
  'goals.wait': async cell => mutation(cell, 'goals.wait', { question: 'Which synthetic ledger?' }, cell.sessionCaller, { state: 'waiting_on_user', waitingOn: 'Which synthetic ledger?' }, 'active'),
  'goals.resume': async cell => mutation(cell, 'goals.resume', { reason: 'Resume the synthetic goal.' }, !cell.sessionCaller, { pausedAt: null }, 'active', true),
  'goals.restart': async cell => mutation(cell, 'goals.restart', { reason: 'Restart the synthetic goal.' }, !cell.sessionCaller, { state: 'active' }, 'stopped'),
  'goals.answer': async cell => {
    const row = await goal(cell, 'waiting_on_user');
    const answerId = crypto.randomUUID();
    await execute(cell, 'goals.answer', { params: { goalId: row.goalId }, body: { answer_id: answerId, text: 'Use the synthetic ledger.' } }, !cell.sessionCaller, { goal: { goal_id: row.goalId, state: 'active' } }, async ran => {
      expect((await db.select().from(projectGoalEvents).where(eq(projectGoalEvents.goalId, row.goalId)))).toHaveLength(ran ? 1 : 0);
      expect(prompts.some(p => p.key === `goal-answer:${row.goalId}:${answerId}`)).toBe(ran);
    });
  },
  'goals.handover': async cell => {
    const row = await goal(cell, 'active');
    await execute(cell, 'goals.handover', { params: { goalId: row.goalId }, body: { revision: 1, note: 'Continue the synthetic ledger.' } }, cell.sessionCaller, { goal: { goal_id: row.goalId, revision: 2 } }, async ran => {
      const [stored] = await db.select().from(projectGoals).where(eq(projectGoals.goalId, row.goalId));
      assert(stored, 'Synthetic stored was inserted');
      expect(stored.revision).toBe(ran ? 2 : 1);
      expect(stored.ownerSessionId === row.ownerSessionId).toBe(!ran);
      expect(stored.sessions).toHaveLength(ran ? 2 : 1);
      expect(prompts.some(p => p.key.startsWith(`goal-handover:${row.goalId}:`))).toBe(ran);
    });
  },
  'goals.request_verification': async cell => {
    const row = await goal(cell, 'active');
    volume.put(`${row.folder}/evidence/ledger.txt`, 'The synthetic ledger is published.');
    await db.update(projectGoals).set({ criteria: [{ id: 'c1', text: 'Publish the synthetic ledger.', reported_met: true, verified: false, evidence: 'evidence/ledger.txt' }] }).where(eq(projectGoals.goalId, row.goalId));
    await execute(cell, 'goals.request_verification', { params: { goalId: row.goalId }, body: { revision: 1 } }, cell.sessionCaller, { goal: { goal_id: row.goalId, state: 'verifying', revision: 2 } }, async ran => {
      const [stored] = await db.select().from(projectGoals).where(eq(projectGoals.goalId, row.goalId));
      assert(stored, 'Synthetic stored was inserted');
      expect(stored.revision).toBe(ran ? 2 : 1);
      expect(stored.verifierSessionId !== null).toBe(ran);
      expect(stored.sessions).toHaveLength(ran ? 2 : 1);
    });
  },
  'goals.verdict': async cell => {
    const row = await goal(cell, 'active');
    // The calling session is an independent verifier, never a prior owner.
    assert(row.ownerSessionId, 'Synthetic goal has an owner session');
    const owner = crypto.randomUUID();
    await db.update(projectGoals).set({ state: 'verifying', ownerSessionId: owner, verifierSessionId: row.ownerSessionId, sessions: [{ id: owner, role: 'owner', since: '2035-01-01T00:00:00Z' }, { id: row.ownerSessionId, role: 'verifier', since: '2035-01-01T00:00:00Z' }], verification: { attempt: 1, verifier_session_id: row.ownerSessionId, criteria_revision: row.criteriaRevision, started_at: '2035-01-01T00:00:00Z', decided_at: null, outcome: 'pending', results: [], evidence_hashes: {} } }).where(eq(projectGoals.goalId, row.goalId));
    await execute(cell, 'goals.verdict', { params: { goalId: row.goalId }, body: { revision: 1, results: [{ criterion_id: 'c1', result: 'fail', note: 'Synthetic ledger still needs a review.' }] } }, cell.sessionCaller, { goal: { goal_id: row.goalId, state: 'active', revision: 2 } }, async ran => {
      const [stored] = await db.select().from(projectGoals).where(eq(projectGoals.goalId, row.goalId));
      assert(stored, 'Synthetic stored was inserted');
      expect(stored.revision).toBe(ran ? 2 : 1);
      expect(stored.verification?.outcome).toBe(ran ? 'fail' : 'pending');
      expect(prompts.some(p => p.key === `goal-verdict:${row.goalId}:1`)).toBe(ran);
    });
  },
  'goals.pause': async cell => mutation(cell, 'goals.pause', { reason: 'Pause the synthetic goal.' }, !cell.sessionCaller, { pausedAt: expect.any(Date) }, 'active'),
  'goals.stop': async cell => mutation(cell, 'goals.stop', { reason: 'Stop the synthetic goal.' }, !cell.sessionCaller, { state: 'stopped' }, 'active'),
}, { metadata: { experimental: { goals: true, reminders: true } } });
