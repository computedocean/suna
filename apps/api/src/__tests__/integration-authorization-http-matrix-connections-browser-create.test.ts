import { afterAll, expect } from 'bun:test';

// Synthetic configuration precedes the assembled application's import.
// eslint-disable-next-line no-restricted-properties -- Fake provider transport only.
process.env.PLATINUM_API_URL = 'https://platinum.invalid';
// eslint-disable-next-line no-restricted-properties -- No live provider credential enters this suite.
process.env.PLATINUM_API_KEY = 'synthetic-browser-create-matrix';
const { browserAccounts, browserAccountRuns, connectorConnections, connectors } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { setPlatinumBrowsersFetchForTests } = await import('../connectors/kortix-agent/browser/platinum');
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const calls: string[] = [];
setPlatinumBrowsersFetchForTests(async (input, init) => {
  const key = `${init?.method ?? 'GET'} ${new URL(input).pathname}`;
  calls.push(key);
  if (key === 'POST /v1/browsers/profiles') return Response.json({ id: `bpf_${crypto.randomUUID()}` }, { status: 201 });
  // Connect persists the lease and idempotent create intent without opening a
  // browser, minting a link or navigating a page. The person can retry later.
  if (key === 'POST /v1/browsers') return Response.json({ error: 'The template is being copied', code: 'template_not_resident', state: 'replicating', retry_after_s: 15 }, { status: 409 });
  if (key === 'GET /v1/browsers') return Response.json({ rows: [], total: 0 });
  if (/^DELETE \/v1\/browsers\/profiles\/bpf_/.test(key)) return Response.json({ deleted: true });
  if (/^POST \/v1\/browsers\/brw_[^/]+\/save-profile$/.test(key)) return Response.json({ cookie_count: 1, origins: ['https://example.test'] });
  if (/^GET \/v1\/browsers\/brw_[^/]+$/.test(key)) return Response.json({ status: 'running', usage: { running_seconds: 0, residential_bytes: 0 } });
  if (/^DELETE \/v1\/browsers\/brw_[^/]+$/.test(key)) return Response.json({ status: 'deleted' });
  throw new Error(`Unexpected provider call: ${key}`);
});
afterAll(() => setPlatinumBrowsersFetchForTests(null));

async function connector(cell: AuthorizationMatrixCell) {
  const [row] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId,
    slug: `synthetic-browser-${crypto.randomUUID().slice(0, 8)}`, name: 'Synthetic browser', providerType: 'mcp', config: { url: 'https://agent.mcp.kortix.com/browser' },
  }).returning({ id: connectors.connectorId });
  if (!row) throw new Error('Missing fixture browser connector');
  return row.id;
}

function denied(cell: AuthorizationMatrixCell) {
  return cell.sessionCaller || cell.caller === 'service-account' || cell.role === 'none';
}

async function requireRefusal(cell: AuthorizationMatrixCell, operation: string, response: Response) {
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject(cell.sessionCaller ? { code: 'operation_not_for_agents', operation }
    : cell.caller === 'service-account' ? { code: 'browser_account_people_only' } : { code: 'workspace_access_denied' });
}

