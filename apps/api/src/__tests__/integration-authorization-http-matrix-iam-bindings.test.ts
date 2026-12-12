import { expect } from 'bun:test';
import { accountGroups, iamRoleActions, iamRoles, roleAssignments } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// A real custom role bound to a real group at this workspace. The group is
// deliberately not the caller: creating the resource never elevates the cell.
async function binding(cell: AuthorizationMatrixCell) {
  const groupId = crypto.randomUUID();
  const roleId = crypto.randomUUID();
  const assignmentId = crypto.randomUUID();
  await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'matrix-group' });
  await db.insert(iamRoles).values({ roleId, accountId: cell.accountId, key: 'matrix_reader', name: 'Matrix reader', scopeType: 'project' });
  await db.insert(iamRoleActions).values({ roleId, action: 'project.read' });
  await db.insert(roleAssignments).values({ assignmentId, accountId: cell.accountId,
    principalType: 'group', principalId: groupId, roleId, scopeType: 'project', scopeId: cell.projectId, source: 'manual' });
  return { groupId, roleId, assignmentId };
}

const operations = [
  'iam.assignments.list', 'iam.policies.list', 'iam.roles.permissions.list', 'iam.roles.usage.get',
] as const;

registerAuthorizationMatrix('iam-bindings', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const { groupId, roleId, assignmentId } = await binding(cell);
  try {
    const inputs = operation === 'iam.assignments.list' ? { query: { principal_type: 'group', principal_id: groupId } }
      : operation === 'iam.policies.list' ? {}
      : { params: { roleId } };
    const output = operation === 'iam.assignments.list' ? { assignments: [expect.objectContaining({
      assignment_id: assignmentId, account_id: cell.accountId, principal_type: 'group', principal_id: groupId,
      role_id: roleId, role_key: 'matrix_reader', role_is_system: false, scope: 'workspace', workspace_id: cell.projectId,
    })] }
      : operation === 'iam.policies.list' ? { policies: expect.arrayContaining([expect.objectContaining({
        policy_id: assignmentId, principal_type: 'group', principal_id: groupId, scope_type: 'project',
        scope_id: cell.projectId, role_id: roleId, effect: 'allow', conditions: {},
      })]) }
      : operation === 'iam.roles.permissions.list' ? { role_id: roleId, key: 'matrix_reader', actions: ['project.read'], workspace_actions: ['workspace.read'] }
      : { role_id: roleId, policy_count: 1 };
    const preview = operation === 'iam.assignments.list' ? { assignments: '[array]' }
      : operation === 'iam.policies.list' ? { policies: '[array]' }
      : operation === 'iam.roles.permissions.list' ? { role_id: roleId, key: 'matrix_reader', actions: '[array]', workspace_actions: '[array]' }
      : output;
    await assertIamOperation(cell, operation, inputs, { allowed: accountAdmin(cell), output, preview });
  } finally {
    await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, assignmentId));
    await db.delete(iamRoles).where(eq(iamRoles.roleId, roleId));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, groupId));
  }
}])));
