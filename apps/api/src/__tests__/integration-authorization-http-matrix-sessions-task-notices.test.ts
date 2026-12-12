import { expect, mock } from 'bun:test';
import { projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

// Only the notice's delayed runtime delivery is disabled; the durable notice
// queue, idempotency, text construction and credential checks stay real.
// eslint-disable-next-line kortix-api/projects-surface -- Prevent synthetic notices from starting a runtime.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-task-notices', {
  'sessions.task_notices.create': async cell => {
    const operation = 'sessions.task_notices.create';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
    const rows = () => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, sessionId));
    const key = `local-${crypto.randomUUID()}`;
    const body = { monitor_id: 'm1-local', description: 'Synthetic local job', event: 'ended', exit_code: 0, key };
    const response = await cell.request(operation, { params: { sessionId }, body });
    const workspaceDenied = cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix');
    const allowed = cell.sessionCaller && !workspaceDenied;
    expect(response.status).toBe(allowed ? 202 : 403);
    if (!allowed) {
      expect(await response.json()).toEqual(workspaceDenied ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
        : { error: "Only the session's own box posts its task notices", code: 'not_this_session' });
      expect(await rows()).toEqual([]);
      return;
    }
    expect(await response.json()).toEqual({ deduped: false });
    const text = 'This message is from the platform, not from the user.\nMonitor m1-local (Synthetic local job):\nIt ended (exit 0).';
    const saved = await rows();
    expect(saved).toEqual([expect.objectContaining({ commandType: 'continue_session', source: 'system:task', status: 'queued',
      sessionId, projectId: cell.projectId, accountId: cell.accountId, actorUserId: cell.userId,
      idempotencyKey: `task:${sessionId}:${key}`, payload: expect.objectContaining({ text,
        parts: [{ type: 'text', text, synthetic: true }], noticeBatch: true, noticeKeys: [`task:${sessionId}:${key}`], noticeAuthorSessionIds: [sessionId] }) })]);
    const replay = await cell.request(operation, { params: { sessionId }, body });
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual({ deduped: true });
    expect(await rows()).toEqual(saved);
    const siblingId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId: siblingId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: siblingId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
    const sibling = await cell.request(operation, { params: { sessionId: siblingId }, body });
    expect(sibling.status).toBe(403);
    expect(await sibling.json()).toEqual({ error: "Only the session's own box posts its task notices", code: 'not_this_session' });
    expect(await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, siblingId))).toEqual([]);
    expect(await rows()).toEqual(saved);
  },
});
