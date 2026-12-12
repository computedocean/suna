import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionPeerMessages } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only approval wake-up delivery is disabled; peer rows are real local DB data.
// eslint-disable-next-line kortix-api/projects-surface -- Never start a cloud runtime for a metadata read.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function target(cell: AuthorizationMatrixCell) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) {
    const owner = cell.caller === 'service-account'
      ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
      : cell.userId;
    if (!owner) throw new Error('Missing local peer owner');
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: owner, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  }
  return sessionId;
}

async function read(cell: AuthorizationMatrixCell, operation: string, sessionId: string, expected: object) {
  const response = await cell.request(operation, { params: { sessionId } });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'approve') {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(id);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
        const verified = await cell.request(operation, { params: { sessionId }, credential: cell.person });
        expect(verified.status).toBe(200);
        expect(await verified.json()).toMatchObject(expected);
      } else expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) expect(output).toMatchObject(expected);
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
}

registerAuthorizationMatrix('sessions-peer-reads', {
  'sessions.reachable.list': async cell => {
    const sessionId = await target(cell);
    const childId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId: childId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: childId, createdBy: cell.userId, parentSessionId: sessionId, status: 'stopped', visibility: 'project', agentName: 'local-child',
      metadata: { spawned_by_session: sessionId, agent_handle: 'local-child', inbound: 'refuse' } });
    await read(cell, 'sessions.reachable.list', sessionId, {
      self: { session_id: sessionId, project_id: cell.projectId, relation: 'self', can_receive: false },
      agents: expect.arrayContaining([expect.objectContaining({ session_id: childId, relation: 'child', inbound: 'refuse', can_receive: false })]),
    });
  },
  'sessions.peer_messages.list': async cell => {
    const sessionId = await target(cell);
    const senderId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId: senderId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: senderId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'local-sender' });
    const id = `m_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await db.insert(sessionPeerMessages).values({ id, projectId: cell.projectId, fromSessionId: senderId, fromHandle: 'local-sender',
      toSessionId: sessionId, toHandle: 'local-receiver', type: 'message', message: 'Synthetic stored peer message',
      summary: 'Local metadata only', status: 'delivered', actorUserId: cell.userId });
    const before = await db.select().from(sessionPeerMessages).where(eq(sessionPeerMessages.id, id));
    await read(cell, 'sessions.peer_messages.list', sessionId, { messages: [expect.objectContaining({
      id, from_session_id: senderId, to_session_id: sessionId, type: 'message', message: 'Synthetic stored peer message',
      summary: 'Local metadata only', status: 'delivered', notify_when_idle: false,
    })] });
    expect(await db.select().from(sessionPeerMessages).where(eq(sessionPeerMessages.id, id))).toEqual(before);
  },
});
