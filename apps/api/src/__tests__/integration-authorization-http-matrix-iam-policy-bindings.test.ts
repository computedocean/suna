import { expect } from 'bun:test';
import { accountGroups, creditAccounts, iamRoleActions, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateAccountBilling } from '../billing/services/billing-cache';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

const operations = ['iam.policies.create', 'iam.policies.update', 'iam.policies.delete', 'iam.policies.bulk_delete', 'iam.policies.bulk_import'] as const;
registerAuthorizationMatrix('iam-policy-bindings', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const groupId = crypto.randomUUID();
  const roleId = crypto.randomUUID();
  const policyId = crypto.randomUUID();
  const create = operation === 'iam.policies.create' || operation === 'iam.policies.bulk_import';
  const remove = operation === 'iam.policies.delete' || operation === 'iam.policies.bulk_delete';
  const update = operation === 'iam.policies.update';
  const until = '2099-01-01T00:00:00.000Z';
  await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'Policy target' });
  await db.insert(creditAccounts).values({ accountId: cell.accountId, demoEnterprise: true }).onConflictDoUpdate({ target: creditAccounts.accountId, set: { demoEnterprise: true } });
  invalidateAccountBilling(cell.accountId);
  await db.insert(iamRoles).values({ roleId, accountId: cell.accountId, key: 'policy_reader', name: 'Policy reader', scopeType: 'project' });
  await db.insert(iamRoleActions).values({ roleId, action: 'project.read' });
  if (!create) await db.insert(roleAssignments).values({ assignmentId: policyId, accountId: cell.accountId,
    principalType: 'group', principalId: groupId, roleId, scopeType: 'project', scopeId: cell.projectId, source: 'manual' });
  const binding = { principalType: 'group', principalId: groupId, roleId, scopeType: 'project', scopeId: cell.projectId,
    ...(update ? { expires_at: until } : {}) };
  const body = operation === 'iam.policies.bulk_delete' ? { policy_ids: [policyId] }
    : operation === 'iam.policies.bulk_import' ? { policies: [{ principal_type: 'group', principal_id: groupId,
      role_key: 'policy_reader', scope_type: 'project', scope_id: cell.projectId, effect: 'allow' }] }
    : binding;
  const output = operation === 'iam.policies.bulk_delete' ? { deleted: 1 }
    : operation === 'iam.policies.delete' ? { deleted: true }
    : operation === 'iam.policies.bulk_import' ? { attempted: 1, created: 1, skipped: 0, errors: [] }
    : { ...(update ? { policy_id: policyId } : {}), principal_type: 'group', principal_id: groupId, role_id: roleId,
      scope_type: 'project', scope_id: cell.projectId, effect: 'allow', conditions: {}, expires_at: update ? until : null };
  try {
    const applied = await assertIamOperation(cell, operation, {
      ...(create || operation === 'iam.policies.bulk_delete' ? {} : { params: { policyId } }),
      ...(operation === 'iam.policies.delete' ? {} : { body }),
    }, { allowed: accountAdmin(cell), output, status: operation === 'iam.policies.create' ? 201 : 200,
      ...(operation === 'iam.policies.bulk_import' ? { preview: { attempted: 1, created: 1, skipped: 0, errors: '[array]' } }
        : remove ? {} : { preview: { ...output, conditions: '[object]' } }),
    });
    const rows = await db.select().from(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    expect(rows).toHaveLength(create ? (applied ? 1 : 0) : (remove && applied ? 0 : 1));
    if (rows[0]) expect(rows[0]).toMatchObject({ roleId, scopeId: cell.projectId, principalType: 'group',
      expiresAt: update && applied ? new Date(until) : null });
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    await db.delete(iamRoles).where(eq(iamRoles.roleId, roleId));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, groupId));
    await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
    invalidateAccountBilling(cell.accountId);
  }
}])));
