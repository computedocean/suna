import { expect } from 'bun:test';
import { accountGroups, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertIamOperation, projectManager } from './helpers/authorization-http-matrix-iam';

const operations = ['iam.assignments.create', 'iam.assignments.delete'] as const;
registerAuthorizationMatrix('iam-assignment-writes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const groupId = crypto.randomUUID();
  const assignmentId = crypto.randomUUID();
  const create = operation === 'iam.assignments.create';
  await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'Assignment target' });
  const [role] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'manager')));
  if (!role) throw new Error('Missing migrated project manager role');
  if (!create) await db.insert(roleAssignments).values({ assignmentId, accountId: cell.accountId,
    principalType: 'group', principalId: groupId, roleId: role.roleId, scopeType: 'project', scopeId: cell.projectId, source: 'manual' });
  try {
    const applied = await assertIamOperation(cell, operation, create ? { body: {
      principal_type: 'group', principal_id: groupId, role_key: 'manager', scope_type: 'project', scope_id: cell.projectId,
    } } : { params: { assignmentId } }, {
      allowed: projectManager(cell), status: create ? 201 : 200,
      output: create ? { account_id: cell.accountId, principal_type: 'group', principal_id: groupId,
        role_id: role.roleId, role_key: 'manager', role_is_system: true, scope: 'workspace', workspace_id: cell.projectId } : { revoked: true },
      denial: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
      denialAction: 'project.members.manage',
    });
    const rows = await db.select().from(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    expect(rows).toHaveLength(create ? (applied ? 1 : 0) : (applied ? 0 : 1));
    if (rows[0]) expect(rows[0]).toMatchObject({ roleId: role.roleId, scopeId: cell.projectId, principalType: 'group' });
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, groupId));
  }
}])));
