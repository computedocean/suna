import { expect, mock } from 'bun:test';
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only the cloud delivery of an approval resume is disabled.
// eslint-disable-next-line kortix-api/projects-surface -- The real HTTP metadata handler, storage and held execution remain in use.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
async function target(cell: AuthorizationMatrixCell) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project', labels: ['matrix-local'],
    metadata: { name: 'Local metadata fixture', preserved: 'keep' } });
  return sessionId;
}
const stored = (sessionId: string) => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));

registerAuthorizationMatrix('sessions-metadata', {
  'sessions.update': async cell => {
    const sessionId = await target(cell);
    const before = await stored(sessionId);
    const response = await cell.request('sessions.update', { params: { sessionId }, body: { name: 'Renamed local session', labels: ['matrix-local', 'verified'], metadata: { local_contract: 'verified' } } });
    let changed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'sessions.update' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'sessions.update');
      expect(await stored(sessionId)).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        changed = cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(changed ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
        if (changed) {
          const held = await cell.held(id);
          expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200, data: { session_id: sessionId, name: 'Renamed local session' } });
        }
      }
    } else {
      changed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(changed ? 200 : 403);
      const output = await response.json();
      if (changed) expect(output).toMatchObject({ session_id: sessionId, name: 'Renamed local session', labels: ['matrix-local', 'verified'] });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    const after = await stored(sessionId);
    if (!changed) expect(after).toEqual(before);
    else expect(after[0]).toMatchObject({ labels: ['matrix-local', 'verified'], metadata: { name: 'Local metadata fixture', preserved: 'keep', custom_name: 'Renamed local session', local_contract: 'verified' } });
  },
  'sessions.list': async cell => {
    const sessionId = await target(cell);
    const response = await cell.request('sessions.list', { query: { label: 'matrix-local' } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'sessions.list' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'sessions.list');
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'approve' ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
        if (cell.decision === 'approve') {
          const result = await cell.request('sessions.list', { query: { label: 'matrix-local' }, credential: cell.person });
          expect(result.status).toBe(200);
          expect(await result.json()).toEqual(expect.arrayContaining([expect.objectContaining({ session_id: sessionId, name: 'Local metadata fixture', labels: ['matrix-local'] })]));
        }
      }
    } else {
      const allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual(expect.arrayContaining([expect.objectContaining({ session_id: sessionId, name: 'Local metadata fixture', labels: ['matrix-local'] })]));
      else {
        const output = await response.json();
        expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      }
    }
  },
});
