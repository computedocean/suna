import { expect, mock } from 'bun:test';
import { accountTokens, projectSessions, sessionSandboxes, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Approved calls never deliver a sandbox resume.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-retention', {
  'sessions.delete': async cell => {
    const operation = 'sessions.delete';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'mykortix', status: 'stopped', visibility: 'project', metadata: { local_preserved: true } });
    else await db.update(projectSessions).set({ metadata: { local_preserved: true } }).where(eq(projectSessions.sessionId, sessionId));
    const row = async () => (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0];
    const tokens = () => db.select({ tokenId: accountTokens.tokenId, status: accountTokens.status, revokedAt: accountTokens.revokedAt })
      .from(accountTokens).where(eq(accountTokens.sessionId, sessionId));
    const before = await row();
    const tokensBefore = await tokens();
    const boxesBefore = await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    const response = await cell.request(operation, { params: { sessionId } });
    let allowed = false;
    let restoreUntil: string | null = null;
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
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok', outcome: { output_preview: expect.stringContaining('restore_until') } } : { state: 'cancelled' });
        if (allowed) restoreUntil = JSON.parse(String(held?.outcome?.output_preview)).data.restore_until;
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) {
        expect(output).toEqual({ ok: true, restore_until: expect.any(String) });
        restoreUntil = output.restore_until;
      }
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    if (allowed) {
      const saved = await row();
      expect(restoreUntil).toBe(new Date(Date.parse(String(saved?.metadata?.deletedAt)) + 30 * 86_400_000).toISOString());
      expect(structuredClone(saved)).toMatchObject({ status: 'stopped', updatedAt: before?.updatedAt, metadata: { local_preserved: true, deletedBy: actor, deletedAt: expect.any(String) } });
      expect((await tokens()).every(token => token.status === 'revoked')).toBe(true);
      if (cell.sessionCaller) {
        expect(tokensBefore.length).toBeGreaterThan(0);
        expect(await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId))).toEqual([
          expect.objectContaining({ sandboxId: boxesBefore[0]?.sandboxId, status: 'archived', externalId: null })]);
      }
      if (!cell.sessionCaller) {
        const replay = await cell.request(operation, { params: { sessionId } });
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual({ ok: true, restore_until: restoreUntil });
        expect(await row()).toEqual(saved);
      }
    } else {
      expect(await row()).toEqual(before);
      expect(await tokens()).toEqual(tokensBefore);
      expect(await db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId))).toEqual(boxesBefore);
    }
  },
});
