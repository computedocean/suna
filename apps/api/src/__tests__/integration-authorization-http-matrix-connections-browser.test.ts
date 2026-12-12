import { afterAll, expect } from 'bun:test';

// Only the provider transport is inert. Real routes, auth, feature gating,
// ownership, settings parsing and persisted rows remain in the application.
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_URL = 'https://platinum.invalid';
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_KEY = 'synthetic-browser-matrix';
const { browserAccounts, connectorConnections, connectors } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { setPlatinumBrowsersFetchForTests } = await import('../connectors/kortix-agent/browser/platinum');
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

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

const providerCalls: string[] = [];
setPlatinumBrowsersFetchForTests(async (input, init) => {
  const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
  providerCalls.push(key);
  if (key === 'GET /v1/regions') return Response.json([{ region: 'eu-test', label: 'Synthetic Europe' }, { region: 'us-test', label: 'Synthetic US' }]);
  if (key === 'GET /v1/browsers') return Response.json({ rows: [], total: 0 });
  throw new Error(`Unexpected provider call: ${key}`);
});
afterAll(() => setPlatinumBrowsersFetchForTests(null));

async function resource(cell: AuthorizationMatrixCell) {
  const [connector] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId,
    slug: `matrix-browser-${crypto.randomUUID().slice(0, 8)}`, name: 'Synthetic browser', providerType: 'mcp',
    config: { url: 'https://agent.mcp.kortix.com/browser' },
  }).returning({ id: connectors.connectorId });
  if (!connector) throw new Error('Missing browser connector');
  // Private to the fixture person, so a plain member is a genuine positive
  // owner control for updates and deletes; not a manager-only shared account.
  const [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId,
    connectorId: connector.id, ownerType: 'member', ownerId: cell.userId, label: 'Synthetic private browser', status: 'active',
  }).returning({ id: connectorConnections.connectionId });
  if (!connection) throw new Error('Missing browser connection');
  const [browser] = await db.insert(browserAccounts).values({ accountId: cell.accountId, projectId: cell.projectId,
    connectorId: connector.id, connectionId: connection.id, siteOrigin: 'https://login.example.test', startUrl: 'https://login.example.test/signin',
    country: 'US', state: 'connecting', createdBy: cell.userId,
  }).returning({ id: browserAccounts.browserAccountId });
  if (!browser) throw new Error('Missing browser account');
  return { connectionId: connection.id, browserId: browser.id };
}

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const operation of ['browser_accounts.list', 'browser_accounts.get', 'browser_accounts.update', 'browser_accounts.delete']) {
  contracts[operation] = async cell => {
    const seeded = await resource(cell);
    const callsBefore = providerCalls.length;
    const response = await cell.request(operation, { ...(operation === 'browser_accounts.list' ? {} : { params: { connectionId: seeded.connectionId } }),
      ...(operation === 'browser_accounts.update' ? { body: { settings: { country: 'DE', os: 'linux', proxy: 'none' } } } : {}),
    });
    const body = await response.json();
    const rows = () => db.select({ country: browserAccounts.country }).from(browserAccounts).where(eq(browserAccounts.browserAccountId, seeded.browserId));
    if (cell.sessionCaller || cell.caller === 'service-account' || cell.role === 'none') {
      expect(response.status).toBe(403);
      if (cell.sessionCaller) expect(body).toMatchObject({ code: 'operation_not_for_agents', operation });
      else if (cell.caller === 'service-account') expect(body).toMatchObject({ code: 'browser_account_people_only' });
      else expect(body).toMatchObject({ code: 'workspace_access_denied' });
      expect(await rows()).toEqual([{ country: 'US' }]);
      expect(providerCalls.length).toBe(callsBefore);
      return;
    }
    expect(response.status).toBe(200);
    const account = { connection_id: seeded.connectionId, label: 'Synthetic private browser', owner_type: 'member', owner_id: cell.userId,
      state: 'connecting', site: { origin: 'https://login.example.test', host: 'login.example.test', start_url: 'https://login.example.test/signin' } };
    if (operation === 'browser_accounts.delete') {
      expect(body).toEqual({ deleted: true });
      expect(await rows()).toEqual([]);
      expect((await db.select({ status: connectorConnections.status }).from(connectorConnections).where(eq(connectorConnections.connectionId, seeded.connectionId)))[0]).toEqual({ status: 'revoked' });
    } else if (operation === 'browser_accounts.update') {
      expect(body).toMatchObject({ account: { ...account, country: 'DE', settings: { country: 'DE', os: 'linux', proxy: 'none' } }, identity_changed: [], applies: 'next_open' });
      expect(await rows()).toEqual([{ country: 'DE' }]);
    } else if (operation === 'browser_accounts.list') {
      expect(body).toMatchObject({ accounts: expect.arrayContaining([expect.objectContaining(account)]),
        regions: [{ region: 'eu-test', label: 'Synthetic Europe' }, { region: 'us-test', label: 'Synthetic US' }],
      });
      expect(await rows()).toEqual([{ country: 'US' }]);
    } else {
      expect(body).toMatchObject(account);
      expect(await rows()).toEqual([{ country: 'US' }]);
    }
    expect(JSON.stringify(body)).not.toMatch(/platinum_profile_id|live_url|cdp_url|password/);
  };
}

