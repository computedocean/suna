import { afterAll, expect } from 'bun:test';
import { connectorConnections, connectorPolicySets, connectors, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { clearAuthorizeCaches } from '../iam/authorize';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// A real readable bare upstream and materialized connector; never a provider.
const upstream = createLocalGitUpstream('matrix-connector-policy-reads', { 'kortix.yaml': `default_agent: fixture-agent
project:
  name: synthetic-connector-policy-reads
agents:
  fixture-agent:
    connectors: [matrix-mail]
    policy_sets:
      matrix-mail: readonly
connectors:
  - slug: matrix-mail
    name: Synthetic mail
    provider: mcp
    url: https://inert.example.test/mcp
    policy_sets:
      readonly:
        description: Synthetic read access
        policies:
          - match: send_.*
            action: block
` });
afterAll(() => upstream.remove());

// eslint-disable-next-line kortix-api/layers -- Integration test observes actual assembled HTTP replay without replacing its behavior.
const { app: replayApp } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replayResponse: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await replayApp.fetch(request, env);
  replayResponse = response.clone();
  return response;
});

async function replayJson() {
  if (!replayResponse) throw new Error('Missing actual policy-read replay');
  expect(replayResponse.status).toBe(200);
  return replayResponse.json();
}

const readOutput: Record<string, (connectionId: string) => object> = {
  'connectors.config.get': () => ({ slug: 'matrix-mail', name: 'Synthetic mail', provider: 'mcp', url: 'https://inert.example.test/mcp' }),
  'connectors.policies.get': () => ({ policies: [], effective: [], default_mode: 'allow_all' }),
  'connectors.policy_sets.list': () => ({ sets: [{ name: 'readonly', description: 'Synthetic read access', policies: [{ match: 'send_.*', action: 'block' }], agents: ['fixture-agent'] }] }),
  'connectors.rules_matrix.get': () => ({ connectors: [{ slug: 'matrix-mail', name: 'Synthetic mail', policy_sets: ['readonly'] }],
    agents: [{ agent: 'fixture-agent', cells: { 'matrix-mail': { granted: true, policy_set: 'readonly', policy_set_missing: false } } }] }),
  'connectors.agent_access.get': connectionId => ({ agent: 'fixture-agent', connectors: expect.arrayContaining([expect.objectContaining({ slug: 'matrix-mail', granted: true, policy_set: 'readonly',
    accounts: [{ connection_id: connectionId, label: 'Synthetic shared mail', owner_type: 'project', policy_set: 'readonly', default: true }],
    runs_as: { connection_id: connectionId, label: 'Synthetic shared mail' }, problem: null,
  })]) }),
  'connectors.access_view.get': connectionId => ({ connectors: expect.arrayContaining([expect.objectContaining({ slug: 'matrix-mail', name: 'Synthetic mail', available_accounts: [{ connection_id: connectionId, label: 'Synthetic shared mail', owner_type: 'project', is_default: true }] })]),
    agents: [{ agent: 'fixture-agent', cells: expect.objectContaining({ 'matrix-mail': expect.objectContaining({ granted: true, policy_set: 'readonly', runs_as: { connection_id: connectionId, label: 'Synthetic shared mail' } }) }) }] }),
  'connectors.access.list': connectionId => ({ slug: 'matrix-mail', name: 'Synthetic mail', available_accounts: [{ connection_id: connectionId, label: 'Synthetic shared mail', owner_type: 'project', is_default: true }],
    agents: [{ agent: 'fixture-agent', granted: true, policy_set: 'readonly', runs_as: { connection_id: connectionId, label: 'Synthetic shared mail' }, problem: null }] }),
};

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const [operation, output] of Object.entries(readOutput)) contracts[operation] = async cell => {
  if (cell.caller === 'service-account') {
    const [principal] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!principal) throw new Error('Missing standalone service account');
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${principal.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project' on conflict do nothing`);
    clearAuthorizeCaches();
  }
  // Every operation in one cell reuses the same valid materialized connector.
  const existing = (await db.select({ id: connectors.connectorId, slug: connectors.slug }).from(connectors).where(eq(connectors.projectId, cell.projectId))).find(row => row.slug === 'matrix-mail');
  let connector: { id: string } | undefined = existing;
  if (!connector) [connector] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId, slug: 'matrix-mail', name: 'Synthetic mail', providerType: 'mcp', config: { url: 'https://inert.example.test/mcp' } }).returning({ id: connectors.connectorId });
  if (!connector) throw new Error('Missing synthetic connector');
  await db.insert(connectorPolicySets).values({ connectorId: connector.id, name: 'readonly', description: 'Synthetic read access', policies: [{ match: 'send_.*', action: 'block' }] }).onConflictDoNothing();
  let [connection] = await db.select({ id: connectorConnections.connectionId }).from(connectorConnections).where(eq(connectorConnections.connectorId, connector.id));
  if (!connection) [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId, connectorId: connector.id, ownerType: 'project', ownerId: null, label: 'Synthetic shared mail', isDefault: true, status: 'active' }).returning({ id: connectorConnections.connectionId });
  if (!connection) throw new Error('Missing shared account');
  const params: Record<string, string> = operation === 'connectors.rules_matrix.get' || operation === 'connectors.access_view.get' ? {} : operation === 'connectors.agent_access.get' ? { agentName: 'fixture-agent' } : { slug: 'matrix-mail' };
  const response = await cell.request(operation, { params });
  // These connector admin reads authorize the governed principal directly;
  // its creator's membership is not the independent agent's authority.
  const allowed = cell.caller === 'service-account' || ['named-agent', 'child', 'cron'].includes(cell.caller) || cell.role === 'owner' || cell.role === 'manager';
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
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject(output(connection.id));
    else expect(await response.json()).toMatchObject(cell.role === 'none'
      ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
      : { code: 'project_role_insufficient', action: 'project.connector.write', workspace_action: 'workspace.connector.write' });
  }
};
registerAuthorizationMatrix('connections-policy-reads', contracts, { repoUrl: upstream.repoUrl });
