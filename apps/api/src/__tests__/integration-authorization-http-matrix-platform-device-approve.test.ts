import { expect } from 'bun:test';
import { connectorConnections, tunnelConnections, tunnelDeviceAuthRequests, tunnelPermissions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { generateDeviceCode, hashSecretKey } from '../shared/crypto';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('platform-device-approve', {
  'tunnel.device_auth.approve': async (cell) => {
    const code = generateDeviceCode();
    const device = () => db.select().from(tunnelDeviceAuthRequests).where(eq(tunnelDeviceAuthRequests.deviceCode, code));
    const machines = () => db.select().from(tunnelConnections).where(eq(tunnelConnections.ownerUserId, cell.userId));
    const connections = () => db.select().from(connectorConnections).where(eq(connectorConnections.projectId, cell.projectId));
    await db.insert(tunnelDeviceAuthRequests).values({
      deviceCode: code,
      deviceSecretHash: hashSecretKey(`synthetic-${crypto.randomUUID()}`),
      machineHostname: 'matrix-computer',
      expiresAt: new Date(Date.now() + 60_000),
    });
    try {
      const before = await device();
      const beforeConnections = await connections();
      const input = { params: { code }, body: { project_id: cell.projectId, share: 'project', name: 'matrix-computer', capabilities: ['filesystem'] } };
      const unauthenticated = await cell.request('tunnel.device_auth.approve', { ...input, credential: '' });
      expect(unauthenticated.status).toBe(401);
      expect(await unauthenticated.json()).toMatchObject({ message: 'Missing authentication token' });
      expect(await device()).toEqual(before);
      expect(await machines()).toEqual([]);
      expect(await connections()).toEqual(beforeConnections);
      const response = await cell.request('tunnel.device_auth.approve', input);
      const output = await response.json();
      if (cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager')) {
        expect(response.status).toBe(200);
        expect(output).toEqual({ success: true, tunnelId: expect.any(String), connectionId: expect.any(String) });
        expect(await device()).toEqual([expect.objectContaining({ status: 'approved', tunnelId: output.tunnelId, projectId: cell.projectId, setupToken: null })]);
        expect(await machines()).toEqual([expect.objectContaining({ tunnelId: output.tunnelId, ownerUserId: cell.userId, accountId: cell.accountId, status: 'offline', capabilities: ['filesystem'] })]);
        expect(await connections()).toContainEqual(expect.objectContaining({ connectionId: output.connectionId, tunnelId: output.tunnelId, ownerType: 'project', ownerId: null }));
        const grants = await db.select({ capability: tunnelPermissions.capability }).from(tunnelPermissions).where(eq(tunnelPermissions.tunnelId, output.tunnelId));
        expect(grants).toEqual(Array.from({ length: 3 }, () => ({ capability: 'filesystem' })));
      } else {
        if (cell.sessionCaller) {
          expect(response.status).toBe(403);
          expect(output).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
        } else if (cell.caller === 'service-account') {
          expect(response.status).toBe(403);
          expect(output).toMatchObject({ message: 'User credentials are required for tunnel management' });
        } else if (cell.role === 'none') {
          expect(response.status).toBe(403);
          expect(output).toMatchObject({ message: 'You do not have access to this workspace' });
        } else {
          expect(response.status).toBe(403);
          expect(output).toEqual({ error: 'Sharing a computer with the workspace requires permission to manage its connections', code: 'FORBIDDEN' });
        }
        expect(await device()).toEqual(before);
        expect(await machines()).toEqual([]);
        expect(await connections()).toEqual(beforeConnections);
      }
    } finally {
      await db.delete(tunnelDeviceAuthRequests).where(eq(tunnelDeviceAuthRequests.deviceCode, code));
      // Delete only the connections and machines created by this synthetic pairing.
      for (const { tunnelId } of await machines()) await db.delete(connectorConnections).where(eq(connectorConnections.tunnelId, tunnelId));
      await db.delete(tunnelConnections).where(eq(tunnelConnections.ownerUserId, cell.userId));
    }
  },
});
