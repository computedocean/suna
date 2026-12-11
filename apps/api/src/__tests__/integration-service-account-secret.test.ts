import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { type AgentGrant, accountMembers, accountTokens, accounts, connectorCalls, connectorHeldCalls, iamRoles, projectSecrets, projectSessions, projects, roleAssignments, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import type { Secret } from '@kortix/api-contract';
import { config } from '../config';
import { db } from '../shared/db';
import { type Actor } from '../iam/actor';
import { clearAuthorizeCaches } from '../iam/authorize';
import { createServiceAccountSecret } from '../projects/secrets/service-account';
import { decryptProjectSecret } from '../projects/secrets/envelope';
import { listResolvedProjectSecrets, materializeSecretDelivery } from '../projects/secrets';
import { resolveGrantedSecretSelection } from '../projects/secrets/grant-policy';
import { disableServiceAccount, validateServiceAccountToken } from '../repositories/service-accounts';
import { deleteFromView, insertIntoView } from './helpers/compat-views';
import { createAccountToken } from '../repositories/account-tokens';
import { browserSession } from './helpers/browser-session';

// No Git server in the DB lane. Keep the fixture's stored grants instead of
// reconciling against a remote manifest. Auth, policy and replay are real.
const grants = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({
  ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
const { app } = await import('../app');
const { runHeldCall } = await import('../connectors/held-call-run');
const { ensurePlatformConnectors } = await import('../connectors/kortix-agent/ensure');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const AGENT = crypto.randomUUID();
const SESSION = crypto.randomUUID();
const TOKEN = crypto.randomUUID();
const EXECUTION = crypto.randomUUID();
const actor: Actor = {
  userId: PERSON, accountId: ACCOUNT, ctx: { approvedExecutionId: EXECUTION },
  credential: { kind: 'agent_session', tokenId: TOKEN, projectId: PROJECT, sessionId: SESSION,
    serviceAccountId: AGENT, activated: false, agentGrant: null, onBehalfOfUserId: PERSON },
};
const create = (secret_name: string, caller = actor) => createServiceAccountSecret(caller, PROJECT, {
  secret_name, name: `synthetic-${secret_name}`, role: 'member',
});
const secrets = () => db.select().from(projectSecrets).where(eq(projectSecrets.projectId, PROJECT));
const identities = () => db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, ACCOUNT));
const assignments = () => db.select({ id: roleAssignments.assignmentId }).from(roleAssignments).where(eq(roleAssignments.accountId, ACCOUNT));

beforeAll(async () => {
  // Fail closed outside the runner's isolated migrated database.
  expect(Boolean(process.env.TEST_DATABASE_URL)).toBe(true);
  expect(config.DATABASE_URL === process.env.TEST_DATABASE_URL).toBe(true);
  await db.execute(sql`insert into auth.users (id, email) values (${PERSON}::uuid, 'sa-secret@example.test')`);
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'synthetic-sa-secret' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'synthetic-sa-secret', repoUrl: 'https://example.test/fixture.git' });
  await insertIntoView(db, accountMembers, { userId: PERSON, accountId: ACCOUNT, accountRole: 'admin' });
  await db.insert(serviceAccounts).values({ serviceAccountId: AGENT, accountId: ACCOUNT, name: 'synthetic-agent', secretHash: crypto.randomUUID(), publicPrefix: 'synthetic' });
  await db.insert(projectSessions).values({ sessionId: SESSION, accountId: ACCOUNT, projectId: PROJECT, branchName: SESSION,
    createdBy: PERSON, status: 'running', origin: 'user', initiatorType: 'member', initiatorId: PERSON });
  await db.insert(accountTokens).values({ tokenId: TOKEN, accountId: ACCOUNT, userId: PERSON, projectId: PROJECT,
    sessionId: SESSION, serviceAccountId: AGENT, onBehalfOfUserId: PERSON,
    name: 'synthetic-session', publicKey: crypto.randomUUID(), secretKeyHash: crypto.randomUUID() });
  await db.insert(connectorCalls).values({ executionId: EXECUTION, accountId: ACCOUNT, projectId: PROJECT,
    sessionId: SESSION, actingUserId: PERSON, approvedBy: PERSON, status: 'approved', actionPath: 'kortix.secrets.service_account.create' });
  await db.insert(connectorHeldCalls).values({ executionId: EXECUTION, accountId: ACCOUNT, projectId: PROJECT,
    state: 'dispatched', runDeadline: new Date(Date.now() + 120_000) });
  clearAuthorizeCaches();
});

