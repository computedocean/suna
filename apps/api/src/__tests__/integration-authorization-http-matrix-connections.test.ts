import { expect } from 'bun:test';
import { connectorConnections, connectors, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { clearAuthorizeCaches } from '../iam/authorize';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Observe the replay response before the audit preview redacts nested arrays.
// This forwards the original request and env to the real assembled app.
// eslint-disable-next-line kortix-api/layers -- Integration test forwards approved calls to the assembled HTTP app.
const { app: replayApp } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replayResponse: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await replayApp.fetch(request, env);
  replayResponse = response.clone();
  return response;
});
async function replayJson() {
  if (!replayResponse) throw new Error('The approved operation did not execute its HTTP route');
  return replayResponse.json();
}

// A real HTTP connector and accounts, never a provider request or borrowed row.
async function seedConnection(cell: AuthorizationMatrixCell, status: 'active' | 'revoked' = 'active') {
  const slug = `matrix-${crypto.randomUUID().slice(0, 8)}`;
  const [connector] = await db.insert(connectors).values({
    accountId: cell.accountId, projectId: cell.projectId, slug, name: slug,
    providerType: 'http', config: { baseUrl: 'https://inert.example.test', auth: { type: 'none' } },
  }).returning({ id: connectors.connectorId });
  if (!connector) throw new Error('Missing synthetic connector');
  const [row] = await db.insert(connectorConnections).values({
    accountId: cell.accountId, projectId: cell.projectId, connectorId: connector.id,
    ownerType: 'project', ownerId: null, label: 'Synthetic account', status,
  }).returning({ id: connectorConnections.connectionId });
  if (!row) throw new Error('Missing synthetic connection');
  const stored = async () => (await db.select({ label: connectorConnections.label, status: connectorConnections.status, isDefault: connectorConnections.isDefault })
    .from(connectorConnections).where(eq(connectorConnections.connectionId, row.id)))[0];
  return { slug, connectorId: connector.id, id: row.id, stored };
}

async function standaloneManager(cell: AuthorizationMatrixCell) {
  if (cell.caller !== 'service-account') return;
  const [principal] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
    .where(eq(serviceAccounts.accountId, cell.accountId));
  if (!principal) throw new Error('Standalone service account missing');
  // Its own explicit manager grant, not authority borrowed from its creator.
  const rows = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
    select ${cell.accountId}, 'service_account', ${principal.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
    from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project'
    on conflict do nothing returning assignment_id`);
  expect(rows.length).toBeLessThanOrEqual(1);
  clearAuthorizeCaches();
}

function noWorkspace(cell: AuthorizationMatrixCell) {
  return cell.caller === 'person' || cell.caller === 'my-kortix'
    ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
    : { error: true, status: 403, message: 'You do not have access to this workspace' };
}

function mayManage(cell: AuthorizationMatrixCell) {
  // Governed agents use their own unrestricted grant, not the launcher's role.
  // Revoked launchers still fail the workspace membership gate.
  return cell.caller === 'service-account' || (cell.role !== 'none' &&
    (cell.caller === 'named-agent' || cell.caller === 'child' || cell.caller === 'cron' || cell.role === 'owner' || cell.role === 'manager'));
}

async function assertOperation(
  cell: AuthorizationMatrixCell, operation: string, input: Parameters<AuthorizationMatrixCell['request']>[1],
  status: number, output: object, unchanged: () => Promise<void>, changed: () => Promise<void>, previewOutput = output,
) {
  const response = await cell.request(operation, input);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status, operation).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    await unchanged();
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const executionId = await cell.approvalId(response, operation);
    await unchanged();
    expect(await cell.held(executionId)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(executionId, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') {
      expect(await cell.held(executionId)).toMatchObject({ state: 'held' });
      await unchanged();
    } else if (cell.decision === 'deny') {
      replayResponse = null;
      await cell.runHeldCall(executionId);
      expect(await cell.held(executionId)).toMatchObject({ state: 'cancelled' });
      await unchanged();
    } else {
      replayResponse = null;
      await cell.runHeldCall(executionId);
      const final = await cell.held(executionId);
      if (status >= 400) {
        expect(final).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${status}`) } });
        await unchanged();
      } else {
        expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const preview = final?.outcome?.output_preview;
        expect(typeof preview).toBe('string');
        if (typeof preview !== 'string') throw new Error('Missing held route response');
        expect(JSON.parse(preview)).toMatchObject({ status, data: previewOutput });
        expect(await replayJson(), operation).toMatchObject(output);
        await changed();
      }
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(status);
    expect(await response.json(), operation).toMatchObject(output);
    if (status >= 400) await unchanged();
    else await changed();
  }
}

