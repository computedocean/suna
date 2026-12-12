import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionLifecycleCommands, sessionPeerMessages } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Peer messages queue a real continuation; no runtime consumes it.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-peer-send', {
  'sessions.peer_messages.send': async cell => {
    const operation = 'sessions.peer_messages.send';
    const senderId = cell.sessionId ?? crypto.randomUUID();
    const receiverId = crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId: senderId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: senderId, createdBy: actor, status: 'stopped', visibility: 'project', agentName: 'fixture-agent' });
    await db.insert(projectSessions).values({ sessionId: receiverId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: receiverId, createdBy: actor, status: 'stopped', visibility: 'project', agentName: 'local-receiver',
      metadata: { agent_handle: 'local-receiver', inbound: 'accept' } });
    const messages = () => db.select().from(sessionPeerMessages).where(eq(sessionPeerMessages.fromSessionId, senderId));
    const commands = () => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.sessionId, receiverId));
    const body = { to: receiverId, message: 'Synthetic peer delivery', summary: 'Local delivery only' };
    const response = await cell.request(operation, { params: { sessionId: senderId }, body });
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.caller === 'cron') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'agent_boundary', source: 'boundary', operation });
      expect(await messages()).toEqual([]);
      expect(await commands()).toEqual([]);
      // An unattended caller has no declared call-other-agents boundary. The
      // authorized person is a separate positive control, not a bypass grant.
      if (cell.role !== 'none') {
        const control = await cell.request(operation, { params: { sessionId: senderId }, body, credential: cell.person });
        expect(control.status).toBe(200);
        expect(await control.json()).toMatchObject({ status: 'delivered', message: { from_session_id: senderId, to_session_id: receiverId, message: body.message } });
        allowed = true;
      }
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await messages()).toEqual([]);
      expect(await commands()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) expect(output).toMatchObject({ status: 'delivered', message: { from_session_id: senderId, to_session_id: receiverId,
        message: body.message, summary: body.summary, status: 'delivered', notify_when_idle: false }, to: { session_id: receiverId, can_receive: true } });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    const saved = await messages();
    const queued = await commands();
    expect(saved).toHaveLength(allowed ? 1 : 0);
    expect(queued).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(saved[0]).toMatchObject({ fromSessionId: senderId, toSessionId: receiverId, actorUserId: actor,
        status: 'delivered', message: body.message, summary: body.summary });
      expect(structuredClone(queued[0])).toMatchObject({ commandType: 'continue_session', sessionId: receiverId, actorUserId: actor,
        status: 'queued', idempotencyKey: `peer:${saved[0]?.id}`, payload: { text: expect.stringContaining(body.message) } });
      if (!cell.sessionCaller) {
        const replay = await cell.request(operation, { params: { sessionId: senderId }, body });
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ status: 'dropped', message: null });
        expect(await messages()).toEqual(saved);
        expect(await commands()).toEqual(queued);
      }
    }
  },
});
