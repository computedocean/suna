import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Approved restores persist only; no runtime resume is delivered.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-restore', {
  'sessions.restore': async cell => {
    const operation = 'sessions.restore';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    const metadata = { deletedAt: new Date().toISOString(), deletedBy: actor, local_preserved: true };
    const agentName = cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent';
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName, status: 'stopped', visibility: 'project', metadata });
    else await db.update(projectSessions).set({ agentName, metadata }).where(eq(projectSessions.sessionId, sessionId));
    const row = async () => (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0];
    const before = await row();
    const response = await cell.request(operation, { params: { sessionId } });
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await row()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(allowed ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"ok":true') } } : { state: 'cancelled' });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) expect(output).toEqual({ ok: true });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    if (allowed) {
      const saved = await row();
      expect(structuredClone(saved)).toMatchObject({ status: 'stopped', metadata: { local_preserved: true, restoredAt: expect.any(String) } });
      expect(saved?.metadata).not.toHaveProperty('deletedAt');
      expect(saved?.metadata).not.toHaveProperty('deletedBy');
      const replay = await cell.request(operation, { params: { sessionId },
        ...(cell.sessionCaller && cell.policy === 'ask-approve' ? { credential: cell.person } : {}) });
      expect(replay.status).toBe(409);
      expect(await replay.json()).toEqual({ error: 'This session is not deleted', code: 'session_not_deleted' });
      expect(await row()).toEqual(saved);
    } else expect(await row()).toEqual(before);
  },
});
