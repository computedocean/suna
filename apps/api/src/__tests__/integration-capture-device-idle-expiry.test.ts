/**
 * A Capture device a person paired stops working 90 days after the last use
 * of its token (real PostgreSQL, fake clock). The boundary is the device's
 * own route, `POST /v1/capture/credentials`: a device calls it once per
 * credential lifetime (1 h) while it records or uploads, and each call is a
 * use. A computer IT enrolled with an enrollment token keeps working.
 *
 * The account stores to its own bucket with static keys, so the real issuer
 * answers without reaching any store.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { accountMemberships, accounts, captureDevices, captureTenants } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { createCaptureRouter } from '../capture/device-routes';
import { approveDeviceGrant, grantByUserCode, pollDeviceGrant, startDeviceGrant } from '../capture/devices';
import { StorageInputSchema, toStored } from '../capture/storage-config';
import { hashSecretKey, randomAlphanumeric } from '../shared/crypto';
import { db } from '../shared/db';

const DAY = 86_400_000;
const ACCOUNT = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const T0 = Date.now();
const app = createCaptureRouter();

const deviceToken = () => `kortix_cap_${randomAlphanumeric(40)}`;

async function addDevice(input: { token: string; enrollmentTokenId: string | null; userId: string | null; machine: string }) {
  const [row] = await db
    .insert(captureDevices)
    .values({
      accountId: ACCOUNT,
      userId: input.userId,
      machineKeySha256: input.machine,
      tokenHash: hashSecretKey(input.token),
      tokenIssuedAt: new Date(T0),
      enrollmentTokenId: input.enrollmentTokenId,
    })
    .returning({ deviceId: captureDevices.deviceId });
  return row!.deviceId;
}

async function device(deviceId: string) {
  const [row] = await db.select().from(captureDevices).where(eq(captureDevices.deviceId, deviceId));
  return row!;
}

async function credentials(token: string) {
  const res = await app.request('/credentials', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeAll(async () => {
  await db.execute(sql`insert into auth.users (id, email) values (${MEMBER}::uuid, ${`capture-idle-${MEMBER}@example.test`})`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'capture-idle-expiry' });
  await db.insert(accountMemberships).values({ userId: MEMBER, accountId: ACCOUNT });
  const storage = StorageInputSchema.parse({
    mode: 's3',
    endpoint: 'https://store.test',
    region: 'us-east-1',
    bucket: 'capture-idle-expiry',
    access_key_id: 'AKIAIDLEEXPIRYTEST',
    secret_access_key: 'idle-expiry-test-secret',
  });
  await db.insert(captureTenants).values({ accountId: ACCOUNT, enabled: true, storage: toStored(ACCOUNT, storage) });
});

afterEach(() => {
  setSystemTime();
});

afterAll(async () => {
  setSystemTime();
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id = ${MEMBER}::uuid`);
});

describe('a person-paired Capture device expires 90 days after its last use', () => {
  test('used 89 days ago: credentials are issued, and the request records the use', async () => {
    const token = deviceToken();
    const deviceId = await addDevice({ token, enrollmentTokenId: null, userId: MEMBER, machine: 'a'.repeat(64) });

    setSystemTime(new Date(T0 + 89 * DAY));
    const res = await credentials(token);
    expect(res.status).toBe(200);
    expect(res.body.device_id).toBe(deviceId);
    expect((await device(deviceId)).lastCredentialsAt?.getTime()).toBe(T0 + 89 * DAY);

    // Active use moves the window: 178 days after the sign-in, 89 after the last request.
    setSystemTime(new Date(T0 + 178 * DAY));
    expect((await credentials(token)).status).toBe(200);
    expect((await device(deviceId)).lastCredentialsAt?.getTime()).toBe(T0 + 178 * DAY);
  });

  test('used 91 days ago: 401 capture_device_unauthorized with reason device_token_expired, and the refusal records no use', async () => {
    const token = deviceToken();
    const deviceId = await addDevice({ token, enrollmentTokenId: null, userId: MEMBER, machine: 'b'.repeat(64) });

    setSystemTime(new Date(T0 + 91 * DAY));
    const res = await credentials(token);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: 'This device was not used for 90 days; sign in again',
      code: 'capture_device_unauthorized',
      reason: 'device_token_expired',
    });
    expect((await device(deviceId)).lastCredentialsAt).toBeNull();

    // A refused device asks again every 15 min: it stays refused.
    setSystemTime(new Date(T0 + 92 * DAY));
    expect((await credentials(token)).status).toBe(401);
  });

  test('an unknown token keeps its own refusal, without a reason', async () => {
    const res = await credentials(deviceToken());
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid or revoked device token; sign in again', code: 'capture_device_unauthorized' });
  });

  test('a computer IT enrolled with an enrollment token is not a sign-in: idle 200 days, it still gets credentials', async () => {
    const token = deviceToken();
    await addDevice({ token, enrollmentTokenId: crypto.randomUUID(), userId: null, machine: 'c'.repeat(64) });

    setSystemTime(new Date(T0 + 200 * DAY));
    expect((await credentials(token)).status).toBe(200);
  });

  test("a person's sign-in on a computer IT enrolled for them makes the token theirs: it expires 90 days after its last use", async () => {
    const machine = 'd'.repeat(64);
    const enrolledId = await addDevice({ token: deviceToken(), enrollmentTokenId: crypto.randomUUID(), userId: MEMBER, machine });

    const grant = await startDeviceGrant(machine, { hostname: 'idle-expiry-test' });
    const approved = await approveDeviceGrant((await grantByUserCode(grant.userCode))!, { accountId: ACCOUNT, userId: MEMBER });
    expect(approved?.deviceId).toBe(enrolledId);
    const polled = await pollDeviceGrant(grant.deviceCode);
    expect(polled.kind).toBe('token');
    const token = polled.kind === 'token' ? polled.token : '';
    expect((await device(enrolledId)).enrollmentTokenId).toBeNull();

    const signedInAt = (await device(enrolledId)).tokenIssuedAt!.getTime();
    setSystemTime(new Date(signedInAt + 91 * DAY));
    const res = await credentials(token);
    expect(res.status).toBe(401);
    expect(res.body.reason).toBe('device_token_expired');
  });
});
