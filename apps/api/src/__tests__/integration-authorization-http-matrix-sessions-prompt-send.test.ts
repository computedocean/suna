import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
// eslint-disable-next-line kortix-api/projects-surface -- The prompt queues through real SQL; no runtime consumes it.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-prompt-send', {
  'sessions.prompts.send': async cell => {
    const operation = 'sessions.prompts.send';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'fixture-agent', status: 'stopped', visibility: 'project' });
    else await db.update(projectSessions).set({ agentName: 'fixture-agent' }).where(eq(projectSessions.sessionId, sessionId));
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId,
      resourceType: 'agent', resourceId: 'fixture-agent', principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    const clientMessageId = crypto.randomUUID();
    const idempotencyKey = `prompt:${sessionId}:${clientMessageId}`;
    const rows = () => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, idempotencyKey));
    const body = { client_message_id: clientMessageId, placement: 'composer', parts: [{ type: 'text', text: 'Synthetic durable task' }] };
    const response = await cell.request(operation, { params: { sessionId }, body });
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await rows()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 202 });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 202 : 403);
      const output = await response.json();
      if (allowed) expect(output).toMatchObject({ state: 'queued', deduped: false, prompt_id: expect.any(String), message_id: expect.stringMatching(/^msg_/) });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    const saved = await rows();
    expect(saved).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(structuredClone(saved[0])).toMatchObject({ commandType: 'continue_session', sessionId, actorUserId: actor,
        status: 'queued', idempotencyKey, payload: { clientMessageId, text: body.parts[0]?.text, parts: body.parts,
          placement: 'composer', delivery: 'steer', remintOnDelivery: true, wireMessageId: expect.stringMatching(/^msg_/) } });
      expect(saved[0]?.payload.bindTurnIdentity).toBe(cell.sessionCaller ? undefined : true);
      if (!cell.sessionCaller) {
        const replay = await cell.request(operation, { params: { sessionId }, body });
        expect(replay.status).toBe(200);
        expect(await replay.json()).toMatchObject({ prompt_id: saved[0]?.commandId, state: 'queued', deduped: true });
        expect(await rows()).toEqual(saved);
      }
    }
  },
});
