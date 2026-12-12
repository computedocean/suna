import { expect } from 'bun:test';
import { accountGroupMembers, accountGroups, accountMembers, creditAccounts } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateAccountBilling } from '../billing/services/billing-cache';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, accountRead, assertIamOperation } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const operations = ['iam.groups.list', 'iam.groups.create', 'iam.groups.update', 'iam.groups.delete',
  'iam.groups.members.add', 'iam.groups.members.remove', 'iam.members.groups.list'] as const;

registerAuthorizationMatrix('iam-groups', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const groupId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const create = operation === 'iam.groups.create';
  const remove = operation === 'iam.groups.delete';
  const addMember = operation === 'iam.groups.members.add';
  const removeMember = operation === 'iam.groups.members.remove';
  const listMember = operation === 'iam.members.groups.list';
  const list = operation === 'iam.groups.list';
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  await db.insert(creditAccounts).values({ accountId: cell.accountId, demoEnterprise: true }).onConflictDoUpdate({ target: creditAccounts.accountId, set: { demoEnterprise: true } });
  invalidateAccountBilling(cell.accountId);
  if (!create) await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'Before' });
  if (removeMember || listMember || list) await db.insert(accountGroupMembers).values({ groupId, userId });
  const admin = accountAdmin(cell);
  const output = create ? { name: 'After', description: 'Synthetic group', source: 'manual' }
    : remove ? { deleted: true }
    : addMember ? { added: 1 }
    : removeMember ? { removed: true }
    : list || listMember ? { groups: admin ? [expect.objectContaining({ group_id: groupId, name: 'Before' })] : [] }
    : { group_id: groupId, name: 'After', description: 'Synthetic group' };
  try {
    const applied = await assertIamOperation(cell, operation, {
      ...(list || create ? {} : { params: listMember ? { userId } : removeMember ? { groupId, userId } : { groupId } }),
      ...(create || operation === 'iam.groups.update' ? { body: { name: 'After', description: 'Synthetic group' } } : addMember ? { body: { userIds: [userId] } } : {}),
    }, {
      allowed: list ? accountRead(cell) : admin, output,
      ...(list || listMember ? { botOutput: { groups: [expect.objectContaining({ group_id: groupId, name: 'Before' })] } } : {}),
      ...(list ? { denialAction: 'account.read' } : {}),
      ...(list || listMember ? { preview: { groups: '[array]' } } : {}), status: create ? 201 : 200,
    });
    const groups = await db.select().from(accountGroups).where(eq(accountGroups.accountId, cell.accountId));
    expect(groups).toHaveLength(create ? (applied ? 1 : 0) : (remove && applied ? 0 : 1));
    if (groups[0]) expect(groups[0].name).toBe(applied && (create || operation === 'iam.groups.update') ? 'After' : 'Before');
    if (addMember || removeMember) {
      const members = await db.select().from(accountGroupMembers).where(eq(accountGroupMembers.groupId, groupId));
      expect(members.map(row => row.userId)).toEqual((addMember ? applied : !applied) ? [userId] : []);
    }
  } finally {
    await db.delete(accountGroups).where(eq(accountGroups.accountId, cell.accountId));
    await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
    invalidateAccountBilling(cell.accountId);
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
}])));
