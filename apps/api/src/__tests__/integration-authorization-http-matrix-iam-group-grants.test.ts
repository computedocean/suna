import { expect } from 'bun:test';
import { accountGroups, creditAccounts, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateAccountBilling } from '../billing/services/billing-cache';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertIamOperation, projectManager } from './helpers/authorization-http-matrix-iam';

const operations = ['group_grants.list', 'group_grants.create', 'group_grants.update', 'group_grants.delete'] as const;
registerAuthorizationMatrix('iam-group-grants', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const groupId = crypto.randomUUID();
  const create = operation === 'group_grants.create';
  const list = operation === 'group_grants.list';
  const remove = operation === 'group_grants.delete';
  await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'Grant target' });
  await db.insert(creditAccounts).values({ accountId: cell.accountId, demoEnterprise: true }).onConflictDoUpdate({ target: creditAccounts.accountId, set: { demoEnterprise: true } });
  invalidateAccountBilling(cell.accountId);
  const [role] = await db.select({ id: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'member')));
  if (!role) throw new Error('Missing migrated member role');
  if (!create) await db.insert(roleAssignments).values({ accountId: cell.accountId, principalType: 'group', principalId: groupId,
    roleId: role.id, scopeType: 'project', scopeId: cell.projectId, source: 'manual' });
  const granted = () => db.select({ roleId: roleAssignments.roleId }).from(roleAssignments).where(and(
    eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId), eq(roleAssignments.scopeId, cell.projectId)));
  try {
    const output = list ? { grants: [expect.objectContaining({ group_id: groupId, group_name: 'Grant target', role: 'member', member_count: 0, override_count: 0 })] }
      : remove ? { ok: true } : { project_id: cell.projectId, group_id: groupId, role: 'manager' };
    const applied = await assertIamOperation(cell, operation, {
      ...(list || create ? {} : { params: { groupId } }),
      ...(list || remove ? {} : { body: { group_id: groupId, role: 'manager' } }),
    }, {
      // Project routes retain a separate human membership floor even for
      // named sessions whose agent grant has all permissions.
      allowed: projectManager(cell) && cell.role !== 'none', output, status: create ? 201 : 200,
      ...(cell.role === 'none' && cell.caller !== 'person' && cell.caller !== 'my-kortix' && cell.caller !== 'service-account'
        ? { denialBody: { error: true, status: 403, message: 'You do not have access to this workspace' } } : {}),
      denial: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
      ...(list ? { preview: { grants: '[array]' } } : {}),
    });
    const rows = await granted();
    expect(rows).toHaveLength(create ? (applied ? 1 : 0) : (remove && applied ? 0 : 1));
    if (rows[0]) {
      const [storedRole] = await db.select({ key: iamRoles.key }).from(iamRoles).where(eq(iamRoles.roleId, rows[0].roleId));
      expect(storedRole?.key).toBe(applied && !list ? 'manager' : 'member');
    }
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, groupId));
    await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
    invalidateAccountBilling(cell.accountId);
  }
}])));
