/**
 * Real-Postgres contract: `kortix connectors accounts <slug>` (GET
 * .../connectors/:slug/accounts) lists the same accounts Settings → Connectors
 * shows, by the rule in `@kortix/sdk` (`listedConnectorAccounts`):
 *
 * - the server's empty shared slot (a placeholder row made with the connector,
 *   never signed in) is not an account and is not listed;
 * - the caller's own account whose sign-in did not finish IS listed, marked
 *   `sign_in_not_finished`, so the person can finish it instead of adding a
 *   second one;
 * - another member's private account is never listed.
 *
 * The call-denial account list keeps only accounts a call can run as.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, connectorConnections, connectors, projectSecrets, projects } from '@kortix/db';
import { eq } from 'drizzle-orm';

const { dbConnectorRouterDeps, makeDbGatewayDeps } = await import('../connectors/db-deps');
const { db } = await import('../shared/db');
const { writeSharedProjectSecret } = await import('../projects/secrets');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const GMAIL = crypto.randomUUID();
const NOTION = crypto.randomUUID();
const LINEAR = crypto.randomUUID();
const OTHERS_LINEAR = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const OTHER_MEMBER = crypto.randomUUID();
const SLOT = crypto.randomUUID();
const SIGNED_IN = crypto.randomUUID();
const PENDING_MINE = crypto.randomUUID();
const PENDING_OTHER = crypto.randomUUID();
const KEYED = crypto.randomUUID();
const KEYED_SHARED = crypto.randomUUID();
const GITHUB = crypto.randomUUID();
const GITHUB_PENDING = crypto.randomUUID();
const GITHUB_SIGNED_IN = crypto.randomUUID();

function list(slug: string) {
  return dbConnectorRouterDeps.listConnectorAccounts!({
    projectId: PROJECT,
    slug,
    userId: MEMBER,
    sessionId: null,
    agentPrincipal: null,
  });
}

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'accounts-listing-test' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'accounts-listing-test',
    repoUrl: 'https://example.test/accounts-listing.git',
  });
  await db.insert(connectors).values([
    {
      connectorId: GMAIL,
      accountId: ACCOUNT,
      projectId: PROJECT,
      slug: 'gmail',
      name: 'Gmail',
      providerType: 'composio',
      config: { app: 'gmail' },
    },
    {
      connectorId: NOTION,
      accountId: ACCOUNT,
      projectId: PROJECT,
      slug: 'notion-mcp',
      name: 'Notion',
      providerType: 'mcp',
      config: { url: 'https://mcp.example.test/mcp', auth: { type: 'oauth2' } },
    },
    {
      connectorId: LINEAR,
      accountId: ACCOUNT,
      projectId: PROJECT,
      slug: 'linear',
      name: 'Linear',
      providerType: 'composio',
      config: { app: 'linear' },
    },
    // An API-key MCP server whose key is a project secret bound to it (`kortix connectors secret`).
    {
      connectorId: KEYED,
      accountId: ACCOUNT,
      projectId: PROJECT,
      slug: 'keyed',
      name: 'Keyed',
      providerType: 'mcp',
      config: { url: 'https://keyed.example.test/mcp', auth: { type: 'api_key', in: 'header', name: 'X-Api-Key' } },
      authSecret: 'KEYED_API_KEY',
    },
    {
      connectorId: GITHUB,
      accountId: ACCOUNT,
      projectId: PROJECT,
      slug: 'github',
      name: 'GitHub',
      providerType: 'composio',
      config: { app: 'github' },
    },
  ]);
  await writeSharedProjectSecret({ projectId: PROJECT, name: 'KEYED_API_KEY', value: 'synthetic-key', scope: 'connector' });
  await db.insert(connectorConnections).values([
    // The workspace placeholder the server made with the connector.
    {
      connectionId: SLOT,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: GMAIL,
      ownerType: 'project',
      ownerId: null,
      label: 'Gmail',
      isDefault: true,
      metadata: { default_slot: 'project' },
    },
    // The caller's own signed-in Gmail.
    {
      connectionId: SIGNED_IN,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: GMAIL,
      ownerType: 'member',
      ownerId: MEMBER,
      label: 'Work',
      metadata: { connected_account_id: 'ca_test_work' },
    },
    // The caller's own MCP account: sign-in not finished.
    {
      connectionId: PENDING_MINE,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: NOTION,
      ownerType: 'member',
      ownerId: MEMBER,
      label: 'Notion',
      metadata: {},
    },
    // Another member's pending account: theirs only.
    {
      connectionId: PENDING_OTHER,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: NOTION,
      ownerType: 'member',
      ownerId: OTHER_MEMBER,
      label: 'Notion (theirs)',
      metadata: {},
    },
    // Another member's signed-in private Linear: the caller has none.
    {
      connectionId: OTHERS_LINEAR,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: LINEAR,
      ownerType: 'member',
      ownerId: OTHER_MEMBER,
      label: 'Linear',
      metadata: { connected_account_id: 'ca_test_theirs' },
    },
    // The shared account the bound key runs on: no credential row of its own.
    {
      connectionId: KEYED_SHARED,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: KEYED,
      ownerType: 'project',
      ownerId: null,
      label: 'Keyed',
      isDefault: true,
      metadata: { default_slot: 'project' },
    },
    // A shared Composio account whose sign-in was started and never recorded:
    // the gateway answers needs_auth for every call through it.
    {
      connectionId: GITHUB_PENDING,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: GITHUB,
      ownerType: 'project',
      ownerId: null,
      label: 'GitHub (pending)',
      metadata: { provider: 'composio', session_id: 'synthetic-session' },
    },
    {
      connectionId: GITHUB_SIGNED_IN,
      accountId: ACCOUNT,
      projectId: PROJECT,
      connectorId: GITHUB,
      ownerType: 'project',
      ownerId: null,
      label: 'GitHub (signed in)',
      metadata: { provider: 'composio', connected_account_id: 'ca_test_github' },
    },
  ]);
});

afterAll(async () => {
  await db.delete(connectorConnections).where(eq(connectorConnections.projectId, PROJECT));
  await db.delete(connectors).where(eq(connectors.projectId, PROJECT));
  await db.delete(projectSecrets).where(eq(projectSecrets.projectId, PROJECT));
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('connector accounts listing = the Settings → Connectors rule', () => {
  test('the empty workspace slot is not listed; a signed-in account is, as connected', async () => {
    const rows = await list('gmail');
    expect(rows.map((row) => [row.connection_id, row.status])).toEqual([[SIGNED_IN, 'connected']]);
  });

  test('a shared account that runs on the key bound to the connector is listed, as connected', async () => {
    const rows = await list('keyed');
    expect(rows.map((row) => [row.connection_id, row.owner_type, row.status])).toEqual([[KEYED_SHARED, 'project', 'connected']]);
  });

  test("the caller's own unfinished sign-in is listed; another member's is not", async () => {
    const rows = await list('notion-mcp');
    expect(rows.map((row) => [row.connection_id, row.label, row.status])).toEqual([
      [PENDING_MINE, 'Notion', 'sign_in_not_finished'],
    ]);
  });
});

describe('a shared Composio account says what the gateway will do', () => {
  test('an account with no recorded Composio sign-in is sign_in_not_finished, not connected', async () => {
    const rows = await list('github');
    expect(rows.map((row) => [row.connection_id, row.status])).toEqual([
      [GITHUB_SIGNED_IN, 'connected'],
      [GITHUB_PENDING, 'sign_in_not_finished'],
    ]);
  });

  test('the agents view marks only the signed-in account as connected', async () => {
    const reach = await dbConnectorRouterDeps.getConnectorAgentReach!(PROJECT, 'github', []);
    const byId = new Map(reach!.accounts.map((account) => [account.connection_id, account.connected]));
    expect(byId.get(GITHUB_SIGNED_IN)).toBe(true);
    expect(byId.get(GITHUB_PENDING)).toBe(false);
  });
});

describe('why a call found no account', () => {
  const explain = (slug: string) =>
    makeDbGatewayDeps({
      userId: MEMBER,
      accountId: ACCOUNT,
      projectId: PROJECT,
      sessionId: null,
      subject: { userId: MEMBER, groupIds: [] },
      agentGrant: null,
    }).explainMissingConnector!(PROJECT, slug);

  test('a signed-in account the caller cannot reach is connector_not_shared, not a sign-in prompt', async () => {
    expect(await explain('linear')).toBe('connector_not_shared');
  });

  test('no signed-in account anywhere stays connector_not_connected', async () => {
    expect(await explain('notion-mcp')).toBe('connector_not_connected');
  });
});
