import { accountTokens, connectorCalls, connectorHeldCalls, projectSessions } from '@kortix/db';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { actorForUser, actingTokenId, type Actor } from './actor';
import { accountMemberRow } from './membership-read';
import type { PersonApprovedOperation } from './kortix-rules';
import { db } from '../shared/db';
import { principalScopedMemos } from '../shared/principal-scoped-memos';
import { isUnattendedSession } from '../projects/surface';

/** Resolve authority for a critical operation inside the mutation's transaction.
 * The in-process context is only set by held-call replay, after digest and
 * current policy checks. A binding and an approval are not interchangeable. */
export async function approvedOperationPerson(actor: Actor, projectId: string, operationId: PersonApprovedOperation): Promise<{
  person: Actor; sessionId: string; tokenId: string; approvedBy: string;
}> {
  const tokenId = actingTokenId(actor);
  const executionId = actor.ctx.approvedExecutionId;
  if (!tokenId || !executionId) throw approvalRequired();
  const [binding] = await db.select({
    sessionId: projectSessions.sessionId,
    origin: projectSessions.origin,
    metadata: projectSessions.metadata,
    onBehalfOfUserId: accountTokens.onBehalfOfUserId,
    approvedBy: connectorCalls.approvedBy,
    approvalMfaVerified: sql<boolean>`coalesce(${connectorCalls.resultSummary}->'approval_mfa_verified' = 'true'::jsonb, false)`,
  }).from(accountTokens)
    .innerJoin(projectSessions, and(
      eq(projectSessions.sessionId, accountTokens.sessionId),
      eq(projectSessions.projectId, projectId), eq(projectSessions.accountId, actor.accountId),
    ))
    .innerJoin(connectorCalls, and(
      eq(connectorCalls.executionId, executionId), eq(connectorCalls.accountId, actor.accountId),
      eq(connectorCalls.projectId, projectId), sql`${connectorCalls.sessionId}::text = ${projectSessions.sessionId}`,
      eq(connectorCalls.actingUserId, actor.userId), eq(connectorCalls.actionPath, `kortix.${operationId}`),
      eq(connectorCalls.status, 'approved'),
    ))
    .innerJoin(connectorHeldCalls, and(
      eq(connectorHeldCalls.executionId, connectorCalls.executionId), eq(connectorHeldCalls.state, 'dispatched'),
      eq(connectorHeldCalls.accountId, actor.accountId), eq(connectorHeldCalls.projectId, projectId),
      gt(connectorHeldCalls.runDeadline, sql`now()`),
    ))
    .where(and(
      eq(accountTokens.tokenId, tokenId), eq(accountTokens.userId, actor.userId),
      eq(accountTokens.accountId, actor.accountId), eq(accountTokens.projectId, projectId),
      eq(accountTokens.status, 'active'), isNull(accountTokens.revokedAt),
      or(isNull(accountTokens.expiresAt), gt(accountTokens.expiresAt, sql`now()`)),
      sql`${projectSessions.metadata}->>'deletedAt' is null`,
    ))
    .limit(1).for('update');
  if (!binding?.approvedBy) throw approvalRequired();
  // Never borrow a different person's authority when a chat changed hands.
  // Unattended runs intentionally have no person: only the approver gives
  // authority for this call, without changing the session token.
  if (!(binding.onBehalfOfUserId === null && isUnattendedSession(binding)) &&
      (binding.onBehalfOfUserId !== actor.userId || binding.approvedBy !== actor.userId)) throw approvalRequired();
  const personId = binding.approvedBy;
  if (!(await accountMemberRow(actor.accountId, personId)).length) throw approvalRequired();
  for (const memo of principalScopedMemos) memo.invalidateByPrefix(`${personId}|`);
  const person = actorForUser(personId, actor.accountId, {
    ip: actor.ctx.ip,
    ...(binding.approvalMfaVerified ? { mfaAal: 'aal2' } : {}),
  });
  return { person, sessionId: binding.sessionId, tokenId, approvedBy: binding.approvedBy };
}

function approvalRequired(): HTTPException {
  return new HTTPException(403, { message: 'This operation requires an approved request from this workspace session.' });
}
