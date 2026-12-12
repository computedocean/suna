import { expect, mock } from 'bun:test';
import { connectorCalls, projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// A real local approval projection; never dispatch an external runtime resume.
// eslint-disable-next-line kortix-api/projects-surface -- Only external runtime delivery is disabled.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('sessions-audit', {
  'sessions.audit.list': async (cell: AuthorizationMatrixCell) => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
    const executionId = crypto.randomUUID();
    await db.insert(connectorCalls).values({ executionId, accountId: cell.accountId, projectId: cell.projectId, sessionId,
      actionPath: 'synthetic.pending', actingUserId: cell.userId, status: 'pending_approval', risk: 'write',
      resultSummary: { summary: 'Synthetic local pending action' }, expiresAt: new Date(Date.now() + 86_400_000) });
    const before = await db.select().from(connectorCalls).where(eq(connectorCalls.executionId, executionId));
    const expected = { session_id: sessionId, agent: 'mykortix', audit_access: false, count: 1, events: [], next_cursor: null,
      actions: [expect.objectContaining({ execution_id: executionId, action: 'synthetic.pending', status: 'pending_approval',
        risk: 'write', acted_by: cell.userId, result_summary: { summary: 'Synthetic local pending action' }, resolved_at: null,
        can_resolve: cell.caller === 'person' && cell.role !== 'none', approval_url: expect.any(String) })] };
    const response = await cell.request('sessions.audit.list', { params: { sessionId }, query: { include_events: 'false' } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'sessions.audit.list' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'sessions.audit.list');
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'approve') {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
          const held = await cell.held(id);
          expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
          const verified = await cell.request('sessions.audit.list', { params: { sessionId }, query: { include_events: 'false' }, credential: cell.person });
          expect(verified.status).toBe(200);
          expect(await verified.json()).toMatchObject({ ...expected, actions: [expect.objectContaining({
            execution_id: executionId, action: 'synthetic.pending', status: 'pending_approval', can_resolve: true,
          })] });
        } else expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      }
    } else {
      const allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) expect(output).toMatchObject(expected);
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    expect(await db.select().from(connectorCalls).where(eq(connectorCalls.executionId, executionId))).toEqual(before);
  },
});
