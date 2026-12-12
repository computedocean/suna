import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { accountsView } from '../workspaces/rows';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation, inherited } from './helpers/authorization-http-matrix-iam';

registerAuthorizationMatrix('iam-oversight-write', { 'iam.session_oversight.update': async (cell) => {
  // Only an acting user owns the workspace; a governed agent's launcher does not.
  const allowed = inherited(cell) && cell.role === 'owner';
  const ownerRequired = accountAdmin(cell) && !allowed;
  const applied = await assertIamOperation(cell, 'iam.session_oversight.update', { body: { enabled: true } }, {
    allowed, output: { enabled: true },
    ...(ownerRequired ? {
      denial: 'account_owner_required',
      denialBody: { error: 'Only an account owner can change who can open every session.', code: 'account_owner_required' },
    } : {}),
  });
  const [stored] = await db.select({ enabled: accountsView.adminsSeeAllSessions }).from(accountsView)
    .where(eq(accountsView.accountId, cell.accountId));
  expect(stored).toEqual({ enabled: applied });
} });
