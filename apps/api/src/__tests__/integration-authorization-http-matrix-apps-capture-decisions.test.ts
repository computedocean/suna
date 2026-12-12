import { afterAll, beforeAll, expect } from 'bun:test';
import { captureDevices, captureEnrollments, captureEnrollmentTokens, captureTenants, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Keep device version rendering offline and use only stored, inert fixture markers.
const previousManifest = config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL;
beforeAll(() => { config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL = ''; });
afterAll(() => { config.KORTIX_CAPTURE_UPDATE_MANIFEST_URL = previousManifest; });

const operations = ['capture.devices.revoke', 'capture.enrollment_tokens.delete', 'capture.enrollments.approve', 'capture.enrollments.deny'];
registerAuthorizationMatrix('apps-capture-decisions', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const { accountId, userId } = cell;
  const deviceId = crypto.randomUUID();
  const tokenId = crypto.randomUUID();
  const enrollmentId = crypto.randomUUID();
  const marker = crypto.randomUUID();
  const isDevice = operation === 'capture.devices.revoke';
  const isToken = operation === 'capture.enrollment_tokens.delete';
  const isApprove = operation === 'capture.enrollments.approve';
  const targetStatus = isApprove ? 'approved' : 'denied';
  await db.insert(captureTenants).values({ accountId, enabled: true }).onConflictDoNothing();
  if (!isDevice) {
    await db.insert(captureEnrollmentTokens).values({ accountId, tokenId, name: 'Local rollout', createdBy: userId, tokenHash: crypto.randomUUID(), tokenPrefix: 'local-token', requireApproval: true });
  }
  if (!isApprove) {
    await db.insert(captureDevices).values({ accountId, deviceId, userId, name: 'Local device', machineKeySha256: deviceId, tokenHash: marker, enrollmentTokenId: isDevice ? null : tokenId });
  }
  if (!isDevice && !isToken) {
    // Approval has no device to revive or move. Denial exercises revocation of a stored device marker.
    await db.insert(captureEnrollments).values({ accountId, tokenId, enrollmentId, machineKeySha256: isApprove ? enrollmentId : deviceId, principal: 'fixture@example.test', status: isApprove ? 'pending' : 'enrolled', deviceId: isApprove ? null : deviceId });
  }
  const readDevice = () => db.select({ revokedAt: captureDevices.revokedAt, revokedBy: captureDevices.revokedBy, marker: captureDevices.tokenHash }).from(captureDevices).where(eq(captureDevices.deviceId, deviceId));
  const readToken = () => db.select({ revokedAt: captureEnrollmentTokens.revokedAt, revokedBy: captureEnrollmentTokens.revokedBy }).from(captureEnrollmentTokens).where(eq(captureEnrollmentTokens.tokenId, tokenId));
  const readEnrollment = () => db.select({ status: captureEnrollments.status, decidedBy: captureEnrollments.decidedBy, userId: captureEnrollments.userId, deviceId: captureEnrollments.deviceId }).from(captureEnrollments).where(eq(captureEnrollments.enrollmentId, enrollmentId));
  const readAccountDevices = () => db.select().from(captureDevices).where(eq(captureDevices.accountId, accountId)).orderBy(captureDevices.deviceId);
  const read = async () => ({ device: await readDevice(), token: await readToken(), enrollment: await readEnrollment(), accountDevices: await readAccountDevices() });
  const before = await read();
  const input: Parameters<typeof cell.request>[1] = isDevice ? { params: { deviceId } } : isToken ? { params: { tokenId } }
    : isApprove ? { params: { enrollmentId }, body: { user_id: userId } } : { params: { enrollmentId } };
  const response = await cell.request(operation, input);
  const noHuman = cell.caller === 'cron' || cell.caller === 'service-account';
  const governed = cell.sessionCaller && cell.caller !== 'my-kortix';
  const allowed = !noHuman && cell.role !== 'none' && (isDevice || governed || cell.role === 'owner');
  const status = noHuman ? 403 : cell.role === 'none' ? governed ? 404 : 403 : allowed ? 200 : 403;
  let changed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy === 'allow') {
    // Capture administration writes ask by default even without an explicit ask rule.
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await read()).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      changed = cell.decision === 'approve' && allowed;
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : changed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${status}`) } });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(status);
    const body = await response.json();
    if (allowed) {
      changed = true;
      if (isDevice) expect(body).toMatchObject({ device_id: deviceId, user_id: userId, revoked_at: expect.any(String) });
      else if (isToken) expect(body).toMatchObject({ token_id: tokenId, state: 'revoked', revoked_at: expect.any(String) });
      else expect(body).toMatchObject({ enrollment_id: enrollmentId, status: targetStatus, decided_by: userId, device_id: isApprove ? null : deviceId });
      expect(JSON.stringify(body)).not.toContain(marker);
    } else if (noHuman) expect(body).toMatchObject({ code: 'capture_no_human' });
    else if (cell.role !== 'none') expect(body).toMatchObject({ code: 'capture_forbidden' });
    else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  if (!changed) expect(await read()).toEqual(before);
  else {
    // Approval records a decision; no new device or credential may appear under any ID.
    if (isApprove) expect(await readAccountDevices()).toEqual(before.accountDevices);
    expect(await readDevice()).toEqual(isDevice || !isToken && !isApprove ? [{ revokedAt: expect.any(Date), revokedBy: userId, marker: null }] : before.device);
    expect(await readToken()).toEqual(isToken ? [{ revokedAt: expect.any(Date), revokedBy: userId }] : before.token);
    expect(await readEnrollment()).toEqual(isDevice || isToken ? before.enrollment
      : [{ status: targetStatus, decidedBy: userId, userId: isApprove ? userId : null, deviceId: isApprove ? null : deviceId }]);
  }
}])));
