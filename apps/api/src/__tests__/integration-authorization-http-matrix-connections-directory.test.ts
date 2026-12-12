import { afterAll, expect } from 'bun:test';
import { connectorActions, connectorConnections, connectors, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { clearAuthorizeCaches } from '../iam/authorize';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('matrix-connector-directory', { 'kortix.yaml': `default_agent: fixture-agent
project:
  name: synthetic-connector-directory
agents:
  fixture-agent:
    connectors: [matrix-directory]
connectors:
  - slug: matrix-directory
    name: Synthetic directory
    provider: http
    base_url: https://inert.example.test
    auth:
      type: none
` });
afterAll(() => upstream.remove());

// eslint-disable-next-line kortix-api/layers -- Integration test observes the actual replayed HTTP response.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replayResponse: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replayResponse = response.clone();
  return response;
});
async function replayJson() {
  if (!replayResponse) throw new Error('Missing actual directory replay');
  expect(replayResponse.status).toBe(200);
  return replayResponse.json();
}

const outputs: Record<string, (id: string) => object> = {
  'connectors.agents.list': id => ({ slug: 'matrix-directory', policy_sets: [], agents: [{ agent: 'fixture-agent', granted: true, policy_set: null, policy_set_missing: false,
    may_use: true, can_call: true, blocked_by: null, accounts: [{ connection_id: id, label: 'Synthetic shared directory', connected: true }] }] }),
  'connectors.workspace_policies.get': () => ({ policies: [], defaultMode: 'allow_all', errors: [], connectorRules: [] }),
  'connectors.accounts.list': id => ({ connector: 'matrix-directory', default_account: 'Synthetic shared directory', accounts: [{ connection_id: id, label: 'Synthetic shared directory', owner_type: 'project', is_default: true, status: 'connected' }] }),
  'connectors.catalog.list': id => ({ connectors: [{ slug: 'matrix-directory', name: 'Synthetic directory', provider: 'http',
    actions: [{ path: 'list_entries', name: 'List synthetic entries', description: 'Read synthetic entries', risk: 'read', inputSchema: { type: 'object', properties: {} } }],
    accounts: [{ connection_id: id, label: 'Synthetic shared directory', owner_type: 'project', is_default: true }], default_account: 'Synthetic shared directory' }] }),
};

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const [operation, output] of Object.entries(outputs)) contracts[operation] = async cell => {
  if (cell.caller === 'service-account') {
    const [principal] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!principal) throw new Error('Missing standalone principal');
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${principal.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project' on conflict do nothing`);
    clearAuthorizeCaches();
  }
  const existing = (await db.select({ id: connectors.connectorId, slug: connectors.slug }).from(connectors).where(eq(connectors.projectId, cell.projectId))).find(row => row.slug === 'matrix-directory');
  let connector: { id: string } | undefined = existing;
  if (!connector) [connector] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId, slug: 'matrix-directory', name: 'Synthetic directory', providerType: 'http', config: { baseUrl: 'https://inert.example.test', auth: { type: 'none' } } }).returning({ id: connectors.connectorId });
  if (!connector) throw new Error('Missing synthetic connector');
  await db.insert(connectorActions).values({ connectorId: connector.id, path: 'list_entries', name: 'List synthetic entries', description: 'Read synthetic entries', inputSchema: { type: 'object', properties: {} }, risk: 'read', binding: { method: 'GET', path: '/entries' } }).onConflictDoNothing();
  let [connection] = await db.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(eq(connectorConnections.connectorId, connector.id));
  if (!connection) [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId, connectorId: connector.id, ownerType: 'project', ownerId: null, label: 'Synthetic shared directory', isDefault: true, status: 'active' }).returning({ id: connectorConnections.connectionId });
  if (!connection) throw new Error('Missing synthetic connection');
  const admin = operation === 'connectors.agents.list' || operation === 'connectors.workspace_policies.get';
  const governed = ['named-agent', 'child', 'cron'].includes(cell.caller);
  const allowed = admin ? cell.caller === 'service-account' || governed || cell.role === 'owner' || cell.role === 'manager'
    : cell.caller === 'service-account' || governed || cell.role !== 'none';
  const response = await cell.request(operation, { ...(operation === 'connectors.agents.list' || operation === 'connectors.accounts.list' ? { params: { slug: 'matrix-directory' } } : {}),
    ...(operation === 'connectors.catalog.list' ? { query: { slug: 'matrix-directory' } } : {}) });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
    else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    else {
      replayResponse = null;
      await cell.runHeldCall(id);
      if (!allowed) expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      else {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        expect(await replayJson()).toMatchObject(output(connection.id));
      }
    }
  } else {
    expect(response.status, operation).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json(), operation).toMatchObject(output(connection.id));
    else expect(await response.json()).toMatchObject(cell.role === 'none'
      ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
      : { code: 'project_role_insufficient', action: 'project.connector.write' });
  }
};
registerAuthorizationMatrix('connections-directory', contracts, { repoUrl: upstream.repoUrl });
