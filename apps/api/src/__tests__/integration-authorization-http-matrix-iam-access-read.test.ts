import { expect } from 'bun:test';
import { accountMembers, iamRoles, roleAssignments, serviceAccounts } from '@kortix/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { assertIamOperation, inherited, projectManager } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

registerAuthorizationMatrix('iam-access-read', { 'access.members.list': async (cell) => {
  const userId = crypto.randomUUID();
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  const [role] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'member')));
  if (!role) throw new Error('Missing migrated project member role');
  await db.insert(roleAssignments).values({ accountId: cell.accountId, principalType: 'user', principalId: userId,
    roleId: role.roleId, scopeType: 'project', scopeId: cell.projectId, source: 'manual' });
  const manage = projectManager(cell);
  const self = expect.objectContaining({ user_id: cell.userId, account_role: cell.role === 'owner' ? 'owner' : 'member',
    effective_project_role: cell.role === 'owner' || cell.role === 'manager' ? 'manager' : 'member' });
  const target = expect.objectContaining({ user_id: userId, account_role: 'member', project_role: 'member', effective_project_role: 'member', has_implicit_access: false });
  const output = { project_id: cell.projectId, can_manage: manage, members: manage ? expect.arrayContaining([self, target]) : [self], group_access: [] };
  try {
    const bot = cell.caller === 'service-account';
    await assertIamOperation(cell, 'access.members.list', {}, {
      allowed: bot || cell.role !== 'none',
      output: bot ? { project_id: cell.projectId, can_manage: false, members: [], group_access: [] } : output,
      preview: { project_id: cell.projectId, can_manage: manage, members: '[array]', group_access: '[array]' },
      botOutput: { project_id: cell.projectId, can_manage: false, members: [], group_access: [] },
      denial: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
      ...(cell.role === 'none' && !inherited(cell) && cell.caller !== 'service-account'
        ? { denialBody: { error: true, status: 403, message: 'You do not have access to this workspace' } } : {}),
    });
    if (bot) {
      const [service] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
        .where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service-account fixture');
      await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, service.id)));
      invalidateIamCacheForUser(service.id);
      const revoked = await cell.request('access.members.list');
      expect(revoked.status).toBe(403);
      expect(await revoked.json()).toEqual({ error: 'You do not have access to this workspace', code: 'workspace_access_denied' });
    }
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, userId)));
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
} });
