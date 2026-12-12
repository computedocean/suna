import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { accountGroups, accountSessionActivity, iamRoles, roleAssignments, scimTokens } from '@kortix/db';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, accountRead, assertIamOperation } from './helpers/authorization-http-matrix-iam';

const operations = ['iam.sessions.list', 'iam.scim_tokens.list', 'iam.session_oversight.get', 'iam.resource_grants.list'] as const;
registerAuthorizationMatrix('iam-footprints', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const id = crypto.randomUUID();
  const time = new Date('2026-01-01T00:00:00.000Z');
  const sessions = operation === 'iam.sessions.list';
  const scim = operation === 'iam.scim_tokens.list';
  const oversight = operation === 'iam.session_oversight.get';
  const resource = operation === 'iam.resource_grants.list';
  if (sessions) await db.insert(accountSessionActivity).values({ accountId: cell.accountId, userId: cell.userId,
    sessionId: id, firstSeenAt: time, lastSeenAt: time, userAgent: 'synthetic-matrix', ip: '127.0.0.1' });
  if (scim) await db.insert(scimTokens).values({ tokenId: id, accountId: cell.accountId, name: 'Synthetic SCIM',
    secretHash: createHash('sha256').update(id).digest('hex'), publicPrefix: 'synthetic-only', createdAt: time });
  if (resource) {
    await db.insert(accountGroups).values({ groupId: id, accountId: cell.accountId, name: 'Footprint target' });
    const [role] = await db.select({ roleId: iamRoles.roleId }).from(iamRoles).where(and(isNull(iamRoles.accountId), eq(iamRoles.scopeType, 'project'), eq(iamRoles.key, 'agent-user')));
    if (!role) throw new Error('Missing migrated agent-user role');
    await db.insert(roleAssignments).values({ assignmentId: id, accountId: cell.accountId, principalType: 'group',
      principalId: id, roleId: role.roleId, scopeType: 'project', scopeId: cell.projectId, objectType: 'agent',
      objectId: 'fixture-agent', source: 'manual' });
  }
  const output = sessions ? { sessions: [expect.objectContaining({ user_id: cell.userId, session_id: id,
    first_seen_at: time.toISOString(), last_seen_at: time.toISOString(), revoked_at: null, revoked_reason: null,
    ip: '127.0.0.1', user_agent: 'synthetic-matrix' })] }
    : scim ? { tokens: [expect.objectContaining({ token_id: id, name: 'Synthetic SCIM', public_prefix: 'synthetic-only',
      status: 'active', created_at: time.toISOString(), expires_at: null, revoked_at: null })] }
    : oversight ? { enabled: false, can_change: cell.caller !== 'service-account' && cell.role === 'owner' }
    : { grants: [expect.objectContaining({ grant_id: id, project_id: cell.projectId, resource_type: 'agent',
      resource_id: 'fixture-agent', principal_type: 'group', principal_id: id, principal_label: 'Footprint target' })] };
  try {
    await assertIamOperation(cell, operation, {}, {
      allowed: oversight ? accountRead(cell) : accountAdmin(cell), output,
      ...(sessions ? { preview: { sessions: '[array]' } } : {}),
      ...(scim ? { preview: { tokens: '[array]' } } : {}),
      ...(resource ? { preview: { grants: '[array]' } } : {}),
      ...(oversight ? { botOutput: { enabled: false, can_change: false } } : {}),
    });
  } finally {
    if (sessions) await db.delete(accountSessionActivity).where(eq(accountSessionActivity.sessionId, id));
    if (scim) await db.delete(scimTokens).where(eq(scimTokens.tokenId, id));
    if (resource) {
      await db.delete(roleAssignments).where(eq(roleAssignments.assignmentId, id));
      await db.delete(accountGroups).where(eq(accountGroups.groupId, id));
    }
  }
}])));
