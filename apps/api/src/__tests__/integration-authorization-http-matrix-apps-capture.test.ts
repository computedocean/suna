import { expect, mock } from 'bun:test';
import { captureTenants, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real approval settlement persists its resume command. Only delivery is
// inert: this test must never wake a provider or run a session worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

// Real Capture SQL reads, an enabled synthetic account and no recordings.
// A cron/standalone service account has no human timeline. No object storage,
// device polling, credential issuance or retention worker runs in this shard.
const reads: Record<string, (cell: AuthorizationMatrixCell) => object> = {
  'capture.get': cell => ({ account_id: cell.accountId, enabled: true }),
  'capture.policy.get': () => ({ policy: expect.any(Object), updated_by: null }),
  'capture.days.list': cell => ({ user_id: cell.userId, tz: 'UTC', days: [] }),
  'capture.search': cell => ({ user_id: cell.userId, q: 'fixture', hits: [] }),
  'capture.timeline.get': cell => ({ user_id: cell.userId, runs: [], chunks: [], displays: [] }),
  'capture.timeline.items.list': cell => ({ user_id: cell.userId, frames: [], actions: [], audio: [] }),
  'capture.me.search': cell => ({ user_id: cell.userId, q: 'fixture', hits: [] }),
  'capture.me.timeline.get': cell => ({ user_id: cell.userId, runs: [], chunks: [] }),
};
const contracts = Object.fromEntries(Object.entries(reads).map(([operation, output]) => [operation, async (cell: AuthorizationMatrixCell) => {
  await db.insert(captureTenants).values({ accountId: cell.accountId, enabled: true }).onConflictDoNothing();
  const query = operation.includes('search') ? { q: 'fixture', day: '2026-01-01' } : operation.includes('timeline') ? { day: '2026-01-01' } : {};
  const response = await cell.request(operation, { query });
  const noHuman = cell.caller === 'cron' || cell.caller === 'service-account';
  const allowed = !noHuman && cell.role !== 'none';
  const governed = cell.sessionCaller && cell.caller !== 'my-kortix';
  const status = noHuman ? operation === 'capture.get' ? 404 : 403 : cell.role === 'none' ? governed || operation.startsWith('capture.me.') ? 404 : 403 : 200;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, source: sessionLifecycleCommands.source, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, source: 'system:approval-resume', status: 'queued', attempts: 0 }] : []);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${status}`) } });
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(status);
    const body = await response.json();
    if (allowed) expect(body).toMatchObject(output(cell));
    else if (cell.role === 'none' && cell.caller !== 'service-account') expect(body.message ?? body.error).toEqual(expect.any(String));
    else expect(body).toMatchObject({ code: operation === 'capture.get' ? 'capture_not_found' : 'capture_no_human' });
  }
  expect((await db.select({ enabled: captureTenants.enabled }).from(captureTenants).where(eq(captureTenants.accountId, cell.accountId)))[0]).toEqual({ enabled: true });
}]));
registerAuthorizationMatrix('apps-capture', contracts);
