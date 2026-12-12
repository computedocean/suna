import { expect } from 'bun:test';
import { accountMembers } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { accountsView, updateAccountRows } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const operations = ['iam.mfa_required.preview', 'iam.mfa_required.update'] as const;
registerAuthorizationMatrix('iam-mfa-policy', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const userId = crypto.randomUUID();
  const preview = operation === 'iam.mfa_required.preview';
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  if (!preview) await updateAccountRows(eq(accountsView.accountId, cell.accountId), { mfaRequired: true });
  const losers = [{ user_id: userId, account_role: 'member', is_super_admin: false },
    ...(cell.role === 'none' ? [] : [{ user_id: cell.userId, account_role: cell.role === 'owner' ? 'owner' : 'member', is_super_admin: false }])];
  const output = preview ? { total_members: losers.length, members_with_mfa: 0, losers: expect.arrayContaining(losers), will_lock_out_account: true }
    : { enabled: false };
  try {
    const applied = await assertIamOperation(cell, operation, preview ? {} : { body: { enabled: false } }, {
      allowed: accountAdmin(cell), output,
      ...(preview ? { preview: { total_members: losers.length, members_with_mfa: 0, losers: '[array]', will_lock_out_account: true } } : {}),
    });
    const [stored] = await db.select({ enabled: accountsView.mfaRequired }).from(accountsView).where(eq(accountsView.accountId, cell.accountId));
    expect(stored).toEqual({ enabled: preview ? false : !applied });
  } finally {
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
}])));
