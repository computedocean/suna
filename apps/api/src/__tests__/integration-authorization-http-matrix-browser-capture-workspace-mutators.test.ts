import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { captureDevices, captureTenants, jobQueue, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
// Persist the real resume command, but never deliver it to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

// Returning device metadata must not look up a deployed update feed.
const previousManifest = config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL;
beforeAll(() => { config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL = ''; });
afterAll(() => { config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL = previousManifest; });

const operations = ['capture.update', 'capture.devices.link'];
registerAuthorizationMatrix('browser-capture-workspace-mutators', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const { accountId, sessionId, userId } = cell;
  const toggle = operation === 'capture.update';
  const deviceId = crypto.randomUUID();
  const marker = crypto.randomUUID();
  const updateBefore = new Date('2026-01-01T00:00:00Z');
  const settings = { enabled: true, updatedAt: updateBefore, updatedBy: null };
  await db.insert(captureTenants).values({ accountId, ...settings }).onConflictDoUpdate({ target: captureTenants.accountId, set: settings });
  await db.insert(captureDevices).values({ accountId, deviceId, userId, name: 'Local linked device', machineKeySha256: deviceId, tokenHash: marker, updatedAt: updateBefore });
  const read = async () => ({
    tenant: await db.select().from(captureTenants).where(eq(captureTenants.accountId, accountId)),
    device: await db.select().from(captureDevices).where(eq(captureDevices.deviceId, deviceId)),
  });
  const before = await read();
  const credential = cell.caller === 'person' ? cell.browserSession?.token : undefined;
  if (cell.caller === 'person' && !credential) throw new Error('Expected local browser authentication');
  const input = toggle ? { body: { enabled: false } } : { params: { deviceId }, body: { user_id: null } };
  const response = await cell.request(operation, { ...input, credential });
  const noHuman = cell.caller === 'cron' || cell.caller === 'service-account';
  const canManage = !noHuman && cell.role !== 'none'
    && (cell.role === 'owner' || cell.caller === 'named-agent' || cell.caller === 'child');
  const allowed = canManage && (toggle || !cell.sessionCaller);
  let changed = false;
  if (toggle && cell.sessionCaller) {
    if (cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(await read()).toEqual(before);
      // A default Ask stays held; only explicit approval/decline exercises the replayer.
      if (cell.policy !== 'allow') {
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          changed = allowed && cell.decision === 'approve';
          const settled = await cell.held(id);
          if (changed) {
            expect(settled).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
            const preview = settled?.outcome?.output_preview;
            if (typeof preview !== 'string') throw new Error('Missing approval replay preview');
            expect(JSON.parse(preview)).toMatchObject({ status: 200, data: { account_id: accountId, enabled: false, can_manage: true } });
          } else expect(settled).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
            : { state: 'error', outcome: { message: expect.stringContaining(noHuman ? 'answered HTTP 404' : 'answered HTTP 403') } });
          expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
            .toEqual(cell.decision === 'approve' ? [{ sessionId, status: 'queued', attempts: 0 }] : []);
        }
      }
    }
  } else {
    const expected = allowed ? 200 : toggle && cell.caller === 'service-account' ? 404 : 403;
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(expected);
    const body = await response.json();
    if (allowed) {
      changed = true;
      expect(body).toMatchObject(toggle ? { account_id: accountId, enabled: false, can_manage: true }
        : { device_id: deviceId, user_id: null });
      expect(JSON.stringify(body)).not.toContain(marker);
    } else if (!toggle && cell.sessionCaller) expect(body).toMatchObject({ code: 'operation_not_for_agents', operation });
    else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  const after = await read();
  expect(after.tenant).toEqual(changed && toggle ? [{ ...before.tenant[0], enabled: false, updatedAt: expect.any(Date), updatedBy: userId }] : before.tenant);
  expect(after.device).toEqual(changed && !toggle ? [{ ...before.device[0], userId: null, updatedAt: expect.any(Date) }] : before.device);
  if (changed) expect((toggle ? after.tenant[0] : after.device[0]).updatedAt.getTime()).toBeGreaterThan(updateBefore.getTime());
  expect(await db.select().from(jobQueue).where(eq(jobQueue.queue, 'capture.link'))).toEqual([]);
}])), { browserAuth: true });
