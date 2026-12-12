import { afterAll, expect, mock } from 'bun:test';
import { creditAccounts, creditPurchases } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real purchase handler inserts only a pending local purchase; no Stripe client exists.
const stripe = await import('../shared/stripe');
mock.module('../shared/stripe', () => ({ ...stripe, getStripe: () => ({}) }));
const billing = await import('../billing/services/billing-cache');
const resolveAccountBilling = billing.resolveAccountBilling;
mock.module('../billing/services/billing-cache', () => ({ ...billing, resolveAccountBilling: async (accountId: string) => {
  const resolved = await resolveAccountBilling(accountId);
  return { ...resolved, entitlements: { ...resolved.entitlements, canPurchaseCredits: true } };
} }));
const subscriptions = await import('../billing/services/subscriptions');
const customers: string[] = [];
mock.module('../billing/services/subscriptions', () => ({ ...subscriptions, getOrCreateStripeCustomer: async (accountId: string) => { customers.push(accountId); return 'cus_synthetic'; } }));
const checkouts = await import('../billing/services/hosted-checkout');
const purchases: string[] = [];
mock.module('../billing/services/hosted-checkout', () => ({ ...checkouts, createHostedCheckout: async (_stripe: unknown, input: { metadata?: { account_id?: string }; mode?: string }) => {
  expect(input.mode).toBe('payment');
  purchases.push(input.metadata?.account_id ?? 'missing');
  return { url: 'https://example.test/checkout' };
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const previousBilling = config.KORTIX_BILLING_INTERNAL_ENABLED;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
afterAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = previousBilling; });

registerAuthorizationMatrix('billing-payments', {
  'billing.credits.purchase': async (cell: AuthorizationMatrixCell) => {
    const before = purchases.length;
    const customerBefore = customers.length;
    try {
      const response = await cell.request('billing.credits.purchase', { body: { amount: 10, success_url: 'https://example.test/success', cancel_url: 'https://example.test/cancel' } });
      const allowed = cell.caller === 'person' && cell.role === 'owner';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual({ checkout_url: 'https://example.test/checkout' });
      expect(purchases.slice(before)).toEqual(allowed ? [cell.accountId] : []);
      expect(customers.slice(customerBefore)).toEqual(allowed ? [cell.accountId] : []);
      expect(await db.select({ amount: creditPurchases.amountDollars, status: creditPurchases.status }).from(creditPurchases).where(eq(creditPurchases.accountId, cell.accountId))).toEqual(allowed ? [{ amount: '10.00', status: 'pending' }] : []);
    } finally { await db.delete(creditPurchases).where(eq(creditPurchases.accountId, cell.accountId)); }
  },
  'billing.auto_topup.configure': async (cell: AuthorizationMatrixCell) => {
    await db.insert(creditAccounts).values({ accountId: cell.accountId, autoTopupEnabled: true });
    try {
      // Turning auto-topup off is a valid billing write and can never charge.
      const response = await cell.request('billing.auto_topup.configure', { body: { enabled: false, threshold: 1, amount: 5 } });
      const allowed = cell.caller === 'person' && cell.role === 'owner';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual({ success: true });
      expect((await db.select({ enabled: creditAccounts.autoTopupEnabled }).from(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId)))[0]).toEqual({ enabled: !allowed });
    } finally { await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId)); }
  },
});
