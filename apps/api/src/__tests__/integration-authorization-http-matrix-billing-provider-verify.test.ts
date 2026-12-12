import { expect, mock } from 'bun:test';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const verification = await import('../llm-gateway/provider-verify');
const calls: Array<{ userId: string; projectId: string; accountId: string; provider: string }> = [];
mock.module('../llm-gateway/provider-verify', () => ({ ...verification, verifyProviderConnection: async (principal: { userId: string; projectId: string; accountId: string }, provider: string) => {
  calls.push({ ...principal, provider });
  return { status: 'verified', message: 'Local adapter accepted the synthetic provider' };
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
registerAuthorizationMatrix('billing-provider-verify', {
  'gateway.providers.verify': async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request('gateway.providers.verify', { params: { providerId: 'matrix' } });
    let ran = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'gateway.providers.verify' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'gateway.providers.verify');
      expect(calls).toHaveLength(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const authorized = cell.caller !== 'my-kortix' || ['owner', 'manager'].includes(cell.role);
        ran = cell.decision === 'approve' && authorized;
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : authorized
          ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    } else {
      ran = cell.caller !== 'service-account' && cell.role !== 'none' && (['named-agent', 'child', 'cron'].includes(cell.caller) || ['owner', 'manager'].includes(cell.role));
      expect(response.status).toBe(ran ? 200 : 403);
      if (ran) expect(await response.json()).toMatchObject({ status: 'verified', checked_at: expect.any(String), message: 'Local adapter accepted the synthetic provider' });
    }
    const expectedUser = cell.caller === 'service-account' ? expect.any(String) : cell.userId;
    expect(calls.slice(before)).toEqual(ran ? [{ userId: expectedUser, projectId: cell.projectId, accountId: cell.accountId, provider: 'matrix' }] : []);
  },
});
