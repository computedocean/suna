import { afterAll, beforeAll, expect } from 'bun:test';
import { creditCodes, creditLedger, enterpriseContracts, impersonationGrants, platformSettings, projectSessions, providerEvents, sessionSandboxes } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { PROVIDER_DISTRIBUTION_KEY } from '../platform/services/provider-balancer';
import { PROVIDER_FALLBACK_KEY, refreshRuntimeSettings } from '../platform/services/runtime-settings';
import { db } from '../shared/db';
import { expectAdminMfaRefusals, expectOrdinaryAdminRefusal, seedMatrixOperator, type AdminMatrixInput, type MatrixOperator } from './helpers/authorization-admin-fixture';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell as Cell } from './helpers/authorization-http-matrix';
import { localTestDatabaseUrl, removeSeeded, seedProject, seedSession, type SeededProject } from './helpers/integration-fixtures';

let target: SeededProject;
let operator: MatrixOperator;
let removeIdentity: (() => Promise<void>) | undefined;
const sandboxId = crypto.randomUUID();
const entryId = crypto.randomUUID();
const contractId = crypto.randomUUID();
const grantId = crypto.randomUUID();
const code = `ADMIN-MATRIX-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
const name = 'admin-matrix-target';
// A complete UTC day with exactly our one seeded session, separate from today’s matrix setup.
const activityAt = new Date(Date.now() - 24 * 60 * 60_000);

beforeAll(async () => {
  localTestDatabaseUrl();
  target = await seedProject(name);
  operator = await seedMatrixOperator(target.account_id, cleanup => { removeIdentity = cleanup; });
  const { id } = operator;
  const sessionId = await seedSession(target, id);
  await db.update(projectSessions).set({ createdAt: activityAt }).where(eq(projectSessions.sessionId, sessionId));
  await db.insert(sessionSandboxes).values({ sandboxId, sessionId, accountId: target.account_id, projectId: target.project_id, provider: 'platinum', status: 'active' });
  await db.insert(creditLedger).values({ id: entryId, accountId: target.account_id, type: 'usage', amount: '-1.5', metadata: { ledger_type: 'llm_debit' } });
  await db.insert(enterpriseContracts).values({ id: contractId, accountId: target.account_id, status: 'ended', licenseUsd: '17', creditsUsd: '3', collection: 'manual' });
  await db.insert(creditCodes).values({ code, amountUsd: '2', maxRedemptions: 1 });
  await db.insert(impersonationGrants).values({ id: grantId, adminUserId: id, targetAccountId: target.account_id, expiresAt: new Date(Date.now() + 60 * 60_000) });
  await db.insert(providerEvents).values({ provider: 'platinum', kind: 'provision', outcome: 'ok', totalMs: 42, sessionId, accountId: target.account_id });
  await db.insert(platformSettings).values([
    { key: PROVIDER_DISTRIBUTION_KEY, value: { platinum: 37 } },
    { key: PROVIDER_FALLBACK_KEY, value: { enabled: true } },
  ]).onConflictDoUpdate({ target: platformSettings.key, set: { value: sql`excluded.value` } });
  await refreshRuntimeSettings();
});

afterAll(async () => {
  try {
    if (target) {
      await db.delete(impersonationGrants).where(eq(impersonationGrants.id, grantId));
      await db.delete(creditCodes).where(eq(creditCodes.code, code));
      await db.delete(creditLedger).where(eq(creditLedger.id, entryId));
      await db.delete(enterpriseContracts).where(eq(enterpriseContracts.id, contractId));
      await db.delete(providerEvents).where(eq(providerEvents.accountId, target.account_id));
      await db.delete(sessionSandboxes).where(eq(sessionSandboxes.sandboxId, sandboxId));
      await removeSeeded([target]);
    }
  } finally {
    await removeIdentity?.();
  }
});

type Read = { input?: (cell: Cell) => AdminMatrixInput; check: (body: unknown, cell: Cell) => void };
const account = () => ({ params: { id: target.account_id } });
const includes = (key: string, value: Record<string, unknown>) => ({ [key]: expect.arrayContaining([expect.objectContaining(value)]) });
const reads: Record<string, Read> = {
  'admin.accounts.list': {
    input: () => ({ query: { accountId: target.account_id } }),
    check: body => expect(body).toMatchObject(includes('accounts', { accountId: target.account_id, name: `${name}-account` })),
  },
  'admin.accounts.users.list': {
    input: cell => ({ params: { id: cell.accountId } }),
    check: (body, cell) => expect(body).toMatchObject(includes('users', { user_id: cell.userId, account_role: 'owner' })),
  },
  'admin.accounts.projects.list': {
    input: account,
    check: body => expect(body).toMatchObject(includes('projects', { projectId: target.project_id, name, sessionCount: 1 })),
  },
  'admin.projects.list': {
    input: () => ({ query: { accountId: target.account_id } }),
    check: body => expect(body).toMatchObject(includes('projects', { projectId: target.project_id, accountId: target.account_id })),
  },
  'admin.accounts.ledger.list': {
    input: account,
    check: body => expect(body).toMatchObject(includes('entries', { id: entryId, accountId: target.account_id, type: 'usage' })),
  },
  'admin.accounts.subscription.get': {
    input: account,
    // Existing synthetic account with no subscription, not a malformed or unknown ID.
    check: body => expect(body).toEqual({ subscription: null }),
  },
  'admin.accounts.enterprise_contracts.list': {
    input: account,
    check: body => expect(body).toMatchObject(includes('contracts', { id: contractId, status: 'ended', licenseUsd: 17 })),
  },
  'admin.credit_codes.list': {
    check: body => expect(body).toMatchObject(includes('codes', { code, amount_usd: 2, max_redemptions: 1, active: true })),
  },
  'admin.analytics.activity.get': {
    input: () => ({ query: { days: '7' } }),
    check: body => expect(body).toMatchObject({
      days: expect.arrayContaining([expect.objectContaining({
        date: activityAt.toISOString().slice(0, 10), sessionsCreated: 1, activeAccounts: 1, activeUsers: 1, activeProjects: 1,
      })]),
      summary: { sessionsLast7d: 1, sessionsPrev7d: 0, wau: 1, mau: 1 },
    }),
  },
  'admin.analytics.usage.get': {
    input: () => ({ query: { days: '7' } }),
    check: body => expect(body).toMatchObject({ summary: { llmUsd: 1.5, totalUsd: 1.5, payingAccountsLast7d: 1 } }),
  },
  'admin.provider_distribution.get': {
    check: body => expect(body).toMatchObject({ weights: { platinum: 37 } }),
  },
  'admin.provider_fallback.get': {
    check: body => expect(body).toEqual({ enabled: true }),
  },
  'admin.sandboxes.list': {
    input: () => ({ query: { provider: 'platinum', status: 'active' } }),
    check: body => expect(body).toMatchObject(includes('sandboxes', { sandboxId, accountId: target.account_id, provider: 'platinum', status: 'active' })),
  },
  'admin.provider_analytics.get': {
    input: () => ({ query: { days: '7' } }),
    check: body => expect(body).toMatchObject({ days: 7, ...includes('providers', { provider: 'platinum', provisions: 1, ok: 1 }) }),
  },
  'admin.impersonations.active.list': {
    check: body => expect(body).toMatchObject(includes('grants', { grant_id: grantId, account_id: target.account_id })),
  },
  'admin.instance_admins.list': {
    check: body => expect(body).toMatchObject({ can_manage: true, ...includes('admins', { user_id: operator.id, role: 'super_admin' }) }),
  },
  'admin.instance_admins.candidates': {
    input: () => ({ query: { q: operator.email } }),
    check: body => expect(body).toMatchObject(includes('users', { user_id: operator.id, email: operator.email, is_admin: true })),
  },
};

registerAuthorizationMatrix('admin-reads', Object.fromEntries(Object.entries(reads).map(([id, read]) => [id, async (cell: Cell) => {
  const input = read.input?.(cell) ?? {};
  await expectOrdinaryAdminRefusal(cell, id, input);
  // Platform-admin controls use a separate identity. Workspace-role and policy labels do not apply to it.
  if (cell.caller !== 'person' || cell.role !== 'owner' || cell.policy !== 'allow') return;
  await expectAdminMfaRefusals(cell, operator, id, input);
  const allowed = await cell.request(id, { ...input, credential: operator.aal2 });
  expect(allowed.status, id).toBe(200);
  read.check(await allowed.json(), cell);
}])), { browserAuth: true });
