import { expect } from 'bun:test';
import { tunnelDeviceAuthRequests } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { hashSecretKey } from '../shared/crypto';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const code = crypto.randomUUID().slice(0, 9);
  const secret = `synthetic-${crypto.randomUUID()}`;
  await db.insert(tunnelDeviceAuthRequests).values({ deviceCode: code, deviceSecretHash: hashSecretKey(secret), machineHostname: 'synthetic.local', expiresAt: new Date(Date.now() + 60_000) });
  const stored = () => db.select().from(tunnelDeviceAuthRequests).where(eq(tunnelDeviceAuthRequests.deviceCode, code));
  const before = await stored();
  try {
    const response = await cell.request(operation, { params: { code } });
    const output = await response.json();
    if (operation === 'tunnel.device_auth.poll') {
      expect(response.status).toBe(403);
      expect(output).toEqual({ error: 'Invalid secret' });
      const valid = await cell.request(operation, { params: { code }, credential: secret });
      expect(valid.status).toBe(200);
      expect(await valid.json()).toEqual({ status: 'pending' });
      expect(await stored()).toEqual(before);
    } else if (cell.caller !== 'person') {
      expect(response.status).toBe(403);
      expect(output).toMatchObject(cell.sessionCaller ? { code: 'credential_fence_refused', check: 'person-route' }
        : { message: 'User credentials are required for tunnel management' });
      expect(await stored()).toEqual(before);
    } else {
      expect(response.status).toBe(200);
      if (operation === 'tunnel.device_auth.get') {
        expect(output).toMatchObject({ deviceCode: code, machineHostname: 'synthetic.local', status: 'pending', registered: null });
        expect(output).not.toHaveProperty('deviceSecretHash');
        expect(await stored()).toEqual(before);
      } else {
        expect(output).toEqual({ success: true });
        expect(await stored()).toEqual([expect.objectContaining({ deviceCode: code, status: 'denied' })]);
      }
    }
  } finally {
    await db.delete(tunnelDeviceAuthRequests).where(eq(tunnelDeviceAuthRequests.deviceCode, code));
  }
}

registerAuthorizationMatrix('platform-device', {
  'tunnel.device_auth.poll': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.device_auth.poll'),
  'tunnel.device_auth.get': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.device_auth.get'),
  'tunnel.device_auth.deny': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.device_auth.deny'),
});
