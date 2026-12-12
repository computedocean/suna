import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Narrowing visibility changes only local rows. Approval wake-ups never run.
// eslint-disable-next-line kortix-api/projects-surface -- Disable external runtime delivery only.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-sharing', {
  'sessions.sharing.set': async (cell: AuthorizationMatrixCell) => {
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    const owner = cell.caller === 'service-account'
      ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
      : cell.userId;
    if (!owner) throw new Error('Missing local session owner');
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: owner, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
    else await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, sessionId));
    const stored = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const before = await stored();
    // Private mode never mounts a drive or asks a provider to change scope.
    const response = await cell.request('sessions.sharing.set', { params: { sessionId }, body: { mode: 'private' } });
    let changed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'sessions.sharing.set' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'sessions.sharing.set');
      expect(await stored()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        changed = cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(changed ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
        if (changed) {
          const held = await cell.held(id);
          // The bounded approval preview drops later fields of wide session
          // responses; persisted visibility below proves the actual mutation.
          expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200, data: { session_id: sessionId } });
        }
      }
    } else {
      changed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(changed ? 200 : 403);
      const output = await response.json();
      if (changed) expect(output).toMatchObject({ session_id: sessionId, visibility: 'private' });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    if (changed) expect((await stored())[0]).toMatchObject({ sessionId, visibility: 'private', createdBy: owner });
    else expect(await stored()).toEqual(before);
  },
});
