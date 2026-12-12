import { afterAll, expect, mock } from 'bun:test';
import { config } from '../config';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const subscriptions = await import('../billing/services/subscriptions');
const calls: Array<{ operation: string; accountId: string; subscriptionId?: string }> = [];
const outputs: Record<string, object> = {
  'billing.subscription.cancel': { success: true, cancel_at: 1893456000, message: 'Subscription will cancel at end of billing period' },
  'billing.subscription.reactivate': { success: true, message: 'Subscription reactivated' },
};
mock.module('../billing/services/subscriptions', () => ({
  ...subscriptions,
  cancelSubscription: async (accountId: string, _feedback?: string, subscriptionId?: string) => {
    calls.push({ operation: 'billing.subscription.cancel', accountId, subscriptionId });
    return outputs['billing.subscription.cancel'];
  },
  reactivateSubscription: async (accountId: string, subscriptionId?: string) => {
    calls.push({ operation: 'billing.subscription.reactivate', accountId, subscriptionId });
    return outputs['billing.subscription.reactivate'];
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const previousBilling = config.KORTIX_BILLING_INTERNAL_ENABLED;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
afterAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = previousBilling; });
registerAuthorizationMatrix('billing-critical', Object.fromEntries(['billing.subscription.cancel', 'billing.subscription.reactivate'].map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request(operation, { body: { subscription_id: 'sub_synthetic' } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(calls).toHaveLength(before);
      return;
    }
    let ran = false;
    if (cell.sessionCaller) {
      const id = await cell.approvalId(response, operation);
      expect(calls).toHaveLength(before);
      expect((await cell.resolve(id, 'approve', cell.token)).status).toBe(403);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        ran = cell.decision === 'approve' && cell.role === 'owner';
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : ran
          ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        await cell.runHeldCall(id);
      }
    } else {
      ran = cell.caller === 'person' && cell.role === 'owner';
      expect(response.status).toBe(ran ? 200 : 403);
      if (ran) expect(await response.json()).toEqual(outputs[operation]);
    }
    expect(calls.slice(before)).toEqual(ran ? [{ operation, accountId: cell.accountId, subscriptionId: cell.sessionCaller ? 'sub_synthetic' : undefined }] : []);
  },
])));