async function readAccount(cell: AuthorizationMatrixCell, connectionId: string) {
  const response = await cell.request('browser_accounts.get', { params: { connectionId } });
  expect(response.status).toBe(200);
  const account = await response.json();
  expect(JSON.stringify(account)).not.toMatch(/platinum_profile_id|live_url|cdp_url|password|cookie/);
  return account;
}

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {
  'browser_accounts.create': async cell => {
    await connector(cell);
    const stored = () => db.select().from(browserAccounts).where(eq(browserAccounts.projectId, cell.projectId));
    const before = await stored();
    const connections = () => db.select().from(connectorConnections).where(eq(connectorConnections.projectId, cell.projectId));
    const connectionsBefore = await connections();
    const callsBefore = calls.length;
    const response = await cell.request('browser_accounts.create', { body: { owner: 'me', label: 'Synthetic blank account', settings: { proxy: 'none', country: 'DE' } } });
    if (denied(cell)) {
      await requireRefusal(cell, 'browser_accounts.create', response);
      expect(await stored()).toEqual(before);
      expect(calls.length).toBe(callsBefore);
      expect(await connections()).toEqual(connectionsBefore);
      return;
    }
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toMatchObject({ account: { label: 'Synthetic blank account', owner_type: 'member', owner_id: cell.userId,
      site: { origin: 'about:blank', start_url: 'about:blank' }, state: 'connected', in_use: null,
      country: 'DE', settings: { proxy: 'none', country: 'DE' }, last_saved_at: null }, connect: { status: 'not_needed' } });
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ connectionId: body.account.connection_id, state: 'connected', siteOrigin: 'about:blank', startUrl: 'about:blank',
      createdBy: cell.userId, platinumProfileId: expect.stringMatching(/^bpf_/), platinumBrowserId: null, pendingBrowserKey: null, leaseHolder: null });
    expect(await readAccount(cell, body.account.connection_id)).toEqual(body.account);
    expect(calls.slice(callsBefore)).toEqual(['POST /v1/browsers/profiles']);
    expect(await db.select().from(browserAccountRuns).where(eq(browserAccountRuns.projectId, cell.projectId))).toEqual([]);
    // Shared-account creation requires management, unlike one's own account.
    const shared = await cell.request('browser_accounts.create', { body: { owner: 'workspace', label: 'Synthetic shared blank' } });
    expect(shared.status).toBe(cell.role === 'member' ? 403 : 201);
    if (cell.role === 'member') {
      expect(await shared.json()).toMatchObject({ code: 'browser_account_forbidden' });
      expect(await stored()).toEqual(rows);
    } else {
      const created = await shared.json();
      expect(created).toMatchObject({ account: { owner_type: 'project', owner_id: null, state: 'connected' }, connect: { status: 'not_needed' } });
      expect(await readAccount(cell, created.account.connection_id)).toEqual(created.account);
    }
  },
};

