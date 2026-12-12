import { expect, mock } from 'bun:test';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const resolution = await import('../llm-gateway/resolution/resolve-candidates');
const calls: Array<{ userId: string; projectId: string; accountId: string; model: string }> = [];
// A valid fake resolution outcome with no candidate: no generation or model spend.
mock.module('../llm-gateway/resolution/resolve-candidates', () => ({ ...resolution, resolveCandidates: async (principal: { userId: string; accountId: string; projectId: string }, model: string) => {
  calls.push({ ...principal, model });
  return [];
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
registerAuthorizationMatrix('billing-playground', {
  'gateway.playground.run': async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request('gateway.playground.run', { body: { prompt: 'Synthetic local prompt', models: ['matrix/model'] } });
    const authorized = ['named-agent', 'child', 'cron'].includes(cell.caller) || (cell.caller !== 'service-account' && ['owner', 'manager'].includes(cell.role));
    let ran = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'gateway.playground.run' });
    } else if (cell.sessionCaller) {
      const id = await cell.approvalId(response, 'gateway.playground.run');
      expect(calls).toHaveLength(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        ran = authorized && cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : authorized
          ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    } else {
      expect(response.status).toBe(authorized ? 200 : 403);
      if (authorized) expect(await response.json()).toMatchObject({ results: [{ model: 'matrix/model', ok: false, error: 'No upstream configured for this model' }] });
      ran = authorized;
    }
    expect(calls.slice(before)).toEqual(ran ? [{ userId: cell.userId, projectId: cell.projectId, accountId: cell.accountId, model: 'matrix/model' }] : []);
  },
});
