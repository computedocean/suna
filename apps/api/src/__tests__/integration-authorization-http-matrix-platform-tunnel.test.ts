import { expect } from 'bun:test';
import { tunnelConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { hashSecretKey, verifySecretKey } from '../shared/crypto';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Human management uses the caller's own machine, never a cloud computer or
// a connected relay. Every negative path must leave that real DB row intact.
async function machine(cell: AuthorizationMatrixCell) {
  const tunnelId = crypto.randomUUID();
  await db.insert(tunnelConnections).values({
    tunnelId, accountId: cell.accountId, ownerUserId: cell.userId,
    name: 'matrix-computer', capabilities: ['filesystem'],
    setupTokenHash: hashSecretKey('synthetic-machine-credential'),
  });
  return tunnelId;
}

async function contract(cell: AuthorizationMatrixCell, operation: string, body?: object) {
  const tunnelId = await machine(cell);
  const row = async () => (await db.select().from(tunnelConnections).where(eq(tunnelConnections.tunnelId, tunnelId)))[0];
  try {
    const before = await row();
    const anonymous = await cell.request(operation, { params: operation === 'tunnel.connections.list' ? {} : { tunnelId }, body, credential: '' });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ message: 'Missing authentication token' });
    const response = await cell.request(operation, { params: operation === 'tunnel.connections.list' ? {} : { tunnelId }, body });
    const output = await response.json();
    if (cell.caller !== 'person') {
      expect(response.status, operation).toBe(403);
      // A project token never inherits its creator's machine ownership.
      expect(output).toMatchObject(cell.sessionCaller
        ? { code: 'credential_fence_refused', check: 'person-route' }
        : { message: operation === 'tunnel.connections.list' || operation === 'tunnel.connections.get'
          ? 'Project and service credentials reach computers through the computer connector'
          : 'User credentials are required for tunnel management' });
      expect(await row()).toEqual(before);
      return;
    }
    if (operation === 'tunnel.connections.access.set') {
      // Authorized, but deliberately offline: no access change is relayed.
      expect(response.status).toBe(409);
      expect(output).toMatchObject({ code: 'computer_offline' });
      expect(await row()).toEqual(before);
      return;
    }
    expect(response.status, operation).toBe(200);
    if (operation === 'tunnel.connections.list') {
      expect(output).toEqual([expect.objectContaining({ tunnelId, name: 'matrix-computer', status: 'offline' })]);
      expect(output[0]).not.toHaveProperty('setupTokenHash');
      expect(await row()).toEqual(before);
    } else if (operation === 'tunnel.connections.get') {
      expect(output).toMatchObject({ tunnelId, name: 'matrix-computer', status: 'offline' });
      expect(output).not.toHaveProperty('setupTokenHash');
      expect(await row()).toEqual(before);
    } else if (operation === 'tunnel.connections.update') {
      expect(output).toMatchObject({ tunnelId, name: 'renamed-matrix-computer', capabilities: ['filesystem'] });
      expect(await row()).toMatchObject({ name: 'renamed-matrix-computer', ownerUserId: cell.userId });
    } else if (operation === 'tunnel.connections.rotate_token') {
      expect(typeof output.setupToken).toBe('string');
      expect(output.tunnelId).toBe(tunnelId);
      const rotated = await row();
      expect(rotated?.setupTokenHash).not.toBe(before?.setupTokenHash);
      expect(verifySecretKey(output.setupToken, rotated?.setupTokenHash ?? '')).toBe(true);
    } else {
      expect(output).toEqual({ success: true });
      expect(await row()).toBeUndefined();
    }
  } finally {
    await db.delete(tunnelConnections).where(eq(tunnelConnections.tunnelId, tunnelId));
  }
}

registerAuthorizationMatrix('platform-tunnel', {
  'tunnel.connections.list': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.connections.list'),
  'tunnel.connections.get': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.connections.get'),
  'tunnel.connections.update': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.connections.update', { name: 'renamed-matrix-computer' }),
  'tunnel.connections.rotate_token': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.connections.rotate_token'),
  'tunnel.connections.access.set': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.connections.access.set', { mode: 'off' }),
  'tunnel.connections.delete': async (cell: AuthorizationMatrixCell) => contract(cell, 'tunnel.connections.delete'),
});
