import { afterAll, expect } from 'bun:test';
import { accountGroups, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertIamOperation, inherited, projectManager } from './helpers/authorization-http-matrix-iam';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('iam-resource-grants', {
  'kortix.yaml': 'kortix_version: 3\ndefault_agent: fixture-agent\nagents:\n  fixture-agent:\n    description: Synthetic authorization fixture\n    prompt: Only test local authorization\n',
});
afterAll(() => upstream.remove());
const operations = ['resource_grants.list', 'resource_grants.create', 'resource_grants.delete'] as const;
registerAuthorizationMatrix('iam-resource-writes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const groupId = crypto.randomUUID();
  const grantId = crypto.randomUUID();
  const create = operation === 'resource_grants.create';
  const list = operation === 'resource_grants.list';
  await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'Resource target' });
  const [role] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'agent-user')));
  if (!role) throw new Error('Missing migrated agent-user marker role');
  if (!create) await db.insert(roleAssignments).values({ assignmentId: grantId, accountId: cell.accountId,
    principalType: 'group', principalId: groupId, roleId: role.roleId, scopeType: 'project', scopeId: cell.projectId,
    objectType: 'agent', objectId: 'fixture-agent', source: 'manual' });
  const grant = { resource_type: 'agent', resource_id: 'fixture-agent', principal_type: 'group', principal_id: groupId };
  try {
    const applied = await assertIamOperation(cell, operation, {
      ...(list || create ? {} : { params: { grantId } }), ...(create ? { body: grant } : {}),
    }, {
      allowed: projectManager(cell) && cell.role !== 'none', status: create ? 201 : 200,
      output: list ? { resources: { agents: [expect.objectContaining({ id: 'fixture-agent' })] },
        grants: [expect.objectContaining({ ...grant, grant_id: grantId, principal_label: 'Resource target', orphaned: false })] }
        : create ? grant : { ok: true },
      ...(list ? { preview: { resources: '[object]', grants: '[array]' } } : {}),
      denial: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
      ...(cell.role === 'none' && !inherited(cell) && cell.caller !== 'service-account'
        ? { denialBody: { error: true, status: 403, message: 'You do not have access to this workspace' } } : {}),
    });
    const rows = await db.select({ objectId: roleAssignments.objectId, objectType: roleAssignments.objectType }).from(roleAssignments)
      .where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    expect(rows).toEqual((create ? applied : list || !applied) ? [{ objectId: 'fixture-agent', objectType: 'agent' }] : []);
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, groupId));
  }
}])), { repoUrl: upstream.repoUrl });
