import { expect, mock } from 'bun:test';
import { projectSessions, sessionTasks } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The approval's durable resume is stored, but never delivered to a runtime.
// eslint-disable-next-line kortix-api/projects-surface -- Only cloud runtime delivery is disabled.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function lead(cell: AuthorizationMatrixCell) {
  if (cell.sessionId) return cell.sessionId;
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, status: 'stopped', agentName: 'mykortix', visibility: 'project' });
  return sessionId;
}
const rows = (sessionId: string) => db.select().from(sessionTasks).where(eq(sessionTasks.leadSessionId, sessionId)).orderBy(sessionTasks.seq);

async function task(cell: AuthorizationMatrixCell, sessionId: string) {
  const seq = (await rows(sessionId)).length + 1;
  await db.insert(sessionTasks).values({ leadSessionId: sessionId, projectId: cell.projectId, seq, subject: 'Local task', description: 'Synthetic only' });
  return seq;
}

async function execute(cell: AuthorizationMatrixCell, operation: string, sessionId: string,
  input: { params?: Record<string, string>; body?: object }, expected: object, status = 200) {
  const before = await rows(sessionId);
  const response = await cell.request(operation, { ...input, params: { sessionId, ...input.params } });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await rows(sessionId)).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'approve') {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(id);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status });
        return true;
      }
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status, operation).toBe(allowed ? status : 403);
    const body = await response.json();
    if (allowed) {
      expect(body).toMatchObject(expected);
      return true;
    }
    expect(body.message ?? body.error).toBe('You do not have access to this workspace');
  }
  expect(await rows(sessionId)).toEqual(before);
  return false;
}

registerAuthorizationMatrix('sessions-tasks', {
  'sessions.tasks.list': async cell => {
    const sessionId = await lead(cell);
    const seq = await task(cell, sessionId);
    const allowed = await execute(cell, 'sessions.tasks.list', sessionId, {}, { tasks: [expect.objectContaining({ seq, subject: 'Local task', description: 'Synthetic only', blocked: false })] });
    if (allowed) expect(await rows(sessionId)).toHaveLength(1);
  },
  'sessions.tasks.get': async cell => {
    const sessionId = await lead(cell);
    const seq = await task(cell, sessionId);
    await execute(cell, 'sessions.tasks.get', sessionId, { params: { seq: String(seq) } }, { seq, lead_session_id: sessionId, subject: 'Local task', status: 'pending', blocked: false });
  },
  'sessions.tasks.create': async cell => {
    const sessionId = await lead(cell);
    const before = await rows(sessionId);
    const seq = Math.max(...before.map(row => row.seq), 0) + 1;
    const allowed = await execute(cell, 'sessions.tasks.create', sessionId, { body: { subject: 'Created over HTTP', description: 'Synthetic write' } }, { seq, lead_session_id: sessionId, subject: 'Created over HTTP', description: 'Synthetic write', status: 'pending' }, 201);
    const after = await rows(sessionId);
    expect(after).toHaveLength(before.length + (allowed ? 1 : 0));
    if (allowed) expect(after.find(row => row.seq === seq)).toMatchObject({ subject: 'Created over HTTP', createdBySessionId: cell.sessionId });
  },
  'sessions.tasks.update': async cell => {
    const sessionId = await lead(cell);
    const seq = await task(cell, sessionId);
    const allowed = await execute(cell, 'sessions.tasks.update', sessionId, { params: { seq: String(seq) }, body: { status: 'completed', subject: 'Completed over HTTP' } }, { seq, subject: 'Completed over HTTP', status: 'completed' });
    expect((await rows(sessionId)).find(row => row.seq === seq)).toMatchObject(allowed ? { subject: 'Completed over HTTP', status: 'completed' } : { subject: 'Local task', status: 'pending' });
  },
  'sessions.tasks.delete': async cell => {
    const sessionId = await lead(cell);
    const seq = await task(cell, sessionId);
    const allowed = await execute(cell, 'sessions.tasks.delete', sessionId, { params: { seq: String(seq) } }, { deleted: true });
    expect((await rows(sessionId)).some(row => row.seq === seq)).toBe(!allowed);
  },
}, { metadata: { experimental: { agent_teams: true } } });
