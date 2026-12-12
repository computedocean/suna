import { afterAll, expect, mock, spyOn } from 'bun:test';
import { connectors } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

const domain = 'synthetic-catalog.example.test';
const url = `https://${domain}/mcp`;
const marker = 'synthetic-internal-note';
const direct = { id: 'synthetic-catalog-mcp', kind: 'mcp', slug: 'synthetic-catalog', name: 'Synthetic Catalog',
  domain, connectUrl: url, categories: ['productivity'], feeds: ['curated'], popularity: 80 };
const rawToolkits = [
  { slug: 'synthetic-catalog', name: 'Synthetic Catalog MCP', no_auth: true,
    meta: { description: 'Synthetic catalogue entry', categories: [{ id: 'productivity', name: 'Productivity' }], internalNote: marker } },
  { slug: 'synthetic-journal', name: 'Synthetic Journal', no_auth: true,
    meta: { description: 'Synthetic catalogue entry', categories: [{ id: 'productivity', name: 'Productivity' }] } },
];

// Only the catalogue index is served. Never delegate an unexpected URL to fetch.
const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
  async (input: Parameters<typeof fetch>[0]) => {
    const address = input instanceof Request ? input.url : String(input);
    if (address !== 'https://integrations.sh/api.json') throw new Error('Unexpected network request in catalogue fixture');
    return Response.json({ data: [{ ...direct, internalNote: marker }] });
  },
  { preconnect: () => { throw new Error('Network preconnect is not allowed in catalogue fixture'); } },
));
afterAll(() => {
  const addresses = network.mock.calls.map(([input]) => input instanceof Request ? input.url : String(input));
  network.mockRestore();
  expect(addresses).toContain('https://integrations.sh/api.json');
  // The shared PAT fixture also tries its configured dead-loopback JWKS URL.
  expect(addresses.filter(address => address !== 'http://127.0.0.1:1/auth/v1/.well-known/jwks.json'))
    .toEqual(['https://integrations.sh/api.json']);
});

const { composioCatalogPage } = await import('../connectors/composio');
const { composioCatalogSections, setComposioRestClientForTest } = await import('../connectors/composio-catalog-search');
const catalogClient = { toolkits: { list: async () => ({ items: rawToolkits }) } };
setComposioRestClientForTest(catalogClient);
afterAll(() => setComposioRestClientForTest(null));
const noProviderOperation = async (): Promise<never> => { throw new Error('Fixture supports catalogue reads only'); };
const runtime = { sessions: { create: noProviderOperation, use: noProviderOperation } };
const adapter = await import('../connectors/db-deps-connect');
// Supply only the external catalogue provider. Real auth, query parsing,
// catalogue normalization, grouping, installed SQL and serialization still run.
mock.module('../connectors/db-deps-connect', () => ({
  ...adapter,
  loadComposioAdapter: async (): ReturnType<typeof adapter.loadComposioAdapter> => ({
    composioConfigured: () => true,
    composioCatalogPage: input => composioCatalogPage({ ...input, catalogClient, runtime }),
    composioCatalogSections: input => composioCatalogSections({ ...input, catalogClient }),
    composioConnectUrl: noProviderOperation,
    finalizeComposioConnection: noProviderOperation,
  }),
}));

const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
// eslint-disable-next-line kortix-api/layers -- Integration test observes actual assembled HTTP replay.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replay: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replay = response.clone();
  return response;
});

const installedCard = { id: direct.id, kind: 'mcp', name: direct.name, domain, mcpUrl: url, installed: ['synthetic-installed'] };
const managedCard = { slug: 'synthetic-catalog', name: 'Synthetic Catalog MCP', logo: null,
  description: 'Synthetic catalogue entry', categories: ['productivity'], isNoAuth: true, connected: false,
  directId: direct.id, directMcpUrl: url };
const contracts = {
  'connectors.discover.list': { query: { q: direct.name, kind: 'mcp', limit: 1 },
    expected: { items: [installedCard], total: 1, hasMore: false, degraded: [] } },
  'connectors.discover.sections.list': { query: { kind: 'mcp', perCategory: 24, maxCategories: 40 },
    expected: { popular: expect.arrayContaining([expect.objectContaining(installedCard)]), degraded: [], sections: expect.arrayContaining([expect.objectContaining({
      key: 'productivity', label: 'Productivity', items: expect.arrayContaining([expect.objectContaining(installedCard)]),
    })]) } },
  'connectors.connect.toolkits.list': { query: { q: 'Synthetic Catalog', limit: 1 },
    expected: { items: [managedCard], cursor: 'MQ', totalPages: 2 } },
  'connectors.connect.sections.list': { query: { perCategory: 1, maxCategories: 1 },
    expected: { provider: 'composio', categories: [{ key: 'productivity', label: 'Productivity', count: 2 }],
      sections: [{ key: 'productivity', label: 'Productivity', total: 2, toolkits: [managedCard] }] } },
};

const tests: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const [operation, { query, expected }] of Object.entries(contracts)) tests[operation] = async cell => {
  const stored = () => db.select().from(connectors).where(eq(connectors.projectId, cell.projectId)).orderBy(connectors.connectorId);
  if (!(await stored()).some(row => row.slug === 'synthetic-installed')) {
    await db.insert(connectors).values([
      { accountId: cell.accountId, projectId: cell.projectId, slug: 'synthetic-installed', name: 'Synthetic renamed profile',
        providerType: 'mcp', config: { url: `${url}/#ignored-fragment`, internalNote: marker } },
      { accountId: cell.accountId, projectId: cell.projectId, slug: 'synthetic-same-name', name: direct.name,
        providerType: 'mcp', config: { url: `${url}?variant=other`, internalNote: marker } },
    ]);
  }
  const before = await stored();
  const allowed = ['named-agent', 'child', 'cron'].includes(cell.caller) ||
    (cell.caller !== 'service-account' && ['owner', 'manager'].includes(cell.role));
  const success = async (result: Response) => {
    expect(result.status, operation).toBe(200);
    const output = await result.json();
    expect(output, operation).toMatchObject(expected);
    const serialized = JSON.stringify(output);
    expect(serialized).not.toContain(marker);
    expect(serialized).not.toContain('synthetic-same-name');
    if (operation.startsWith('connectors.connect.')) expect(serialized).not.toContain('synthetic-installed');
  };
  const response = await cell.request(operation, { query });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await stored()).toEqual(before);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
    else {
      replay = null;
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') {
        expect(replay).toBeNull();
        expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      } else if (allowed) {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        if (!replay) throw new Error('Missing approved catalogue HTTP replay');
        await success(replay);
      } else {
        expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    }
  } else if (allowed) await success(response);
  else {
    expect(response.status, operation).toBe(403);
    expect(await response.json()).toMatchObject(cell.role === 'none' && cell.caller !== 'service-account'
      ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
      : { code: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
        action: 'project.connector.write', workspace_action: 'workspace.connector.write' });
  }
  expect(await stored()).toEqual(before);
};

registerAuthorizationMatrix('connections-catalog', tests, { repoUrl: 'file:///nonexistent/synthetic-connector-catalog.git' });
