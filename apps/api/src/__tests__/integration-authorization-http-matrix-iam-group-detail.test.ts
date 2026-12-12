import { expect } from 'bun:test';
import { accountGroupMembers, accountGroups, accountMembers, iamRoles, roleAssignments } from '@kortix/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountRead, assertIamOperation, inherited } from './helpers/authorization-http-matrix-iam';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const operations = ['iam.groups.get', 'iam.groups.members.list', 'iam.groups.project_grants.list'] as const;
registerAuthorizationMatrix('iam-group-detail', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const groupId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const time = new Date('2026-01-01T00:00:00.000Z');
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId, accountRole: 'member' });
  await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: 'Detail target', createdAt: time, updatedAt: time });
  await db.insert(accountGroupMembers).values({ groupId, userId, addedAt: time });
  const [role] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'member')));
  if (!role) throw new Error('Missing migrated project member role');
  await db.insert(roleAssignments).values({ accountId: cell.accountId, principalType: 'group', principalId: groupId,
    roleId: role.roleId, scopeType: 'project', scopeId: cell.projectId, source: 'manual', createdAt: time });
  const members = operation === 'iam.groups.members.list';
  const grants = operation === 'iam.groups.project_grants.list';
  const output = members ? { members: [{ user_id: userId, added_at: time.toISOString(), added_by: null }] }
    : grants ? { grants: [expect.objectContaining({ project_id: cell.projectId, role: 'member', granted_by: null, expires_at: null })] }
    : { group_id: groupId, name: 'Detail target', source: 'manual', created_at: time.toISOString(), updated_at: time.toISOString() };
  // Existing groups stay hidden from ordinary directory readers. The same
  // rows are returned to owners and independently granted bots.
  const hidden = inherited(cell) && cell.role !== 'owner' && cell.role !== 'none';
  try {
    if (hidden && cell.sessionCaller && cell.policy === 'ask-approve') {
      const execution = await cell.approvalId(await cell.request(operation, { params: { groupId } }), operation);
      expect(await cell.held(execution)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(execution, cell.decision)).status).toBe(200);
      await cell.runHeldCall(execution);
      const result = await cell.held(execution);
      expect(result).toMatchObject({ state: 'error', outcome: { upstream_status: 200 } });
      expect(result?.outcome?.message).toContain(`${operation} answered HTTP 404: {"error":"group not found"}`);
      return;
    }
    await assertIamOperation(cell, operation, { params: { groupId } }, {
      allowed: accountRead(cell), status: hidden ? 404 : 200,
      output: hidden ? { error: 'group not found' } : output, botOutput: output,
      ...(members && !hidden ? { preview: { members: '[array]' } } : {}),
      ...(grants && !hidden ? { preview: { grants: '[array]' } } : {}),
      denialAction: 'account.read',
    });
  } finally {
    await db.delete(roleAssignments).where(and(eq(roleAssignments.accountId, cell.accountId), eq(roleAssignments.principalId, groupId)));
    await db.delete(accountGroups).where(eq(accountGroups.groupId, groupId));
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from auth.users where id = ${userId}::uuid`);
  }
}])));
