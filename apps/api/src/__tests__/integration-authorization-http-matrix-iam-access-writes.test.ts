import { expect } from 'bun:test';
import { accountMembers, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertIamOperation, projectManager } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const operations = ['access.members.set', 'access.members.delete'] as const;
registerAuthorizationMatrix('iam-access-writes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const userId = crypto.randomUUID();
  const remove = operation === 'access.members.delete';
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  const [role] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'member')));
  if (!role) throw new Error('Missing migrated project member role');
  if (remove) await db.insert(roleAssignments).values({ accountId: cell.accountId, principalType: 'user',
    principalId: userId, roleId: role.roleId, scopeType: 'project', scopeId: cell.projectId, source: 'manual' });
  try {
    const applied = await assertIamOperation(cell, operation, { params: { userId }, ...(remove ? {} : { body: { role: 'manager' } }) }, {
      allowed: projectManager(cell) && cell.role !== 'none',
      output: remove ? { ok: true } : { user_id: userId, account_role: 'member', project_role: 'manager', effective_project_role: 'manager', has_implicit_access: false },
      denial: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
      ...(cell.role === 'none' && cell.caller !== 'person' && cell.caller !== 'my-kortix' && cell.caller !== 'service-account'
        ? { denialBody: { error: true, status: 403, message: 'You do not have access to this workspace' } } : {}),
    });
    const rows = await db.select({ key: iamRoles.key }).from(roleAssignments).innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
      .where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, userId), eq(roleAssignments.scopeId, cell.projectId)));
    expect(rows).toEqual(remove ? (applied ? [] : [{ key: 'member' }]) : (applied ? [{ key: 'manager' }] : []));
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, userId)));
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
}])));
