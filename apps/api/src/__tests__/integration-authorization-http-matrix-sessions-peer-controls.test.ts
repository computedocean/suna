import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionLifecycleCommands, sessionPeerMessages } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Approval queues a local continuation, never a cloud runtime delivery.
// eslint-disable-next-line kortix-api/projects-surface -- Disable external delivery only.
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

async function control(cell: AuthorizationMatrixCell, operation: string, sessionId: string,
  input: { params?: Record<string, string>; body?: object }, expected: object) {
  const response = await cell.request(operation, { ...input, params: { sessionId, ...input.params } });
  // These routes refuse session-bound credentials before policy checks. A
  // standalone service account has separate prompt authority on its own row.
  const allowed = !cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account');
  expect(response.status, operation).toBe(allowed ? 200 : 403);
  const output = await response.json();
  if (allowed) expect(output).toMatchObject(expected);
  else if (cell.sessionCaller) expect(output).toMatchObject({ error: "Only the session's person decides who may message it", code: 'person_only', operation });
  else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  return allowed;
}

registerAuthorizationMatrix('sessions-peer-controls', {
  'sessions.peer_messages.approve': async cell => {
    const sessionId = await target(cell);
    const [receiver] = await db.select({ owner: projectSessions.createdBy }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    if (!receiver?.owner) throw new Error('Missing local receiver owner');
    const senderId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId: senderId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: senderId, createdBy: receiver.owner, status: 'stopped', visibility: 'project', agentName: 'local-sender' });
    const id = `m_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await db.insert(sessionPeerMessages).values({ id, projectId: cell.projectId, fromSessionId: senderId, fromHandle: 'local-sender',
      toSessionId: sessionId, toHandle: 'local-receiver', type: 'message', message: 'Synthetic approved message', status: 'held',
      actorUserId: receiver.owner, expiresAt: new Date(Date.now() + 86_400_000) });
    const before = await db.select().from(sessionPeerMessages).where(eq(sessionPeerMessages.id, id));
    const allowed = await control(cell, 'sessions.peer_messages.approve', sessionId, { params: { messageId: id } }, {
      id, status: 'delivered', message: 'Synthetic approved message', decided_at: expect.any(String),
    });
    const after = await db.select().from(sessionPeerMessages).where(eq(sessionPeerMessages.id, id));
    const commands = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `peer:${id}`));
    expect(commands).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(after[0]).toMatchObject({ id, status: 'delivered' });
      expect(after[0]?.decidedAt).toBeInstanceOf(Date);
      expect(commands[0]).toMatchObject({ sessionId, actorUserId: receiver.owner, commandType: 'continue_session', status: 'queued' });
      expect(commands[0]?.payload.text).toContain('Synthetic approved message');
    } else expect(after).toEqual(before);
  },
  'sessions.inbound.set': async cell => {
    const sessionId = await target(cell);
    const [before] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const allowed = await control(cell, 'sessions.inbound.set', sessionId, { body: { inbound: 'refuse' } }, { inbound: 'refuse' });
    const [after] = await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    expect(after?.metadata).toEqual(allowed ? { ...before?.metadata, inbound: 'refuse' } : before?.metadata);
  },
  'sessions.peer_messages.deny': async cell => {
    const sessionId = await target(cell);
    const senderId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId: senderId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: senderId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'local-sender' });
    const id = `m_${crypto.randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await db.insert(sessionPeerMessages).values({ id, projectId: cell.projectId, fromSessionId: senderId, fromHandle: 'local-sender',
      toSessionId: sessionId, toHandle: 'local-receiver', type: 'message', message: 'Synthetic held message', status: 'held',
      actorUserId: cell.userId, expiresAt: new Date(Date.now() + 86_400_000) });
    const before = await db.select().from(sessionPeerMessages).where(eq(sessionPeerMessages.id, id));
    const allowed = await control(cell, 'sessions.peer_messages.deny', sessionId, { params: { messageId: id } }, {
      id, status: 'denied', message: 'Synthetic held message', decided_at: expect.any(String),
    });
    const after = await db.select().from(sessionPeerMessages).where(eq(sessionPeerMessages.id, id));
    if (allowed) {
      expect(after[0]).toMatchObject({ id, status: 'denied' });
      expect(after[0]?.decidedAt).toBeInstanceOf(Date);
    } else expect(after).toEqual(before);
  },
});
