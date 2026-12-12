import { afterAll, beforeAll, expect } from 'bun:test';
import { captureDeviceGrants, captureDevices, captureTenants } from '@kortix/db';
import { eq, inArray } from 'drizzle-orm';
import { captureStore } from '../capture/store';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const codes: string[] = [];
beforeAll(() => {
  // Approval can publish a policy to a configured store. Never run this fixture against one.
  expect(captureStore.configured).toBe(false);
});
afterAll(async () => {
  if (codes.length) await db.delete(captureDeviceGrants).where(inArray(captureDeviceGrants.userCode, codes));
});

const operations = ['capture.device.grants.get', 'capture.device.grants.approve', 'capture.device.grants.deny'];
registerAuthorizationMatrix('browser-capture-grant-decisions', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const { accountId, projectId, userId } = cell;
  const approve = operation === 'capture.device.grants.approve';
  const deny = operation === 'capture.device.grants.deny';
  const nonce = crypto.randomUUID();
  const code = `${nonce.slice(0, 4)}-${nonce.slice(4, 8)}`.toUpperCase();
  const machineKeySha256 = nonce.replaceAll('-', '').padEnd(64, '0');
  const name = 'Synthetic Capture computer';
  codes.push(code);
  await db.insert(captureTenants).values({ accountId, enabled: true }).onConflictDoNothing();
  // An inert stored marker: no real device-grant secret, device token, or credentials are minted.
  const [before] = await db.insert(captureDeviceGrants).values({ userCode: code, deviceCodeHash: nonce, machineKeySha256,
    deviceInfo: { computer_name: name, os: 'linux' }, expiresAt: new Date(Date.now() + 15 * 60_000),
  }).returning();
  if (!before) throw new Error('Missing fixture Capture grant');
  const storedGrant = () => db.select().from(captureDeviceGrants).where(eq(captureDeviceGrants.grantId, before.grantId));
  const storedDevice = () => db.select({ id: captureDevices.deviceId, userId: captureDevices.userId, accountId: captureDevices.accountId,
    tokenHash: captureDevices.tokenHash, lastCredentialsAt: captureDevices.lastCredentialsAt,
  }).from(captureDevices).where(eq(captureDevices.machineKeySha256, machineKeySha256));
  const input = { params: { user_code: code }, ...(approve ? { body: { account_id: accountId } } : {}) };
  if (cell.caller !== 'person') {
    const response = await cell.request(operation, input);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject(cell.sessionCaller
      ? { code: 'credential_fence_refused', check: 'person-route' }
      : { code: 'capture_not_a_person' });
    expect(await storedGrant()).toEqual([before]);
    expect(await storedDevice()).toEqual([]);
    return;
  }
  const browser = cell.browserSession;
  if (!browser) throw new Error('Expected real local browser authentication');
  const response = await cell.request(operation, { ...input, credential: browser.token });
  const body = await response.json();
  if (approve && cell.role === 'none') {
    expect(response.status).toBe(404);
    expect(body).toMatchObject({ code: 'capture_not_found' });
    expect(await storedGrant()).toEqual([before]);
    expect(await storedDevice()).toEqual([]);
    return;
  }
  expect(response.status).toBe(200);
  expect(body).toMatchObject({ user_code: code, status: approve ? 'approved' : deny ? 'denied' : 'pending', device: { name, os: 'linux' },
    account_id: approve ? accountId : null, device_id: approve ? expect.any(String) : null,
  });
  expect(body).not.toHaveProperty('token');
  expect(body).not.toHaveProperty('device_code');
  if (approve) {
    expect(await storedGrant()).toEqual([{ ...before, status: 'approved', accountId, userId, workspaceId: projectId, deviceId: body.device_id }]);
    expect(await storedDevice()).toEqual([{ id: body.device_id, userId, accountId, tokenHash: null, lastCredentialsAt: null }]);
  } else {
    expect(await storedGrant()).toEqual([{ ...before, status: deny ? 'denied' : 'pending' }]);
    expect(await storedDevice()).toEqual([]);
    if (!deny) expect(body.accounts).toEqual(cell.role === 'none' ? [] : [{ account_id: accountId, name: expect.any(String) }]);
  }
}])), { browserAuth: true });