const mutations = {
  'connections.label.set': { body: { label: 'Renamed synthetic account' }, before: { label: 'Synthetic account', status: 'active', isDefault: false }, after: { label: 'Renamed synthetic account', status: 'active', isDefault: false } },
  'connections.update': { body: { label: 'Renamed synthetic account' }, before: { label: 'Synthetic account', status: 'active', isDefault: false }, after: { label: 'Renamed synthetic account', status: 'active', isDefault: false } },
  'connections.revoke': { body: {}, before: { label: 'Synthetic account', status: 'active', isDefault: false }, after: { label: 'Synthetic account', status: 'revoked', isDefault: false } },
  'connections.activate': { body: {}, before: { label: 'Synthetic account', status: 'revoked', isDefault: false }, after: { label: 'Synthetic account', status: 'active', isDefault: false } },
  'connections.default.set': { body: {}, before: { label: 'Synthetic account', status: 'active', isDefault: false }, after: { label: 'Synthetic account', status: 'active', isDefault: true } },
} as const;

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const [operation, contract] of Object.entries(mutations)) {
  contracts[operation] = async cell => {
    await standaloneManager(cell);
    const resource = await seedConnection(cell, contract.before.status);
    const allowed = mayManage(cell);
    const status = cell.role === 'none' && cell.caller !== 'service-account' ? 403 : allowed ? 200 : 404;
    await assertOperation(cell, operation, { params: { connectionId: resource.id }, body: contract.body }, status,
      status === 403 ? noWorkspace(cell) : status === 404 ? { error: 'Not found' }
        : operation === 'connections.label.set' || operation === 'connections.update' ? { connection_id: resource.id, label: contract.after.label } : { ok: true },
      async () => { expect(await resource.stored()).toEqual(contract.before); },
      async () => { expect(await resource.stored()).toEqual(contract.after); });
  };
}

contracts['connections.set'] = async cell => {
  await standaloneManager(cell);
  const resource = await seedConnection(cell, 'revoked');
  const status = mayManage(cell) ? 200 : 403;
  await assertOperation(cell, 'connections.set', { body: { connector_alias: resource.slug, owner_type: 'project', label: 'Synthetic account' } }, status,
    status === 200 ? { connection_id: resource.id, owner_type: 'project', owner_id: null, status: 'active' }
      : cell.role === 'none' ? noWorkspace(cell) : { action: 'project.connector.connections.manage' },
    async () => { expect((await resource.stored())?.status).toBe('revoked'); },
    async () => {
      expect((await resource.stored())?.status).toBe('active');
      expect(await db.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(eq(connectorConnections.connectorId, resource.connectorId))).toEqual([{ id: resource.id }]);
    });
};

contracts['connections.list_all'] = async cell => {
  await standaloneManager(cell);
  const resource = await seedConnection(cell);
  const status = mayManage(cell) ? 200 : 403;
  const output = status === 200 ? { connections: expect.arrayContaining([{
    connection_id: resource.id, connector_alias: resource.slug, owner_type: 'project', owner_id: null, status: 'active',
  }]) } : cell.role === 'none' ? noWorkspace(cell) : { error: expect.any(String) };
  await assertOperation(cell, 'connections.list_all', {}, status, output,
    async () => { expect((await resource.stored())?.status).toBe('active'); },
    async () => {
      expect((await resource.stored())?.status).toBe('active');
    }, { connections: '[array]' });
};

for (const operation of ['connections.list', 'connectors.list', 'connections.oauth2.status.get']) {
  contracts[operation] = async cell => {
    await standaloneManager(cell);
    const resource = await seedConnection(cell);
    const manage = operation === 'connections.oauth2.status.get';
    const governed = ['named-agent', 'child', 'cron'].includes(cell.caller);
    const status = operation === 'connectors.list'
      ? governed || cell.caller === 'service-account' || cell.role === 'owner' || cell.role === 'manager' ? 200 : 403
      : cell.role === 'none' && cell.caller !== 'service-account' ? 403 : manage && !mayManage(cell) ? 404 : 200;
    const output = status === 403 ? operation === 'connectors.list' && cell.role !== 'none' ? { error: 'forbidden' } : noWorkspace(cell) : status === 404 ? { error: 'Not found' }
      : operation === 'connections.list' ? { connections: expect.arrayContaining([expect.objectContaining({ connection_id: resource.id, label: 'Synthetic account', owner_type: 'project', status: 'active' })]) }
      : operation === 'connectors.list' ? { connectors: expect.arrayContaining([expect.objectContaining({ slug: resource.slug })]) }
      : { status: 'not_configured' };
    await assertOperation(cell, operation, manage ? { params: { connectionId: resource.id } } : {}, status, output,
      async () => { expect((await resource.stored())?.status).toBe('active'); },
      async () => { expect((await resource.stored())?.status).toBe('active'); },
      operation === 'connections.list' ? { connections: '[array]' } : operation === 'connectors.list' ? { connectors: '[array]' } : output);
  };
}

registerAuthorizationMatrix('connections-shared', contracts, { repoUrl: 'file:///nonexistent/connections-matrix.git' });
