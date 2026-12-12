import { expect, mock } from 'bun:test';
import { projectSessions, sessionPendingQuestions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';

// A durable no-channel question has no external recipient. Disable only the
// notification fan-out; real HTTP, sandbox scope, storage and relay stay live.
const notifications = await import('../notifications/session-push');
mock.module('../notifications/session-push', () => ({ ...notifications, notifySessionEvent: async () => ({}) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-question-relay', {
  'turn_questions.ask': async cell => {
    const operation = 'turn_questions.ask';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
    const requestId = `local-question-${crypto.randomUUID()}`;
    const question = { question: 'Which local fixture?', header: 'Fixture', options: [{ label: 'One', description: 'First fixture' }], multiple: false, custom: false };
    const body = { session_id: sessionId, request_id: requestId, runtime_session_id: 'ses-local', questions: [question], parkable: true };
    const rows = () => db.select().from(sessionPendingQuestions).where(and(eq(sessionPendingQuestions.sessionId, sessionId), eq(sessionPendingQuestions.requestId, requestId)));
    const response = await cell.request(operation, { body });
    const workspaceDenied = cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix');
    const allowed = !workspaceDenied;
    expect(response.status).toBe(allowed ? 200 : 403);
    if (!allowed) {
      expect(await response.json()).toEqual({ code: 'workspace_access_denied', error: 'You do not have access to this workspace' });
      expect(await rows()).toEqual([]);
      return;
    }
    const wait = cell.caller === 'child' || cell.caller === 'cron' ? 0 : 180_000;
    expect(await response.json()).toEqual({ ok: true, persisted: true, answers: [], channel_error: 'No active Slack turn for this session.', live_wait_ms: wait });
    const saved = await rows();
    expect(saved).toEqual([expect.objectContaining({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      requestId, runtimeSessionId: 'ses-local', questions: [question], parkable: true, answeredAt: null, expiresAt: expect.any(String) })]);
    const replay = await cell.request(operation, { body });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ ok: true, persisted: true, answers: [], channel_error: 'No active Slack turn for this session.', live_wait_ms: wait });
    const after = await rows();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: saved[0]?.id, askedAt: saved[0]?.askedAt, questions: [question] });
    if (cell.sessionCaller) {
      const siblingId = crypto.randomUUID();
      await db.insert(projectSessions).values({ sessionId: siblingId, accountId: cell.accountId, projectId: cell.projectId,
        branchName: siblingId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
      const refused = await cell.request(operation, { body: { ...body, session_id: siblingId } });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: 'sandbox token is not scoped to this session' });
      expect(await db.select().from(sessionPendingQuestions).where(eq(sessionPendingQuestions.sessionId, siblingId))).toEqual([]);
    }
  },
});
