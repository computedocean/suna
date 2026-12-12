import { expect } from 'bun:test';
import { gatewayRequestLogs, projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
registerAuthorizationMatrix('billing-details', {
  'gateway.logs.get': async (cell: AuthorizationMatrixCell) => {
    const [log] = await db.insert(gatewayRequestLogs).values({ requestId: crypto.randomUUID(), accountId: cell.accountId, projectId: cell.projectId, actorUserId: cell.userId, requestedModel: 'matrix/model', resolvedModel: 'matrix/model', provider: 'matrix', status: 200, ok: true, request: { messages: [] }, response: { fixture: true }, billingMode: 'none' }).returning({ id: gatewayRequestLogs.logId });
    if (!log) throw new Error('Missing local log');
    try {
      const response = await cell.request('gateway.logs.get', { params: { logId: log.id } });
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'gateway.logs.get' });
      } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
        const id = await cell.approvalId(response, 'gateway.logs.get');
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
        }
      } else {
        const allowed = cell.role !== 'none' && cell.caller !== 'service-account';
        expect(response.status).toBe(allowed ? 200 : cell.caller === 'service-account' ? 404 : 403);
        if (allowed) expect(await response.json()).toMatchObject({ log_id: log.id, requested_model: 'matrix/model', ok: true, request: { messages: [] }, response: { fixture: true } });
      }
    } finally { await db.delete(gatewayRequestLogs).where(eq(gatewayRequestLogs.logId, log.id)); }
  },
  'usage.session_costs.get': async (cell: AuthorizationMatrixCell) => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: cell.userId, status: 'stopped' });
    try {
      const response = await cell.request('usage.session_costs.get', { params: { sessionId } });
      const allowed = cell.caller === 'person' && cell.role !== 'none';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toMatchObject({ session_id: sessionId, owner_id: cell.userId, total_cost: 0, request_count: 0, ledger_entries: [], model_usage: [] });
      else if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'usage.session_costs.get' });
    } finally { await db.delete(projectSessions).where(eq(projectSessions.sessionId, sessionId)); }
  },
});
