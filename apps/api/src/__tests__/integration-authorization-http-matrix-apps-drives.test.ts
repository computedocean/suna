import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensureProjectDrive } from '../drives/service';
import { installFakePlatinum, removeFakePlatinum, platinum } from './helpers/config-import';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real approval settlement persists its resume command. Only delivery is
// inert: this test must never wake a provider or run a session worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

const operations = ['drives.conflicts.list', 'drives.access.list', 'drives.versions.list'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  const writes = platinum.writes().length;
  const response = await cell.request(operation, { params: { driveId: drive.driveId }, ...(operation === 'drives.access.list' ? { query: { path: '/' } } : {}) });
  const member = cell.role !== 'none' && cell.caller !== 'service-account';
  const admin = cell.caller !== 'cron' && cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager' || (cell.sessionCaller && cell.caller !== 'my-kortix'));
  const allowed = member && (operation !== 'drives.versions.list' || admin);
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
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : !member ? 404 : 403);
    const body = await response.json();
    if (allowed) {
      if (operation === 'drives.conflicts.list') expect(body).toEqual({ conflicts: [] });
      if (operation === 'drives.versions.list') expect(body).toEqual({ versions: [] });
      if (operation === 'drives.access.list') expect(body).toMatchObject({ path: '/', access: admin ? 'manage' : 'none', grants: expect.any(Array) });
    } else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  expect(platinum.writes()).toHaveLength(writes);
}]));
registerAuthorizationMatrix('apps-drives', contracts, { metadata: { experimental: { shared_drives: false } } });
