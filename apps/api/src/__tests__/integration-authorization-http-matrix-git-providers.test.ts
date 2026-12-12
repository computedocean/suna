import { afterAll, expect, spyOn } from 'bun:test';
import { connectionCredentials, connectionOAuthSessions, connectorConnections, connectors } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Seed an encrypted synthetic provider credential, not an authorization substitute.
import { encryptProjectSecret } from '../projects/secrets';
import * as oauth from '../connectors/kortix-oauth-clients';
import * as egress from '../shared/ssrf-guard';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only the provider transport and instance OAuth configuration are inert.
// Real handlers, admin membership, credential scoping and OAuth writes run.
const clients = spyOn(oauth, 'kortixOAuthClients').mockReturnValue(new Map([
  ['gitlab', { client_id: 'synthetic-client', client_secret: 'synthetic-secret' }],
]));
const repository = { id: 17, name: 'fixture', path_with_namespace: 'synthetic/fixture', http_url_to_repo: 'https://gitlab.com/synthetic/fixture.git', default_branch: 'main', visibility: 'private' };
const transport = spyOn(egress, 'safeEgressFetch').mockImplementation(async (url, init) => {
  expect(url).toBe('https://gitlab.com/api/v4/projects' + (init?.method === 'POST' ? '' : '?membership=true&per_page=100'));
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-provider-token');
  if (init?.method === 'POST') {
    expect(JSON.parse(String(init.body))).toEqual({ name: 'fixture', visibility: 'private' });
    return Response.json(repository);
  }
  return Response.json([repository]);
});
afterAll(() => { clients.mockRestore(); transport.mockRestore(); });
const repoAnswer = { id: '17', name: 'fixture', full_name: 'synthetic/fixture', clone_url: repository.http_url_to_repo, default_branch: 'main', private: true };
// replica-local: the test process keeps only its own seeded connection ids.
const connections = new Map<string, string>();
async function connection(cell: AuthorizationMatrixCell) {
  const existing = connections.get(cell.projectId);
  if (existing) return existing;
  const [connector] = await db.insert(connectors).values({ projectId: cell.projectId, accountId: cell.accountId, slug: 'git-hosting-gitlab', name: 'Synthetic GitLab', providerType: 'http', config: { baseUrl: 'https://gitlab.com/api/v4', gitHostingProvider: 'gitlab' } }).returning();
  if (!connector) throw new Error('No synthetic provider connector');
  const [row] = await db.insert(connectorConnections).values({ connectorId: connector.connectorId, projectId: cell.projectId, accountId: cell.accountId, ownerType: 'project', label: 'Synthetic GitLab', status: 'active' }).returning();
  if (!row) throw new Error('No synthetic provider connection');
  await db.insert(connectionCredentials).values({ connectorId: connector.connectorId, connectionId: row.connectionId, kind: 'api_key', valueEnc: encryptProjectSecret(cell.projectId, 'synthetic-provider-token'), createdBy: cell.userId });
  connections.set(cell.projectId, row.connectionId);
  return row.connectionId;
}

async function call(cell: AuthorizationMatrixCell, id: string, input: NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>, positive: (response: Response) => Promise<void>) {
  const before = transport.mock.calls.length;
  const response = await cell.request(id, input);
  if (cell.sessionCaller) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: id });
  } else if (cell.caller === 'person' && cell.role === 'owner') {
    expect(response.status, await response.clone().text()).toBe(200);
    await positive(response);
    return;
  } else {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: expect.anything() });
  }
  expect(transport.mock.calls.length).toBe(before);
}

registerAuthorizationMatrix('git-human-provider-admin', {
  'git.providers.list': async cell => {
    const id = await connection(cell);
    await call(cell, 'git.providers.list', {}, async response => {
      expect(await response.json()).toMatchObject({ providers: expect.arrayContaining([expect.objectContaining({ provider: 'gitlab', configured: true, connected: true, connection_id: id })]) });
    });
  },
  'git.providers.repositories.list': async cell => {
    const id = await connection(cell);
    await call(cell, 'git.providers.repositories.list', { params: { provider: 'gitlab' }, query: { connection_id: id, query: 'fixture' } }, async response => { expect(await response.json()).toEqual({ repositories: [repoAnswer] }); });
  },
  'git.providers.repositories.create': async cell => {
    const id = await connection(cell);
    await call(cell, 'git.providers.repositories.create', { params: { provider: 'gitlab' }, body: { connection_id: id, name: 'fixture' } }, async response => { expect(await response.json()).toEqual({ repository: repoAnswer }); });
  },
  'git.providers.connect': async cell => {
    const id = await connection(cell);
    const before = await db.select().from(connectionOAuthSessions).where(eq(connectionOAuthSessions.connectionId, id));
    await call(cell, 'git.providers.connect', { params: { provider: 'gitlab' }, body: {} }, async response => {
      const body = await response.json();
      const url = new URL(body.authorization_url);
      expect(body.connection_id).toBe(id);
      expect(url.origin + url.pathname).toBe('https://gitlab.com/oauth/authorize');
      expect(url.searchParams.get('client_id')).toBe('synthetic-client');
      expect(url.searchParams.get('code_challenge')).toBeTruthy();
      expect(response.headers.get('set-cookie')).toContain('kortix_oauth_');
    });
    const after = await db.select().from(connectionOAuthSessions).where(eq(connectionOAuthSessions.connectionId, id));
    if (cell.caller === 'person' && cell.role === 'owner') expect(after).toHaveLength(before.length + 1);
    else expect(after).toEqual(before);
  },
});
