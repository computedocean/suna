import { expect } from 'bun:test';
import { connectionOAuthApplications, connectorConnections, connectors, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { loadOAuth2Application, saveOAuth2Application } from '../connectors/oauth2-store';
import { clearAuthorizeCaches } from '../iam/authorize';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Capture the actual replay response before audit redaction, without replacing the route.
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replay: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replay = response.clone();
  return response;
});
function replayed() {
  if (!replay) throw new Error('Missing OAuth application HTTP replay');
  return replay;
}

const application = {
  client_id: 'synthetic-oauth-client',
  authorization_url: 'https://oauth.example.test/authorize',
  token_url: 'https://oauth.example.test/token',
  token_endpoint_auth_method: 'client_secret_basic' as const,
  client_secret: 'synthetic-oauth-client-value',
  scopes: ['entries.read'],
};
const view = { application: {
  client_id: application.client_id, token_url: application.token_url, authorization_url: application.authorization_url,
  token_endpoint_auth_method: application.token_endpoint_auth_method, scopes: application.scopes,
  has_client_secret: true, has_private_key: false,
} };

async function grantStandaloneManager(cell: AuthorizationMatrixCell) {
  if (cell.caller !== 'service-account') return;
  const [principal] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
  if (!principal) throw new Error('Missing standalone service account');
  await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
    select ${cell.accountId}, 'service_account', ${principal.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
    from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project' on conflict do nothing`);
  clearAuthorizeCaches();
}

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const operation of ['connections.oauth2.application.get', 'connections.oauth2.application.set', 'connectors.oauth2_connection.create']) {
  contracts[operation] = async cell => {
    await grantStandaloneManager(cell);
    const { accountId, projectId } = cell;
    const slug = `matrix-oauth-${crypto.randomUUID().slice(0, 8)}`;
    const [connector] = await db.insert(connectors).values({ accountId, projectId, slug, name: 'Synthetic OAuth application', providerType: 'http', config: { baseUrl: 'https://oauth.example.test', auth: { type: 'none' } } }).returning({ id: connectors.connectorId });
    if (!connector) throw new Error('Missing synthetic connector');
    const create = operation === 'connectors.oauth2_connection.create';
    const read = operation === 'connections.oauth2.application.get';
    const connectionId = crypto.randomUUID();
    const identity = { accountId, projectId, connectorId: connector.id, connectionId };
    if (!create) await db.insert(connectorConnections).values({ ...identity, ownerType: 'project', ownerId: null, label: 'Synthetic shared OAuth account', status: 'active' });
    if (read) await saveOAuth2Application(identity, application, cell.userId);
    const stored = () => db.select({ id: connectorConnections.connectionId, ownerType: connectorConnections.ownerType, ownerId: connectorConnections.ownerId, isDefault: connectorConnections.isDefault })
      .from(connectorConnections).where(eq(connectorConnections.connectorId, connector.id));
    const storedConfig = () => db.select({ configEnc: connectionOAuthApplications.configEnc }).from(connectionOAuthApplications).where(eq(connectionOAuthApplications.connectionId, connectionId));
    const before = await stored();
    const configBefore = await storedConfig();
    const unchanged = async () => {
      expect(await stored()).toEqual(before);
      expect(await storedConfig()).toEqual(configBefore);
    };
    const success = async (result: Response) => {
      expect(result.status).toBe(200);
      const output = await result.json();
      if (create) {
        expect(output).toEqual({ connection_id: expect.any(String) });
        // A sole shared account is the effective default without a pinned flag.
        expect(await stored()).toEqual([{ id: output.connection_id, ownerType: 'project', ownerId: null, isDefault: false }]);
        expect(await storedConfig()).toEqual([]);
      } else if (read) {
        expect(output).toEqual(view);
        await unchanged();
      } else {
        expect(output).toEqual({ ok: true });
        expect(await stored()).toEqual(before);
        const [row] = await storedConfig();
        expect(row?.configEnc).toEqual(expect.any(String));
        expect(row?.configEnc).not.toContain(application.client_secret);
        expect((await loadOAuth2Application(connectionId))?.application).toEqual(application);
      }
    };
    const missingMembership = cell.role === 'none' && cell.caller !== 'service-account';
    const mayManage = cell.caller === 'service-account' || ['named-agent', 'child', 'cron'].includes(cell.caller) || cell.role === 'owner' || cell.role === 'manager';
    const status = missingMembership ? 403 : mayManage ? 200 : create ? 403 : 404;
    const denial = missingMembership
      ? cell.caller === 'person' || cell.caller === 'my-kortix'
        ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
        : { error: true, status: 403, message: 'You do not have access to this workspace' }
      : { error: create ? 'Forbidden' : 'Not found' };
    const result = await cell.request(operation, create ? { params: { slug } } : { params: { connectionId }, ...(!read ? { body: application } : {}) });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(result.status).toBe(403);
      expect(await result.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(result, operation);
      await unchanged();
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
      else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else {
        replay = null;
        await cell.runHeldCall(id);
        if (status === 200) {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
          await success(replayed());
          return;
        }
        expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${status}`) } });
      }
    } else if (status === 200) {
      await success(result);
      return;
    } else {
      expect(result.status, operation).toBe(status);
      expect(await result.json(), operation).toMatchObject(denial);
    }
    await unchanged();
  };
}
registerAuthorizationMatrix('connections-oauth-application', contracts, { repoUrl: 'file:///nonexistent/oauth-application-matrix.git' });
