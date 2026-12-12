import { expect } from 'bun:test';
import { connectionCredentials, connectorConnections, connectors } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { resolveConnectionCredentialValue } from '../connectors/credentials';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// eslint-disable-next-line kortix-api/layers -- Integration test observes actual assembled approval replay.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replayResponse: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replayResponse = response.clone();
  return response;
});
async function replayJson() {
  if (!replayResponse) throw new Error('Missing actual personal-account replay');
  return replayResponse.json();
}

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const operation of ['connections.me.set', 'connections.credential.set', 'connections.share']) contracts[operation] = async cell => {
  const slug = `matrix-personal-${crypto.randomUUID().slice(0, 8)}`;
  const [connector] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId, slug, name: 'Synthetic personal account', providerType: 'http', config: { baseUrl: 'https://inert.example.test', auth: { type: 'none' } } }).returning({ id: connectors.connectorId });
  if (!connector) throw new Error('Missing personal-account connector');
  const [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId, connectorId: connector.id, ownerType: 'member', ownerId: cell.userId, label: 'Synthetic private account', status: 'active' }).returning({ id: connectorConnections.connectionId });
  if (!connection) throw new Error('Missing personal account');
  const stored = async () => (await db.select({ ownerType: connectorConnections.ownerType, ownerId: connectorConnections.ownerId, metadata: connectorConnections.metadata }).from(connectorConnections).where(eq(connectorConnections.connectionId, connection.id)))[0];
  const credentials = () => db.select({ id: connectionCredentials.credentialId, encrypted: connectionCredentials.valueEnc }).from(connectionCredentials).where(eq(connectionCredentials.connectionId, connection.id));
  const before = await stored();
  expect(await credentials()).toEqual([]);
  const governed = cell.caller === 'named-agent' || cell.caller === 'child';
  const noMembership = cell.role === 'none' && cell.caller !== 'service-account';
  const mayOwn = cell.caller === 'person' || cell.caller === 'my-kortix' || governed;
  const mayShare = mayOwn && (governed || cell.role === 'owner' || cell.role === 'manager');
  const status = noMembership ? 403 : operation === 'connections.me.set' ? cell.caller === 'service-account' ? 403 : 200
    : operation === 'connections.credential.set' ? mayOwn ? 200 : 404 : !mayOwn ? 404 : mayShare ? 200 : 403;
  const output = status === 200 ? operation === 'connections.credential.set' ? { ok: true }
    : { connection_id: connection.id, connector_alias: slug, owner_type: operation === 'connections.share' ? 'project' : 'member', owner_id: operation === 'connections.share' ? null : cell.userId }
    : status === 404 ? { error: 'Not found' }
    : noMembership ? cell.caller === 'person' || cell.caller === 'my-kortix' ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' } : { error: true, status: 403, message: 'You do not have access to this workspace' }
    : operation === 'connections.me.set' ? { error: 'Only human members can reconcile user connections' } : { action: 'project.connector.connections.manage' };
  const response = await cell.request(operation, operation === 'connections.me.set'
    ? { body: { connector_alias: slug, label: 'Synthetic private account', metadata: { synthetic: true } } }
    : { params: { connectionId: connection.id }, body: operation === 'connections.share' ? { principals: [] } : { value: 'synthetic-personal-credential' } });
  const unchanged = async () => {
    expect(await stored()).toEqual(before);
    expect(await credentials()).toEqual([]);
  };
  const changed = async () => {
    if (operation === 'connections.credential.set') {
      const rows = await credentials();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.encrypted).not.toContain('synthetic-personal-credential');
      expect(await resolveConnectionCredentialValue({ connectorId: connector.id, connectionId: connection.id })).toBe('synthetic-personal-credential');
      expect(await stored()).toMatchObject({ ownerType: 'member', ownerId: cell.userId });
    } else if (operation === 'connections.me.set') expect(await stored()).toMatchObject({ ownerType: 'member', ownerId: cell.userId, metadata: { synthetic: true } });
    else expect(await stored()).toMatchObject({ ownerType: 'project', ownerId: null });
    expect(await db.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(eq(connectorConnections.connectorId, connector.id))).toEqual([{ id: connection.id }]);
  };
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    await unchanged();
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    await unchanged();
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') {
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      await unchanged();
    } else if (cell.decision === 'deny') {
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      await unchanged();
    } else {
      replayResponse = null;
      await cell.runHeldCall(id);
      if (status >= 400) {
        expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${status}`) } });
        await unchanged();
      } else {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        expect(await replayJson()).toMatchObject(output);
        await changed();
      }
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(status);
    expect(await response.json()).toMatchObject(output);
    if (status >= 400) await unchanged();
    else await changed();
  }
};
registerAuthorizationMatrix('connections-personal', contracts, { repoUrl: 'file:///nonexistent/personal-account-matrix.git' });
