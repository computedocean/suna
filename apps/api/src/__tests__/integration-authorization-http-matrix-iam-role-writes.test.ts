import { expect } from 'bun:test';
import { creditAccounts, iamRoleActions, iamRoles } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateAccountBilling } from '../billing/services/billing-cache';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

const operations = ['iam.roles.create', 'iam.roles.update', 'iam.roles.delete', 'iam.roles.permissions.set'] as const;
registerAuthorizationMatrix('iam-role-writes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  // Valid enterprise entitlement is local synthetic state, not a bypass of IAM.
  await db.insert(creditAccounts).values({ accountId: cell.accountId, demoEnterprise: true }).onConflictDoUpdate({
    target: creditAccounts.accountId, set: { demoEnterprise: true },
  });
  invalidateAccountBilling(cell.accountId);
  const create = operation === 'iam.roles.create';
  const remove = operation === 'iam.roles.delete';
  const permissions = operation === 'iam.roles.permissions.set';
  const roleId = crypto.randomUUID();
  const key = `reader_${crypto.randomUUID().replaceAll('-', '')}`;
  if (!create) {
    await db.insert(iamRoles).values({ roleId, accountId: cell.accountId, key, name: 'Before', scopeType: 'project' });
    await db.insert(iamRoleActions).values({ roleId, action: 'project.read' });
  }
  const output = remove ? { deleted: true }
    : permissions ? { role_id: roleId, actions: ['project.session.read'], workspace_actions: ['workspace.session.read'] }
    : { ...(create ? {} : { role_id: roleId }), key, name: 'After', resource_type: 'project', is_system: false, account_id: cell.accountId };
  const body = create ? { key, name: 'After', resourceType: 'project', actions: ['project.read'] }
    : permissions ? { actions: ['project.session.read'] } : { name: 'After' };
  try {
    const applied = await assertIamOperation(cell, operation, { ...(create ? {} : { params: { roleId } }), ...(remove ? {} : { body }) }, {
      allowed: accountAdmin(cell), output, status: create ? 201 : 200,
      ...(permissions ? { preview: { role_id: roleId, actions: '[array]', workspace_actions: '[array]' } } : {}),
    });
    const rows = await db.select().from(iamRoles).where(and(eq(iamRoles.accountId, cell.accountId), eq(iamRoles.key, key)));
    expect(rows).toHaveLength(create ? (applied ? 1 : 0) : (remove && applied ? 0 : 1));
    if (rows[0]) {
      expect(rows[0].name).toBe(applied && !permissions ? 'After' : 'Before');
      const actions = await db.select({ action: iamRoleActions.action }).from(iamRoleActions).where(eq(iamRoleActions.roleId, rows[0].roleId));
      expect(actions).toEqual([{ action: applied && permissions ? 'project.session.read' : 'project.read' }]);
    }
  } finally {
    await db.delete(iamRoles).where(and(eq(iamRoles.accountId, cell.accountId), eq(iamRoles.key, key)));
    await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
    invalidateAccountBilling(cell.accountId);
  }
}])));