contracts['browser_defaults.get'] = async cell => {
  const response = await cell.request('browser_defaults.get');
  const expected = { settings: '[object]', countries: '[array]', regions: '[array]' };
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'browser_defaults.get' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, 'browser_defaults.get');
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
    else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    else {
      replayResponse = null;
      await cell.runHeldCall(id);
      const final = await cell.held(id);
      expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      const preview = final?.outcome?.output_preview;
      if (typeof preview !== 'string') throw new Error('Missing browser defaults route outcome');
      expect(JSON.parse(preview)).toMatchObject({ status: 200, data: expected });
      expect(await replayJson()).toMatchObject({ settings: { proxy: 'auto', country: 'US', idle_minutes: 10, max_minutes: 240 } });
    }
  } else {
    expect(response.status).toBe(cell.role === 'none' && cell.caller !== 'service-account' ? 403 : 200);
    if (response.status === 200) expect(await response.json()).toMatchObject({ settings: { proxy: 'auto', country: 'US', idle_minutes: 10, max_minutes: 240 },
      countries: expect.arrayContaining(['US', 'DE']), regions: [{ region: 'eu-test', label: 'Synthetic Europe' }, { region: 'us-test', label: 'Synthetic US' }],
    });
    else expect(await response.json()).toMatchObject(cell.caller === 'person' || cell.caller === 'my-kortix'
      ? { code: 'workspace_access_denied' } : { error: true, status: 403, message: 'You do not have access to this workspace' });
  }
};

contracts['browser_defaults.set'] = async cell => {
  const stored = async () => (await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId)))[0]?.metadata;
  const before = await stored();
  const response = await cell.request('browser_defaults.set', { body: { settings: { country: 'DE', proxy: 'none', os: 'linux' } } });
  if (cell.sessionCaller || cell.caller === 'service-account') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'session_browser_people_only' });
    expect(await stored()).toEqual(before);
  } else if (cell.role !== 'owner' && cell.role !== 'manager') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject(cell.role === 'none' ? { code: 'workspace_access_denied' } : { action: 'project.settings.write' });
    expect(await stored()).toEqual(before);
  } else {
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ settings: { country: 'DE', proxy: 'none', os: 'linux' } });
    const read = await cell.request('browser_defaults.get');
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ settings: { country: 'DE', proxy: 'none', os: 'linux' } });
    expect(await stored()).not.toEqual(before);
  }
};

registerAuthorizationMatrix('connections-browser', contracts, { repoUrl: 'file:///nonexistent/browser-matrix.git', metadata: { experimental: { platinum_browser: true } } });
