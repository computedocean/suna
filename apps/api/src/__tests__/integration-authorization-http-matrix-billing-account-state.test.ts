import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('billing-account-state', Object.fromEntries(['billing.account_state.get', 'billing.account_state.minimal.get'].map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request(operation);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
      }
    } else {
      // Account state returns gating-only data when billing.read is absent.
      expect(response.status).toBe(200);
      const body = await response.json();
      const readsMoney = cell.caller !== 'service-account' && (cell.role !== 'none' || ['named-agent', 'child', 'cron'].includes(cell.caller));
      expect(body).toMatchObject({ has_active_subscription: false, subscription: { tier_key: 'none' }, can_manage_billing: cell.caller === 'person' && cell.role === 'owner' });
      if (readsMoney) expect(body.credits).toMatchObject({ total: 0 });
      else {
        expect(body.credits).toMatchObject({ hidden: { reason: expect.any(String) } });
        expect(Object.hasOwn(body.credits, 'total')).toBe(false);
      }
    }
  },
])));
