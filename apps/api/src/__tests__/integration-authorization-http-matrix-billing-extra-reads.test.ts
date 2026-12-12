import { afterAll, expect, mock } from 'bun:test';
import { config } from '../config';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const subscriptions = await import('../billing/services/subscriptions');
const calls: string[] = [];
const checkout = { session_id: 'cs_synthetic', amount_total: 1000, amount_subtotal: 1000, amount_discount: 0, amount_tax: 0, currency: 'usd', coupon_id: null, coupon_name: null, promotion_code: null, balance_transaction_id: null, status: 'complete', payment_status: 'paid' };
mock.module('../billing/services/subscriptions', () => ({ ...subscriptions, getCheckoutSessionDetails: async (accountId: string, sessionId: string) => {
  expect(sessionId).toBe('cs_synthetic');
  calls.push(accountId);
  return checkout;
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const previousBilling = config.KORTIX_BILLING_INTERNAL_ENABLED;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
afterAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = previousBilling; });
registerAuthorizationMatrix('billing-extra-reads', {
  'billing.checkout_sessions.get': async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request('billing.checkout_sessions.get', { params: { sessionId: 'cs_synthetic' } });
    const allowed = !cell.sessionCaller;
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toEqual(checkout);
    else expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'billing.checkout_sessions.get' });
    expect(calls.slice(before)).toEqual(allowed ? [cell.accountId] : []);
  },
  'billing.tier_configurations.list': async (cell: AuthorizationMatrixCell) => {
    const operation = 'billing.tier_configurations.list';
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
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ min_monthly_usd: 50, max_monthly_usd: 10000, tiers: expect.arrayContaining([expect.objectContaining({ name: 'credits_50', monthly_price: 50, monthly_credits: 50 })]) });
    }
  },
});
