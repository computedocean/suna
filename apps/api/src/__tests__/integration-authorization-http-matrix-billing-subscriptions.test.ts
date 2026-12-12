import { afterAll, expect, mock } from 'bun:test';
import { config } from '../config';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Replace only money/email adapters; HTTP authentication and IAM remain real.
const subscriptions = await import('../billing/services/subscriptions');
const calls: Array<{ operation: string; accountId: string; input: unknown }> = [];
const outputs: Record<string, object> = {
  'billing.plan.set': { status: 'unchanged', change: 'none', monthly_usd: 50 },
  'billing.plan.preview': { change: 'checkout', monthly_usd: 50, current_monthly_usd: null, due_now_usd: 50, credits_now: 5000, effective_at: null },
  'billing.trial.start': { status: 'unavailable' },
  'billing.portal_sessions.create': { portal_url: 'https://example.test/portal' },
  'billing.subscription.sync': { success: true, message: 'Subscription synced' },
  'billing.enterprise_offer.checkout': { checkout_url: 'https://example.test/checkout', contract_id: crypto.randomUUID() },
};
const record = (operation: string, accountId: string, input: unknown) => {
  calls.push({ operation, accountId, input });
  return outputs[operation];
};
mock.module('../billing/services/subscriptions', () => ({
  ...subscriptions,
  setPlan: async (input: { accountId: string }) => record('billing.plan.set', input.accountId, input),
  previewPlan: async (input: { accountId: string }) => record('billing.plan.preview', input.accountId, input),
  startSignupTrial: async (input: { accountId: string }) => record('billing.trial.start', input.accountId, input),
  createPortalSession: async (accountId: string, returnUrl: string) => record('billing.portal_sessions.create', accountId, { returnUrl }),
  syncSubscription: async (accountId: string) => record('billing.subscription.sync', accountId, null),
}));
const enterprise = await import('../billing/services/enterprise-contracts');
mock.module('../billing/services/enterprise-contracts', () => ({
  ...enterprise,
  createOfferCheckout: async (input: { accountId: string }) => record('billing.enterprise_offer.checkout', input.accountId, input),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const previousBilling = config.KORTIX_BILLING_INTERNAL_ENABLED;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
afterAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = previousBilling; });

const targets: Record<string, object> = {
  'billing.plan.set': { monthly_usd: 50, success_url: 'https://example.test/success', cancel_url: 'https://example.test/cancel' },
  'billing.plan.preview': { monthly_usd: 50 },
  'billing.trial.start': { success_url: 'https://example.test/success', cancel_url: 'https://example.test/cancel' },
  'billing.portal_sessions.create': { return_url: 'https://example.test/billing' },
  'billing.subscription.sync': {},
  'billing.enterprise_offer.checkout': { success_url: 'https://example.test/success', cancel_url: 'https://example.test/cancel' },
};

registerAuthorizationMatrix('billing-subscriptions', Object.fromEntries(Object.entries(targets).map(([operation, body]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request(operation, { body });
    const allowed = cell.caller === 'person' && cell.role === 'owner';
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    const checkoutInput = { accountId: cell.accountId, email: '', successUrl: 'https://example.test/success', cancelUrl: 'https://example.test/cancel' };
    const inputs: Record<string, unknown> = {
      'billing.plan.set': { ...checkoutInput, monthlyUsd: 50, locale: undefined },
      'billing.plan.preview': { accountId: cell.accountId, monthlyUsd: 50 },
      'billing.trial.start': { ...checkoutInput, userId: cell.userId, locale: undefined },
      'billing.portal_sessions.create': { returnUrl: 'https://example.test/billing' },
      'billing.subscription.sync': null,
      'billing.enterprise_offer.checkout': checkoutInput,
    };
    expect(calls.slice(before)).toEqual(allowed ? [{ operation, accountId: cell.accountId, input: inputs[operation] }] : []);
    if (allowed) expect(await response.json()).toEqual(outputs[operation]);
    else if (cell.sessionCaller) expect(JSON.stringify(await response.json())).toContain('agent_human_only_action');
  },
])));
