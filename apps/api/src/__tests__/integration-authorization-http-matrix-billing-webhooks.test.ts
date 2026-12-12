import { afterAll, expect, mock } from 'bun:test';
import Stripe from 'stripe';
import { creditAccounts, stripeWebhookEventsProcessed } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Stripe's SDK verifies signatures locally. This adapter cannot make API calls.
const stripe = new Stripe('sk_test_local_fixture');
const stripeAdapter = await import('../shared/stripe');
mock.module('../shared/stripe', () => ({ ...stripeAdapter, getStripe: () => ({ webhooks: stripe.webhooks }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const previous = { stripe: config.STRIPE_WEBHOOK_SECRET, revenuecat: config.REVENUECAT_WEBHOOK_SECRET };
const stripeSecret = `whsec_${crypto.randomUUID()}`;
const revenuecatSecret = `matrix_${crypto.randomUUID()}`;
config.STRIPE_WEBHOOK_SECRET = stripeSecret;
config.REVENUECAT_WEBHOOK_SECRET = revenuecatSecret;
afterAll(() => {
  config.STRIPE_WEBHOOK_SECRET = previous.stripe;
  config.REVENUECAT_WEBHOOK_SECRET = previous.revenuecat;
});

registerAuthorizationMatrix('billing-webhooks', {
  'billing.webhooks.stripe.receive': async (cell: AuthorizationMatrixCell) => {
    const eventId = `evt_${crypto.randomUUID()}`;
    const eventType = 'matrix.local.test';
    const rawBody = JSON.stringify({ id: eventId, type: eventType, data: { object: {} } });
    const stored = () => db.select({ type: stripeWebhookEventsProcessed.eventType }).from(stripeWebhookEventsProcessed).where(eq(stripeWebhookEventsProcessed.eventId, eventId));
    try {
      const missing = await cell.request('billing.webhooks.stripe.receive', { rawBody });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({ error: 'Missing stripe-signature header' });
      expect(await stored()).toEqual([]);
      const wrongSignature = stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret: `wrong_${crypto.randomUUID()}` });
      const refused = await cell.request('billing.webhooks.stripe.receive', { rawBody, headers: { 'stripe-signature': wrongSignature } });
      expect(refused.status).toBe(400);
      expect(await stored()).toEqual([]);
      const signature = stripe.webhooks.generateTestHeaderString({ payload: rawBody, secret: stripeSecret });
      const accepted = await cell.request('billing.webhooks.stripe.receive', { rawBody, headers: { 'stripe-signature': signature } });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ received: true, event_type: eventType });
      expect(await stored()).toEqual([{ type: eventType }]);
      const replay = await cell.request('billing.webhooks.stripe.receive', { rawBody, headers: { 'stripe-signature': signature } });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ received: true, event_type: eventType, deduped: true });
      expect(await stored()).toEqual([{ type: eventType }]);
    } finally { await db.delete(stripeWebhookEventsProcessed).where(eq(stripeWebhookEventsProcessed.eventId, eventId)); }
  },
  'billing.webhooks.revenuecat.receive': async (cell: AuthorizationMatrixCell) => {
    const eventId = crypto.randomUUID();
    const transaction = crypto.randomUUID();
    const dedupeId = `revenuecat:${eventId}`;
    await db.insert(creditAccounts).values({ accountId: cell.accountId, provider: 'revenuecat', revenuecatSubscriptionId: transaction, balance: '0' });
    const stored = () => db.select({ type: stripeWebhookEventsProcessed.eventType }).from(stripeWebhookEventsProcessed).where(eq(stripeWebhookEventsProcessed.eventId, dedupeId));
    const rawBody = JSON.stringify({ event: { id: eventId, type: 'TEST', app_user_id: cell.userId, original_transaction_id: transaction } });
    const headers = { 'content-type': 'application/json' };
    try {
      const refused = await cell.request('billing.webhooks.revenuecat.receive', { rawBody, headers });
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'Unauthorized' });
      expect(await stored()).toEqual([]);
      const accepted = await cell.request('billing.webhooks.revenuecat.receive', { rawBody, headers, credential: revenuecatSecret });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ received: true, event_type: 'TEST', account_id: cell.accountId });
      expect(await stored()).toEqual([{ type: 'TEST' }]);
      const replay = await cell.request('billing.webhooks.revenuecat.receive', { rawBody, headers, credential: revenuecatSecret });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ received: true, event_type: 'TEST', deduped: true });
      expect(await stored()).toEqual([{ type: 'TEST' }]);
      const [account] = await db.select({ balance: creditAccounts.balance, provider: creditAccounts.provider, transaction: creditAccounts.revenuecatSubscriptionId }).from(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
      expect(account).toMatchObject({ provider: 'revenuecat', transaction });
      expect(Number(account?.balance)).toBe(0);
    } finally {
      await db.delete(stripeWebhookEventsProcessed).where(eq(stripeWebhookEventsProcessed.eventId, dedupeId));
      await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
    }
  },
});
