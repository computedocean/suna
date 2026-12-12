import { afterAll, beforeAll, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
// eslint-disable-next-line kortix-api/layers -- Integration fixture sets only the assembled app's readiness signals.
import { markSchemaReady, markServicesBooted, markServingPathProven } from '../bootstrap';
import { config } from '../config';
import { operationRequest } from '../connectors/kortix-agent/kortix';
import { db } from '../shared/db';
import { operationById } from '../shared/operation-registry';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { localTestDatabaseUrl } from './helpers/integration-fixtures';

// Use the same assembled router as the matrix, which installs its local Git fixture first.
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application over HTTP.
const { app } = await import('../app');

const originalToken = config.SALES_RECONCILIATION_TOKEN;
const token = crypto.randomUUID();
const userId = crypto.randomUUID();
const email = `${userId}@example.test`;
const window = { from: '2000-01-01T00:00:00Z', to: '2000-01-01T00:00:01Z' };

beforeAll(async () => {
  localTestDatabaseUrl();
  config.SALES_RECONCILIATION_TOKEN = token;
  // Use the ordinary readiness signals without starting unrelated background services.
  markSchemaReady();
  markServicesBooted();
  markServingPathProven();
  // No workspace membership or billing mapping: enrichment only reads the local DB.
  await db.execute(sql`insert into auth.users (id, email, created_at, email_confirmed_at)
    values (${userId}::uuid, ${email}, '1999-12-31', ${window.from}::timestamptz)`);
});

afterAll(async () => {
  config.SALES_RECONCILIATION_TOKEN = originalToken;
  localTestDatabaseUrl();
  await db.execute(sql`delete from kortix.sales_event_outbox where event_id = ${`account.signup:${userId}`}`);
  await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
});

test('readiness and signup reconciliation with no Authorization header', async () => {
  const readiness = operationById('system.health.ready');
  const signups = operationById('system.confirmed_signups.list');
  if (!readiness || !signups) throw new Error('Missing system read operations');
  const readyRequest = operationRequest(readiness, {});
  const signupRequest = operationRequest(signups, window);
  expect(readyRequest.headers.has('authorization')).toBe(false);
  expect(signupRequest.headers.has('authorization')).toBe(false);
  const ready = await app.request(readyRequest);
  expect(ready.status).toBe(200);
  expect(await ready.json()).toEqual({ status: 'ok' });
  const denied = await app.request(signupRequest);
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual({ error: 'Unauthorized' });
});

registerAuthorizationMatrix('platform-system-read', {
  'system.health.ready': async (cell) => {
    for (const credential of [undefined, '']) {
      const response = await cell.request('system.health.ready', { credential });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });
    }
  },
  'system.confirmed_signups.list': async (cell) => {
    const operation = 'system.confirmed_signups.list';
    for (const credential of [undefined, '']) {
      const denied = await cell.request(operation, { credential, query: window });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toEqual({ error: 'Unauthorized' });
    }
    const available = await cell.request(operation, { credential: token, query: window });
    expect(available.status).toBe(200);
    expect(await available.json()).toEqual({
      events: [expect.objectContaining({ event_id: `account.signup:${userId}`, type: 'account.signup',
        data: expect.objectContaining({ user_id: userId, email, is_customer: null }) })],
      upper_watermark: window.to,
      next_cursor: null,
    });
  },
});
