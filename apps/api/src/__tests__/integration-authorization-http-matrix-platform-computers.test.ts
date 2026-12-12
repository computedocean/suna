import { expect } from 'bun:test';
import { connectorConnections, tunnelConnections } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { hashSecretKey } from '../shared/crypto';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('platform-computers', {
  'computers.create': async (cell: AuthorizationMatrixCell) => {
    const tunnelId = crypto.randomUUID();
    await db.insert(tunnelConnections).values({ tunnelId, accountId: cell.accountId, ownerUserId: cell.userId, name: 'matrix-computer', capabilities: ['filesystem'], setupTokenHash: hashSecretKey('synthetic-machine-credential') });
    const connections = () => db.select().from(connectorConnections).where(and(eq(connectorConnections.projectId, cell.projectId), eq(connectorConnections.tunnelId, tunnelId)));
    try {
      const anonymous = await cell.request('computers.create', { body: { tunnel_id: tunnelId, share: 'me' }, credential: '' });
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });
      const response = await cell.request('computers.create', { body: { tunnel_id: tunnelId, share: 'me' } });
      const output = await response.json();
      if (cell.caller !== 'person') {
        expect(response.status).toBe(403);
        expect(output).toMatchObject(cell.sessionCaller
          ? { code: 'operation_not_for_agents', operation: 'computers.create' }
          : { message: 'User credentials are required for tunnel management' });
        expect(await connections()).toEqual([]);
      } else if (cell.role === 'none') {
        expect(response.status).toBe(403);
        expect(output).toMatchObject({ code: 'workspace_access_denied' });
        expect(await connections()).toEqual([]);
      } else {
        expect(response.status).toBe(201);
        expect(output).toMatchObject({ owner_type: 'member', owner_id: cell.userId, tunnel_id: tunnelId });
        expect(await connections()).toEqual([expect.objectContaining({ ownerType: 'member', ownerId: cell.userId, tunnelId })]);
        const repeat = await cell.request('computers.create', { body: { tunnel_id: tunnelId, share: 'me' } });
        expect(repeat.status).toBe(200);
        expect((await repeat.json()).connection_id).toBe(output.connection_id);
        expect(await connections()).toHaveLength(1);
      }
    } finally {
      await db.delete(connectorConnections).where(eq(connectorConnections.tunnelId, tunnelId));
      await db.delete(tunnelConnections).where(eq(tunnelConnections.tunnelId, tunnelId));
    }
  },
});
