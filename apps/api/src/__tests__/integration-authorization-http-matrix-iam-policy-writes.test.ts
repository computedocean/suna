import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { accountsView } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

const operations = ['iam.session_policy.update', 'iam.pat_policy.update'] as const;
registerAuthorizationMatrix('iam-policy-writes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const sessionPolicy = operation === 'iam.session_policy.update';
  const body = sessionPolicy ? { max_lifetime_minutes: 120, idle_timeout_minutes: 30 }
    : { max_lifetime_days: 60, idle_revoke_days: 14, require_expiry: true, allow_no_expiry: false };
  const output = sessionPolicy ? body : { ...body, default_lifetime_days: 60, effective_max_lifetime_days: 60 };
  const state = () => db.select({
    maxLifetime: accountsView.sessionMaxLifetimeMinutes, idleTimeout: accountsView.sessionIdleTimeoutMinutes,
    maxDays: accountsView.patMaxLifetimeDays, idleDays: accountsView.patIdleRevokeDays,
    requireExpiry: accountsView.patRequireExpiry, allowNoExpiry: accountsView.patAllowNoExpiry,
  }).from(accountsView).where(eq(accountsView.accountId, cell.accountId));
  const [before] = await state();
  expect(before).toBeDefined();
  const applied = await assertIamOperation(cell, operation, { body }, { allowed: accountAdmin(cell), output });
  const [stored] = await state();
  expect(stored).toEqual(!applied ? before : sessionPolicy
    ? { ...before, maxLifetime: 120, idleTimeout: 30 }
    : { ...before, maxDays: 60, idleDays: 14, requireExpiry: true, allowNoExpiry: false });
}])));