afterAll(async () => {
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id = ${PERSON}::uuid`);
  clearAuthorizeCaches();
});

test('receipt contains no bearer; encrypted App-only credential validates with only workspace member role', async () => {
  const receipt = await create('APP_TOKEN');
  expect(Object.keys(receipt).sort()).toEqual(['secret_name', 'service_account_id']);
  expect(receipt.secret_name).toBe('APP_TOKEN');
  expect(JSON.stringify(receipt).includes('kortix_sa_')).toBe(false);
  const [row] = await secrets();
  if (!row) throw new Error('missing persisted secret');
  expect(row).toMatchObject({ identifier: 'APP_TOKEN', scope: 'runtime', strategy: 'runtime', consumer: 'connector', strategyLocked: true, ownerUserId: null });
  // Assert booleans and non-secret metadata only: failures must never print plaintext.
  const plaintext = decryptProjectSecret(PROJECT, row.valueEnc);
  expect(plaintext.startsWith('kortix_sa_')).toBe(true);
  expect(row.valueEnc.includes(plaintext)).toBe(false);
  const validity = await validateServiceAccountToken(plaintext);
  expect(validity).toMatchObject({ isValid: true, serviceAccountId: receipt.service_account_id, accountId: ACCOUNT });
  const roles = await db.select({ key: iamRoles.key, scope: roleAssignments.scopeType, id: roleAssignments.scopeId })
    .from(roleAssignments).innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(eq(roleAssignments.principalId, receipt.service_account_id));
  expect(roles).toEqual([{ key: 'member', scope: 'project', id: PROJECT }]);
  const resolved = await listResolvedProjectSecrets(PROJECT, PERSON, { personId: PERSON, agentId: AGENT });
  const env = resolveGrantedSecretSelection(resolved, 'all').env;
  await materializeSecretDelivery(resolved, env, { sessionId: SESSION, grantEnv: 'all',
    mintHandleFor: async () => { throw new Error('App-only secret must not mint a sandbox handle'); } });
  expect(Object.hasOwn(env, 'APP_TOKEN')).toBe(false);
  expect(Object.values(env).includes(plaintext)).toBe(false);
});

test('secret collision does not overwrite or orphan service accounts or role assignments', async () => {
  const before = (await secrets()).map(row => ({ id: row.secretId, value: row.valueEnc }));
  const sas = await identities();
  const roles = await assignments();
  await expect(create('APP_TOKEN')).rejects.toThrow();
  expect(JSON.stringify((await secrets()).map(row => ({ id: row.secretId, value: row.valueEnc }))) === JSON.stringify(before)).toBe(true);
  expect(await identities()).toEqual(sas);
  expect(await assignments()).toEqual(roles);
});

test('concurrent retries create exactly one secret, identity and workspace role', async () => {
  const sas = (await identities()).length;
  const roles = (await assignments()).length;
  const results = await Promise.allSettled([create('RACE_TOKEN'), create('RACE_TOKEN')]);
  expect(results.filter(r => r.status === 'fulfilled').length).toBe(1);
  expect(results.filter(r => r.status === 'rejected').length).toBe(1);
  expect((await secrets()).filter(r => r.identifier === 'RACE_TOKEN').length).toBe(1);
  expect((await identities()).length).toBe(sas + 1);
  expect((await assignments()).length).toBe(roles + 1);
});

async function denied(caller = actor) {
  const before = [(await secrets()).length, (await identities()).length, (await assignments()).length];
  try {
    await create('DENIED_TOKEN', caller);
    throw new Error('unexpected credential creation');
  } catch (error) {
    expect(error instanceof Error && 'status' in error ? error.status : null).toBe(403);
  }
  expect([(await secrets()).length, (await identities()).length, (await assignments()).length]).toEqual(before);
}

test('human credential cannot use the session-only operation', async () => {
  await denied({ ...actor, credential: { kind: 'jwt' } });
});

test('missing approval, approval for another operation, and deleted sessions cannot mint', async () => {
  await denied({ ...actor, ctx: {} });
  await denied({ ...actor, ctx: { approvedExecutionId: crypto.randomUUID() } });
  await db.update(connectorCalls).set({ approvedBy: crypto.randomUUID() }).where(eq(connectorCalls.executionId, EXECUTION));
  try { await denied(); } finally {
    await db.update(connectorCalls).set({ approvedBy: PERSON }).where(eq(connectorCalls.executionId, EXECUTION));
  }
  await db.update(connectorCalls).set({ actionPath: 'kortix.secrets.set' }).where(eq(connectorCalls.executionId, EXECUTION));
  try { await denied(); } finally {
    await db.update(connectorCalls).set({ actionPath: 'kortix.secrets.service_account.create' }).where(eq(connectorCalls.executionId, EXECUTION));
  }
  await db.update(projectSessions).set({ metadata: { deletedAt: new Date().toISOString() } }).where(eq(projectSessions.sessionId, SESSION));
  try { await denied(); } finally {
    await db.update(projectSessions).set({ metadata: {} }).where(eq(projectSessions.sessionId, SESSION));
  }
});

test('fresh token row overrides stale authenticated actor after token changes', async () => {
  const variants: Array<Partial<typeof accountTokens.$inferInsert>> = [
    { status: 'revoked' }, { revokedAt: new Date() },
    { expiresAt: new Date(0) }, { sessionId: crypto.randomUUID() },
  ];
  for (const variant of variants) {
    await db.update(accountTokens).set(variant).where(eq(accountTokens.tokenId, TOKEN));
    try { await denied(); } finally {
      await db.update(accountTokens).set({ status: 'active', revokedAt: null, expiresAt: null, sessionId: SESSION }).where(eq(accountTokens.tokenId, TOKEN));
    }
  }
});

test('human without token-create permission and removed membership deny even with a stale actor', async () => {
  for (const role of ['member', null] as const) {
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, ACCOUNT), eq(accountMembers.userId, PERSON)));
    if (role) await insertIntoView(db, accountMembers, { userId: PERSON, accountId: ACCOUNT, accountRole: role });
    try { await denied(); } finally {
      await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, ACCOUNT), eq(accountMembers.userId, PERSON)));
      await insertIntoView(db, accountMembers, { userId: PERSON, accountId: ACCOUNT, accountRole: 'admin' });
      clearAuthorizeCaches();
    }
  }
});

test('failed secret insert rolls back the newly minted identity and role', async () => {
  const before = [(await secrets()).length, (await identities()).length, (await assignments()).length];
  // The service is internal and its route validates this name. An oversized
  // stored name forces a real PostgreSQL failure AFTER identity/role writes.
  await expect(create('X'.repeat(300))).rejects.toThrow();
  expect([(await secrets()).length, (await identities()).length, (await assignments()).length]).toEqual(before);
});

test('HTTP caller matrix: approved session requests store a credential without revealing it', async () => {
  const request = (path: string, token: string, body?: unknown) => app.request(`/v1/workspaces/${PROJECT}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const person = await createAccountToken({ accountId: ACCOUNT, userId: PERSON, name: 'synthetic-person' });
  await ensurePlatformConnectors(PROJECT, ['kortix']);
  for (const [label, origin, serviceAccountId, onBehalfOfUserId] of [
    ['MY_KORTIX', 'user', null, PERSON],
    ['NAMED', 'user', AGENT, PERSON],
    ['CHILD', 'user', AGENT, PERSON],
    ['UNATTENDED_CHILD', 'user', AGENT, null],
    ['TRIGGER', 'trigger', AGENT, null],
    ['CRON', 'schedule', AGENT, null],
    ['PERSON', null, null, null],
  ] as const) {
    const sessionId = origin ? crypto.randomUUID() : null;
    if (sessionId && origin) {
      await db.insert(projectSessions).values({ sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId,
        createdBy: PERSON, status: 'running', origin, initiatorType: origin === 'user' ? 'member' : 'trigger', initiatorId: PERSON,
        ...(label === 'CHILD' || label === 'UNATTENDED_CHILD' ? { parentSessionId: SESSION, metadata: { spawned_by_session: SESSION } } : {}),
      });
      await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, status: 'active' });
    }
    const token = sessionId ? await createAccountToken({ accountId: ACCOUNT, projectId: PROJECT, userId: PERSON, sessionId,
      name: `synthetic-${label}`, serviceAccountId, onBehalfOfUserId,
      agentGrant: { agent: label === 'MY_KORTIX' ? 'mykortix' : 'synthetic', permissions: 'all', connectors: 'all' },
    }) : person;
    const gatewayKeys = await request('/gateway/keys', token.secretKey);
    expect({ label, status: gatewayKeys.status }).toEqual({ label, status: sessionId ? 202 : 200 });
    if (sessionId) {
      const { execution_id: keyListApproval } = await gatewayKeys.json();
      expect((await request(`/approvals/${keyListApproval}`, person.secretKey, { decision: 'approve' })).status).toBe(200);
      await runHeldCall(keyListApproval);
      const [listRun] = await db.select({ state: connectorHeldCalls.state }).from(connectorHeldCalls)
        .where(eq(connectorHeldCalls.executionId, keyListApproval));
      expect({ label, state: listRun?.state }).toEqual({ label, state: 'ok' });
    }
    const serviceAccountsList = await request('/iam/service-accounts', token.secretKey);
    expect({ label, status: serviceAccountsList.status }).toEqual({ label, status: sessionId ? 202 : 200 });
    const secretName = `HTTP_${label}`;
    const stored = async () => (await secrets()).some(row => row.identifier === secretName);
    const res = await request('/secrets/service-account', token.secretKey, { secret_name: secretName, name: `http-${label}`, role: 'member' });
    expect(await stored()).toBe(false);
    if (!sessionId) {
      expect({ label, status: res.status }).toEqual({ label, status: 403 });
      continue;
    }
    const pending = await res.json();
    expect({ label, status: res.status, pending }).toMatchObject({ label, status: 202, pending: { status: 'pending_approval', runs_on_approval: true } });
    const id = pending.execution_id;
    expect(typeof id).toBe('string');
    expect((await request(`/approvals/${id}`, person.secretKey, { decision: 'approve' })).status).toBe(200);
    await runHeldCall(id);
    const [held] = await db.select({ state: connectorHeldCalls.state, outcome: connectorHeldCalls.outcome })
      .from(connectorHeldCalls).where(eq(connectorHeldCalls.executionId, id));
    expect({ label, state: held?.state, stored: await stored() }).toEqual({ label, state: 'ok', stored: true });
    expect(JSON.stringify(held?.outcome)).not.toContain('kortix_sa_');
    const [persisted] = await db.select({ onBehalfOfUserId: accountTokens.onBehalfOfUserId })
      .from(accountTokens).where(eq(accountTokens.sessionId, sessionId));
    expect(persisted?.onBehalfOfUserId).toBe(onBehalfOfUserId);
    // The secret list reports the lock the delivery-strategy route enforces.
    const listed = await request('/secrets', person.secretKey);
    expect(listed.status).toBe(200);
    const { items }: { items: Secret[] } = await listed.json();
    const view = items.find(row => row.identifier === secretName);
    expect({ label, view }).toMatchObject({ label, view: { strategy: 'runtime', consumer: 'connector', strategy_locked: true } });
  }
}, 30_000);

