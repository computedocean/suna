import { expect } from 'bun:test';
import { accountMembers, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const operations = ['iam.members.project_access.list', 'iam.members.effective.get', 'iam.members.effective.batch_get'] as const;
registerAuthorizationMatrix('iam-member-probes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const userId = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  const [role] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'member')));
  if (!role) throw new Error('Missing migrated project member role');
  await db.insert(roleAssignments).values({ accountId: cell.accountId, principalType: 'user', principalId: userId,
    roleId: role.roleId, scopeType: 'project', scopeId: cell.projectId, source: 'manual' });
  const access = operation === 'iam.members.project_access.list';
  const batch = operation === 'iam.members.effective.batch_get';
  const denied = { action: 'account.write', workspace_action: 'workspace.account.write', resource_type: 'account',
    allowed: false, reason: 'account_role_insufficient' };
  const output = access ? { projects: [expect.objectContaining({ project_id: cell.projectId, role: 'member', sources: ['direct'], custom_role_policies: [] })], account_wide_policies: [] }
    : batch ? { results: [
      { action: 'project.read', workspace_action: 'workspace.read', resource_type: 'project', resource_id: cell.projectId, allowed: true, reason: 'role' },
      { ...denied, resource_id: null },
    ] } : denied;
  try {
    await assertIamOperation(cell, operation, { params: { userId },
      ...(access ? {} : batch ? { body: { probes: [{ action: 'project.read', resourceType: 'project', resourceId: cell.projectId }, { action: 'account.write', resourceType: 'account' }] } }
        : { query: { action: 'account.write', resourceType: 'account' } }),
    }, {
      allowed: accountAdmin(cell), output,
      ...(access ? { preview: { projects: '[array]', account_wide_policies: '[array]' } } : {}),
      ...(batch ? { preview: { results: '[array]' } } : {}),
    });
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, userId)));
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
}])));
