import { afterAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { accountTokens, cliDeviceGrants } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../shared/db';
import { verifySecretKey } from '../shared/crypto';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const codes: string[] = [];
afterAll(async () => {
  await db.delete(cliDeviceGrants).where(inArray(cliDeviceGrants.userCode, codes));
});
const rows = (code: string) => db.select().from(cliDeviceGrants).where(eq(cliDeviceGrants.userCode, code));
// Supply an independent synthetic client address to the local app for each grant.
// This models separate CLI clients without making any network requests.
const headers = () => ({ 'x-real-ip': crypto.randomUUID() });

async function start(cell: AuthorizationMatrixCell, client: ReturnType<typeof headers>) {
  const before = Date.now();
  const response = await cell.request('cli.device.start', { headers: client });
  const after = Date.now();
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const { device_code: deviceCode, user_code: code, expires_in: expiresIn, interval, verification_uri: verificationUri } = await response.json();
  if (typeof code !== 'string' || typeof deviceCode !== 'string') throw new Error('Expected both CLI grant codes');
  codes.push(code);
  expect(/^[A-F0-9]{16}$/.test(code)).toBe(true);
  expect(/^[a-f0-9]{64}$/.test(deviceCode)).toBe(true);
  expect({ expiresIn, interval, path: new URL(verificationUri).pathname }).toEqual({ expiresIn: 600, interval: 5, path: '/cli/authorize' });
  const [grant] = await rows(code);
  if (!grant) throw new Error('Expected a persisted CLI device grant');
  expect(grant).toMatchObject({ status: 'pending', userId: null, accountId: null, lastPolledAt: null });
  expect(grant.deviceCodeHash === createHash('sha256').update(deviceCode).digest('hex')).toBe(true);
  expect(grant.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 600_000);
  expect(grant.expiresAt.getTime()).toBeLessThanOrEqual(after + 600_000);
  return { code, deviceCode, grant };
}

const poll = (cell: AuthorizationMatrixCell, deviceCode: string, client: ReturnType<typeof headers>) =>
  cell.request('cli.device.poll', { body: { device_code: deviceCode }, headers: client });

registerAuthorizationMatrix('browser-identity-device-login', {
  'cli.device.start': async cell => { await start(cell, headers()); },
  'cli.device.poll': async cell => {
    const client = headers();
    const { code, deviceCode, grant } = await start(cell, client);
    const first = await poll(cell, deviceCode, client);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ error: 'authorization_pending' });
    const [polled] = await rows(code);
    expect(polled).toEqual({ ...grant, lastPolledAt: expect.any(Date) });
    const second = await poll(cell, deviceCode, client);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ error: 'slow_down' });
    expect(await rows(code)).toEqual([polled]);
  },
  'cli.device.decide': async cell => {
    const client = headers();
    const { code, deviceCode, grant } = await start(cell, client);
    const body = { account_id: cell.accountId, user_code: code, approve: true };
    const decide = (credential?: string) => cell.request('cli.device.decide', { body, headers: client, credential });
    expect((await decide()).status).toBe(403);
    expect(await rows(code)).toEqual([grant]);
    if (cell.caller !== 'person') return;

    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected local browser sign-in');
    const approval = await decide(signIn.token);
    if (cell.role === 'none') {
      expect(approval.status).toBe(403);
      expect(await rows(code)).toEqual([grant]);
      return;
    }
    expect(approval.status).toBe(200);
    expect(await approval.json()).toEqual({ ok: true });
    expect(await rows(code)).toEqual([{ ...grant, status: 'approved', userId: cell.userId, accountId: cell.accountId, workspaceId: cell.projectId }]);

    const result = await poll(cell, deviceCode, client);
    expect(result.status).toBe(200);
    const { token } = await result.json();
    if (typeof token !== 'string') throw new Error('Expected a synthetic CLI login credential');
    const [persisted] = await db.select().from(accountTokens).where(and(eq(accountTokens.accountId, cell.accountId), eq(accountTokens.name, 'CLI · device login')));
    expect({ userId: persisted?.userId, accountId: persisted?.accountId, projectId: persisted?.projectId, status: persisted?.status })
      .toEqual({ userId: cell.userId, accountId: cell.accountId, projectId: null, status: 'active' });
    if (!persisted) throw new Error('Expected a persisted CLI login credential');
    expect(verifySecretKey(token, persisted.secretKeyHash)).toBe(true);
    expect((await rows(code))[0]?.status).toBe('consumed');
    const repeat = await poll(cell, deviceCode, client);
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toEqual({ error: 'invalid_grant' });
  },
}, { browserAuth: true });
