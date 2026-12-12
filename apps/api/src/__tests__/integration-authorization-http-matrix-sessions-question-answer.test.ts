import { expect, mock } from 'bun:test';
import { projectSessions, sessionPendingQuestions, sessionLifecycleCommands, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';

// A parked synthetic box has no live question endpoint. Only runtime delivery
// is inert: the answer CAS and durable continuation enqueue stay real.
// eslint-disable-next-line kortix-api/projects-surface -- No cloud runtime is contacted.
mock.module('../projects/session-lifecycle/release-runtime-question', () => ({ releaseRuntimeQuestion: async () => 'unreachable' }));
// eslint-disable-next-line kortix-api/projects-surface -- No answer continuation may start a sandbox.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-question-answer', {
  'sessions.question.answer': async cell => {
    const operation = 'sessions.question.answer';
    const sessionId = crypto.randomUUID();
    const requestId = `local-${crypto.randomUUID()}`;
    const actor = cell.caller === 'service-account'
      ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service'))))[0]?.id
      : cell.userId;
    if (!actor) throw new Error('Missing local answer principal');
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId,
      resourceType: 'agent', resourceId: 'mykortix', principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    await db.insert(sessionPendingQuestions).values({ accountId: cell.accountId, projectId: cell.projectId, sessionId,
      requestId, parkable: true, questions: [{ question: 'Which fixture?', header: 'Fixture',
        options: [{ label: 'One', description: 'First fixture' }], custom: false, multiple: false }] });
    const questions = () => db.select().from(sessionPendingQuestions).where(eq(sessionPendingQuestions.sessionId, sessionId));
    const commands = () => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
    const before = await questions();
    const input = { params: { sessionId }, body: { request_id: requestId, answers: [['One']] } };
    const response = await cell.request(operation, input);
    const allowed = !cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account');
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (!allowed) {
      if (cell.sessionCaller) expect(output).toMatchObject({ code: 'operation_not_for_agents', operation });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      expect(await questions()).toEqual(before);
      expect(await commands()).toEqual([]);
      return;
    }
    expect(output).toEqual({ ok: true, delivery: 'queued' });
    expect((await questions())[0]).toMatchObject({ id: before[0]?.id, answers: [['One']], answeredAt: expect.any(String) });
    const queued = await commands();
    expect(queued).toEqual([expect.objectContaining({ commandType: 'continue_session', source: 'ui', status: 'queued',
      sessionId, accountId: cell.accountId, projectId: cell.projectId, actorUserId: actor,
      idempotencyKey: `question:${sessionId}:${requestId}`, payload: expect.objectContaining({ checkSenderAgent: true,
        parts: [expect.objectContaining({ type: 'text', synthetic: true })] }) })]);
    const replay = await cell.request(operation, input);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({ error: 'no open question for this session' });
    expect(await commands()).toEqual(queued);
  },
});
