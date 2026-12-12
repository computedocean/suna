import { afterAll, expect } from 'bun:test';
import { agentConnectorAccess, connectorConnections, connectors, serviceAccounts } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { clearAuthorizeCaches } from '../iam/authorize';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('matrix-agent-account-access', { 'kortix.yaml': `default_agent: fixture-agent
project:
  name: synthetic-agent-account-access
agents:
  fixture-agent:
    connectors: [matrix-access]
connectors:
  - slug: matrix-access
    provider: http
    base_url: https://inert.example.test
    auth:
      type: none
` });
afterAll(() => upstream.remove());

registerAuthorizationMatrix('connections-agent-access', {
  'connectors.agent_access.set': async cell => {
    if (cell.caller === 'service-account') {
      const [principal] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
      if (!principal) throw new Error('Missing standalone principal');
      await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
        select ${cell.accountId}, 'service_account', ${principal.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
        from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project' on conflict do nothing`);
      clearAuthorizeCaches();
    }
    const [connector] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId, slug: 'matrix-access', name: 'Synthetic account access', providerType: 'http', config: { baseUrl: 'https://inert.example.test', auth: { type: 'none' } } }).returning({ id: connectors.connectorId });
    if (!connector) throw new Error('Missing connector');
    const [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId, connectorId: connector.id, ownerType: 'project', ownerId: null, label: 'Synthetic assigned account', status: 'active' }).returning({ id: connectorConnections.connectionId });
    if (!connection) throw new Error('Missing connection');
    const rows = () => db.select({ agent: agentConnectorAccess.agentName, id: agentConnectorAccess.connectionId, set: agentConnectorAccess.policySet, isDefault: agentConnectorAccess.isDefault }).from(agentConnectorAccess).where(and(eq(agentConnectorAccess.projectId, cell.projectId), eq(agentConnectorAccess.connectorId, connector.id)));
    expect(await rows()).toEqual([]);
    const response = await cell.request('connectors.agent_access.set', { params: { agentName: 'fixture-agent', slug: 'matrix-access' }, body: { accounts: [{ connection_id: connection.id, policy_set: null, default: true }] } });
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'connectors.agent_access.set' });
      expect(await rows()).toEqual([]);
    } else if (cell.caller === 'person' && cell.role !== 'owner' && cell.role !== 'manager') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject(cell.role === 'none' ? { code: 'workspace_access_denied' } : { code: 'project_role_insufficient', action: 'project.connector.write' });
      expect(await rows()).toEqual([]);
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, agent: 'fixture-agent', slug: 'matrix-access', accounts: [{ slug: 'matrix-access', connectionId: connection.id, policySet: null, isDefault: true }] });
      expect(await rows()).toEqual([{ agent: 'fixture-agent', id: connection.id, set: null, isDefault: true }]);
    }
  },
}, { repoUrl: upstream.repoUrl });