for (const operation of ['browser_accounts.connect', 'browser_accounts.connect.cancel', 'browser_accounts.connect.complete']) {
  contracts[operation] = async cell => {
    const connectorId = await connector(cell);
    const [connection] = await db.insert(connectorConnections).values({ accountId: cell.accountId, projectId: cell.projectId, connectorId,
      ownerType: 'member', ownerId: cell.userId, label: 'Synthetic private account', status: 'active',
    }).returning({ id: connectorConnections.connectionId });
    if (!connection) throw new Error('Missing fixture connection');
    const completing = operation === 'browser_accounts.connect.complete';
    const cancelling = operation === 'browser_accounts.connect.cancel';
    const browserId = `brw_${crypto.randomUUID()}`;
    const [row] = await db.insert(browserAccounts).values({ accountId: cell.accountId, projectId: cell.projectId, connectorId,
      connectionId: connection.id, siteOrigin: 'about:blank', startUrl: 'about:blank', country: 'DE', settings: { proxy: 'none' },
      state: 'connecting', createdBy: cell.userId, platinumProfileId: `bpf_${crypto.randomUUID()}`,
      ...(completing || cancelling ? { leaseKind: 'connect', leaseHolder: `user:${cell.userId}`, leaseExpiresAt: new Date(Date.now() + 60_000) } : {}),
      ...(completing ? { platinumBrowserId: browserId } : {}),
      ...(cancelling ? { pendingBrowserKey: `synthetic-${crypto.randomUUID()}` } : {}),
    }).returning();
    if (!row) throw new Error('Missing fixture browser account');
    if (completing) await db.insert(browserAccountRuns).values({ browserAccountId: row.browserAccountId, accountId: cell.accountId,
      projectId: cell.projectId, userId: cell.userId, purpose: 'connect', platinumBrowserId: browserId });
    const stored = () => db.select().from(browserAccounts).where(eq(browserAccounts.browserAccountId, row.browserAccountId));
    const before = await stored();
    const runs = () => db.select().from(browserAccountRuns).where(eq(browserAccountRuns.browserAccountId, row.browserAccountId));
    const runsBefore = await runs();
    const callsBefore = calls.length;
    if (!denied(cell)) {
      // A different person's private account stays opaque, even to a manager.
      await db.update(connectorConnections).set({ ownerId: crypto.randomUUID() }).where(eq(connectorConnections.connectionId, connection.id));
      const foreign = await cell.request(operation, { params: { connectionId: connection.id } });
      expect(foreign.status).toBe(404);
      expect(await foreign.json()).toMatchObject({ code: 'browser_account_not_found' });
      expect(await stored()).toEqual(before);
      expect(await runs()).toEqual(runsBefore);
      expect(calls.length).toBe(callsBefore);
      await db.update(connectorConnections).set({ ownerId: cell.userId }).where(eq(connectorConnections.connectionId, connection.id));
    }
    const response = await cell.request(operation, { params: { connectionId: connection.id } });
    if (denied(cell)) {
      await requireRefusal(cell, operation, response);
      expect(await stored()).toEqual(before);
      expect(await runs()).toEqual(runsBefore);
      expect(calls.length).toBe(callsBefore);
      return;
    }
    expect(response.status).toBe(200);
    const body = await response.json();
    if (cancelling) {
      expect(body).toEqual({ account: null });
      expect(await stored()).toEqual([]);
      expect((await db.select({ status: connectorConnections.status }).from(connectorConnections).where(eq(connectorConnections.connectionId, connection.id)))[0]).toEqual({ status: 'revoked' });
      const read = await cell.request('browser_accounts.get', { params: { connectionId: connection.id } });
      expect(read.status).toBe(404);
      expect(calls.slice(callsBefore)).toEqual(['GET /v1/browsers', 'GET /v1/browsers', `DELETE /v1/browsers/profiles/${row.platinumProfileId}`]);
    } else if (completing) {
      expect(body).toMatchObject({ account: { state: 'connected', in_use: null }, saved: { cookie_count: 1, origins: ['https://example.test'] } });
      expect(body.account.last_saved_at).toEqual(expect.any(String));
      expect((await stored())[0]).toMatchObject({ state: 'connected', leaseHolder: null, leaseKind: null, platinumBrowserId: null, pendingBrowserKey: null, lastSavedAt: expect.any(Date) });
      expect(await readAccount(cell, connection.id)).toEqual(body.account);
      expect((await runs())[0]).toMatchObject({ closedAt: expect.any(Date), closeReason: 'connected' });
      expect(calls.slice(callsBefore)).toEqual([`POST /v1/browsers/${browserId}/save-profile`, `GET /v1/browsers/${browserId}`, `DELETE /v1/browsers/${browserId}`]);
    } else {
      expect(body).toEqual({ status: 'starting', retry_after_ms: 15_000, preparing_region: true });
      const [intent] = await stored();
      expect(intent).toMatchObject({ state: 'connecting', leaseKind: 'connect', leaseHolder: `user:${cell.userId}`, leaseExpiresAt: expect.any(Date),
        pendingBrowserKey: expect.stringMatching(/^kortix-connect-/), platinumBrowserId: null });
      expect(await readAccount(cell, connection.id)).toMatchObject({ state: 'connecting', in_use: { by: 'connect', holder_is_you: true } });
      expect(await runs()).toEqual([]);
      expect(calls.slice(callsBefore)).toEqual(['POST /v1/browsers']);
    }
  };
}

registerAuthorizationMatrix('connections-browser-create', contracts, { repoUrl: 'file:///nonexistent/browser-create-matrix.git', metadata: { experimental: { platinum_browser: true } } });