test('MFA-required approval reuses the approving browser’s verified second factor, not the agent’s', async () => {
  const request = (path: string, token: string, body?: unknown) => app.request(`/v1/workspaces/${PROJECT}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const approver = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const low = await browserSession(approver, 'aal1');
  const high = await browserSession(approver, 'aal2');
  try {
    await db.update(accounts).set({ mfaRequired: true }).where(eq(accounts.accountId, ACCOUNT));
    await insertIntoView(db, accountMembers, { userId: approver, accountId: ACCOUNT, accountRole: 'admin', isSuperAdmin: false });
    clearAuthorizeCaches();
    await ensurePlatformConnectors(PROJECT, ['kortix']);
    await db.insert(projectSessions).values({ sessionId, accountId: ACCOUNT, projectId: PROJECT, branchName: sessionId,
      createdBy: approver, status: 'running', origin: 'user', initiatorType: 'member', initiatorId: approver });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, status: 'active' });
    const token = await createAccountToken({ accountId: ACCOUNT, projectId: PROJECT, userId: approver, sessionId, name: 'synthetic-mfa',
      onBehalfOfUserId: approver, agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all' } });
    for (const [label, approval, expected] of [['LOW', low, 'error'], ['HIGH', high, 'ok']] as const) {
      const secretName = `HTTP_MFA_${label}`;
      const res = await request('/secrets/service-account', token.secretKey, { secret_name: secretName, name: `http-mfa-${label}`, role: 'member' });
      expect(res.status).toBe(202);
      const { execution_id: id } = await res.json();
      const decision = await request(`/approvals/${id}`, approval.token, { decision: 'approve' });
      if (label === 'LOW' && decision.status === 403) continue;
      expect(decision.status).toBe(200);
      await runHeldCall(id);
      const [held] = await db.select({ state: connectorHeldCalls.state }).from(connectorHeldCalls).where(eq(connectorHeldCalls.executionId, id));
      expect({ label, state: held?.state, stored: (await secrets()).some(row => row.identifier === secretName) })
        .toEqual({ label, state: expected, stored: expected === 'ok' });
    }
    const list = await request('/gateway/keys', token.secretKey);
    expect(list.status).toBe(202);
    const { execution_id: listId } = await list.json();
    expect((await request(`/approvals/${listId}`, high.token, { decision: 'approve' })).status).toBe(200);
    await runHeldCall(listId);
    const [listed] = await db.select({ state: connectorHeldCalls.state }).from(connectorHeldCalls).where(eq(connectorHeldCalls.executionId, listId));
    expect(listed?.state).toBe('ok');
  } finally {
    await db.update(accounts).set({ mfaRequired: false }).where(eq(accounts.accountId, ACCOUNT));
    clearAuthorizeCaches();
    await high.dispose();
    await low.dispose();
  }
}, 30_000);

test('rotation requires disabling the previous service account, not only deleting its secret', async () => {
  const receipt = await create('ROTATION_TOKEN');
  const [row] = await db.select().from(projectSecrets).where(and(
    eq(projectSecrets.projectId, PROJECT), eq(projectSecrets.identifier, receipt.secret_name),
  ));
  if (!row) throw new Error('missing rotation secret');
  const bearer = decryptProjectSecret(PROJECT, row.valueEnc);
  await db.delete(projectSecrets).where(eq(projectSecrets.secretId, row.secretId));
  expect((await validateServiceAccountToken(bearer)).isValid).toBe(true);
  expect(await disableServiceAccount({ accountId: ACCOUNT, serviceAccountId: receipt.service_account_id, disabledBy: PERSON })).toBe(true);
  expect((await validateServiceAccountToken(bearer)).isValid).toBe(false);
  const replacement = await createServiceAccountSecret(actor, PROJECT, { secret_name: 'ROTATION_TOKEN', name: 'synthetic-rotation-replacement', role: 'member' });
  expect(replacement.service_account_id === receipt.service_account_id).toBe(false);
  expect((await validateServiceAccountToken(bearer)).isValid).toBe(false);
});
