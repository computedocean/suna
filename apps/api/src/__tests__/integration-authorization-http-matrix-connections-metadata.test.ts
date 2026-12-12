import { expect } from 'bun:test';
import { connectorConnections, connectors, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { clearAuthorizeCaches } from '../iam/authorize';
import { decryptProjectSecret } from '../projects/surface';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { seedSession } from './helpers/integration-fixtures';

// eslint-disable-next-line kortix-api/layers -- Observe the real assembled HTTP replay, not an audit preview.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replay: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replay = response.clone();
  return response;
});

const operations = ['connectors.moves.list', 'connectors.move', 'connectors.connect_requests.list'];
const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const operation of operations) contracts[operation] = async cell => {
  const move = operation === 'connectors.move';
  const requests = operation === 'connectors.connect_requests.list';
  if (cell.caller === 'service-account') {
    const [principal] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!principal) throw new Error('Missing standalone principal');
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${principal.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project' on conflict do nothing`);
    clearAuthorizeCaches();
  }
  const sessionId = cell.sessionId ?? await seedSession({ account_id: cell.accountId, project_id: cell.projectId }, cell.userId);
  const slug = `synthetic-metadata-${crypto.randomUUID().slice(0, 8)}`;
  const [connector] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId,
    slug, name: 'Synthetic pending connector', providerType: 'composio', config: { app: 'linear' },
  }).returning({ id: connectors.connectorId });
  if (!connector) throw new Error('Missing synthetic connector');
  const metadata = { ...(requests ? { requesting_session_id: sessionId } : {}), fixture: 'preserve' };
  const [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId,
    connectorId: connector.id, ownerType: 'project', ownerId: null, label: 'Synthetic pending account', status: 'active', metadata,
  }).returning({ id: connectorConnections.connectionId });
  if (!connection) throw new Error('Missing synthetic connection');
  const [other] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId,
    connectorId: connector.id, ownerType: 'project', ownerId: null, label: 'Synthetic second account', status: 'active',
    metadata: { move_to: 'synthetic-untrusted-mark', fixture: 'second' },
  }).returning({ id: connectorConnections.connectionId });
  if (!other) throw new Error('Missing second synthetic connection');
  const stored = async () => ({
    connector: await db.select().from(connectors).where(eq(connectors.connectorId, connector.id)),
    connections: await db.select().from(connectorConnections).where(eq(connectorConnections.connectorId, connector.id)).orderBy(connectorConnections.connectionId),
  });
  const before = await stored();
  const unchanged = async () => { expect(await stored()).toEqual(before); };
  const governed = ['named-agent', 'child', 'cron'].includes(cell.caller);
  const missing = cell.role === 'none' && cell.caller !== 'service-account';
  const allowed = !missing && (!requests || cell.caller !== 'service-account') &&
    (!move || cell.caller === 'service-account' || governed || cell.role === 'owner' || cell.role === 'manager');
  const success = async (response: Response) => {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(200);
    const output = await response.json();
    if (move) {
      expect(output).toEqual({ status: 'sign_in', connection_id: connection.id,
        to: { slug: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp' } });
      const after = await stored();
      expect(after.connector).toEqual(before.connector);
      const marked = after.connections.find(row => row.connectionId === connection.id);
      const cleared = after.connections.find(row => row.connectionId === other.id);
      if (!marked || !cleared || typeof marked.metadata.move_to !== 'string') throw new Error('Missing persisted move mark');
      expect(marked.metadata).toEqual({ ...metadata, move_to: expect.any(String) });
      expect(decryptProjectSecret(cell.projectId, marked.metadata.move_to)).toBe(`connector-move/v1:${connection.id}:linear`);
      expect(cleared.metadata).toEqual({ fixture: 'second' });
      expect(after.connections.map(row => ({ ...row, metadata: null, updatedAt: null })))
        .toEqual(before.connections.map(row => ({ ...row, metadata: null, updatedAt: null })));
    } else {
      expect(output).toEqual(requests ? { connectors: [{ slug, name: 'Synthetic pending connector', app: 'linear', provider: 'composio',
        connected: false, connection_id: connection.id, owner_type: 'project', label: 'Synthetic pending account', connected_as: null }] }
        : { moves: [{ slug, name: 'Synthetic pending connector', provider: 'composio', app: 'linear',
          to: { slug: 'linear', name: 'Linear', icon: '/connector-icons/linear.svg' }, connection_id: null, signed_in: false, accounts: 2 }] });
      await unchanged();
    }
  };
  const params: Record<string, string> = requests ? { sessionId } : move ? { slug } : {};
  const response = await cell.request(operation, { params, ...(move ? { body: { connection_id: connection.id } } : {}) });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    await unchanged();
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(missing ? 403 : 200);
    if (missing) expect(await cell.held(id)).toMatchObject({ state: 'held' });
    else if (cell.decision === 'deny') {
      replay = null;
      await cell.runHeldCall(id);
      expect(replay).toBeNull();
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    } else {
      replay = null;
      await cell.runHeldCall(id);
      if (allowed) {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        if (!replay) throw new Error('Missing approved HTTP replay');
        await success(replay);
        return;
      }
      expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    }
  } else if (allowed) {
    await success(response);
    return;
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(403);
    const output = await response.json();
    expect(output).toMatchObject(missing && ['person', 'my-kortix'].includes(cell.caller)
      ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
      : missing ? { error: true, status: 403, message: 'You do not have access to this workspace' }
        : requests ? { error: true, status: 403, message: 'A service account has no account of its own to connect. Connect the workspace account (owner "project") instead.' }
          : { error: 'Forbidden' });
  }
  await unchanged();
};

// Only move-start is exercised. No authorization URL is opened, credential is
// created, provider contacted, or OAuth-completed manifest switch attempted.
registerAuthorizationMatrix('connections-metadata', contracts, { repoUrl: 'file:///nonexistent/synthetic-connector-metadata.git' });
