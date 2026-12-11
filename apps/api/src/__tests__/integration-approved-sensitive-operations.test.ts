import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { accountMembers, accountTokens, connectorHeldCalls, creditAccounts, gatewayApiKeys, projectSessions, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { createAccountToken } from '../repositories/account-tokens';
import { createGatewayKey } from '../llm-gateway/gateway-keys';
import { getWorkspace, asWorkspaceId } from '../workspaces/surface';
import { insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';
import { browserSession } from './helpers/browser-session';

const grants = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({ ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
const stripeUpdates: Array<{ id: string; cancel_at_period_end: boolean }> = [];
mock.module('../shared/stripe', () => ({ getStripe: () => ({ subscriptions: {
  update: async (id: string, input: { cancel_at_period_end: boolean }) => {
    stripeUpdates.push({ id, cancel_at_period_end: input.cancel_at_period_end });
    return { status: 'active', cancel_at: 1893456000 };
  },
} }) }));
const { app } = await import('../app');
const { runHeldCall } = await import('../connectors/held-call-run');
const { ensurePlatformConnectors } = await import('../connectors/kortix-agent/ensure');

const seeded: SeededProject[] = [];
const browsers: Array<Awaited<ReturnType<typeof browserSession>>> = [];
const billingWasEnabled = config.KORTIX_BILLING_INTERNAL_ENABLED;
beforeAll(() => {
  localTestDatabaseUrl();
  config.KORTIX_BILLING_INTERNAL_ENABLED = true;
});
afterAll(async () => {
  config.KORTIX_BILLING_INTERNAL_ENABLED = billingWasEnabled;
  await removeSeeded(seeded);
  for (const browser of browsers.reverse()) await browser.dispose();
});

async function fixture(label: string, role: 'owner' | 'admin' = 'owner') {
  const workspace = await seedProject(label);
  seeded.push(workspace);
  const { project_id: project, account_id: account } = workspace;
  const user = crypto.randomUUID();
  const session = crypto.randomUUID();
  const person = await browserSession(user);
  browsers.push(person);
  await insertIntoView(db, accountMembers, { userId: user, accountId: account, accountRole: role, isSuperAdmin: false });
  await db.insert(projectSessions).values({ sessionId: session, accountId: account, projectId: project, branchName: session,
    createdBy: user, status: 'running', origin: 'user', initiatorType: 'member', initiatorId: user });
  await db.insert(sessionSandboxes).values({ sandboxId: session, sessionId: session, accountId: account, projectId: project, status: 'active' });
  const agent = await createAccountToken({ accountId: account, projectId: project, userId: user, sessionId: session,
    name: label, onBehalfOfUserId: user, agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all' } });
  await ensurePlatformConnectors(project, ['kortix']);
  return { workspace, project, account, user, agent: agent.secretKey, tokenId: agent.tokenId, person: person.token };
}

const request = (method: string, path: string, token: string, body?: unknown) => app.request(`/v1${path}`, {
  method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function held(response: Response): Promise<string> {
  expect(response.status).toBe(202);
  const pending = await response.json();
  const { execution_id: id } = pending;
  expect(pending).toMatchObject({ status: 'pending_approval', runs_on_approval: true });
  if (typeof id !== 'string') throw new Error('No approval execution id');
  return id;
}

async function approve(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  const decision = await request('POST', `/workspaces/${f.project}/approvals/${id}`, f.person, { decision: 'approve' });
  expect({ status: decision.status, response: await decision.json() }).toEqual({ status: 200, response: { ok: true } });
  await runHeldCall(id);
  const [row] = await db.select({ state: connectorHeldCalls.state }).from(connectorHeldCalls).where(eq(connectorHeldCalls.executionId, id));
  return row?.state;
}

test('approved gateway-key revocation is workspace-scoped and raw minting stays person-only', async () => {
  const f = await fixture('approved-gateway-revocation');
  const foreign = await fixture('foreign-gateway-revocation');
  const key = await createGatewayKey({ accountId: f.account, projectId: f.project, createdBy: f.user, name: 'synthetic-key' });
  const path = `/workspaces/${f.project}/gateway/keys`;
  const id = await held(await request('DELETE', `${path}/${key.key_id}`, f.agent));
  const readStatus = async () => (await db.select({ status: gatewayApiKeys.status }).from(gatewayApiKeys).where(eq(gatewayApiKeys.keyId, key.key_id)))[0]?.status;
  expect(await readStatus()).toBe('active');
  expect((await request('DELETE', `/workspaces/${foreign.project}/gateway/keys/${key.key_id}`, f.agent)).status).toBe(403);
  expect(await approve(f, id)).toBe('ok');
  expect(await readStatus()).toBe('revoked');
  expect((await request('POST', path, f.agent, { name: 'must-not-mint' })).status).toBe(403);
});

test('subscription cancellation and reactivation require exact approval; the provider sees one call per approval', async () => {
  const f = await fixture('approved-billing');
  const other = await fixture('foreign-billing');
  const subscription = 'sub_fixture_approval';
  await db.insert(creditAccounts).values({ accountId: f.account, stripeSubscriptionId: subscription, paymentStatus: 'active' });
  const cancel = '/billing/cancel-subscription';
  const activate = '/billing/reactivate-subscription';
  expect((await request('POST', cancel, f.agent, { account_id: other.account, subscription_id: subscription })).status).toBe(403);
  const args = { account_id: f.account, subscription_id: subscription };
  const staleId = await held(await request('POST', cancel, f.agent, { ...args, subscription_id: 'sub_replaced' }));
  expect(await approve(f, staleId)).toBe('error');
  const cancelId = await held(await request('POST', cancel, f.agent, args));
  expect(stripeUpdates).toEqual([]);
  expect(await approve(f, cancelId)).toBe('ok');
  await runHeldCall(cancelId);
  expect(stripeUpdates).toEqual([{ id: subscription, cancel_at_period_end: true }]);
  const activateId = await held(await request('POST', activate, f.agent, args));
  expect(await approve(f, activateId)).toBe('ok');
  expect(stripeUpdates).toEqual([{ id: subscription, cancel_at_period_end: true }, { id: subscription, cancel_at_period_end: false }]);
});

test('an approved workspace close still requires an owner and revokes only the target workspace credentials', async () => {
  const admin = await fixture('close-admin', 'admin');
  expect(await approve(admin, await held(await request('DELETE', `/workspaces/${admin.project}`, admin.agent)))).toBe('error');
  expect((await getWorkspace(asWorkspaceId(admin.project)))?.lifecycle).toBe('active');
  const owner = await fixture('close-owner');
  const id = await held(await request('DELETE', `/workspaces/${owner.project}`, owner.agent));
  expect((await getWorkspace(asWorkspaceId(owner.project)))?.lifecycle).toBe('active');
  expect(await approve(owner, id)).toBe('ok');
  expect((await getWorkspace(asWorkspaceId(owner.project)))?.lifecycle).toBe('closing');
  const tokenStatus = async (id: string) => (await db.select({ status: accountTokens.status }).from(accountTokens).where(eq(accountTokens.tokenId, id)))[0]?.status;
  expect(await tokenStatus(owner.tokenId)).toBe('revoked');
  expect(await tokenStatus(admin.tokenId)).toBe('active');
}, 30_000);
