import { expect } from 'bun:test';
import { projectSessions, sessionMessageReactions, sessionLifecycleCommands, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('channels-reactions', Object.fromEntries(['reactions.list', 'reactions.add', 'reactions.remove'].map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const [sa] = await db.select().from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
  const principalId = cell.caller === 'service-account' ? sa?.serviceAccountId : cell.userId;
  if (!principalId) throw new Error('Missing fixture principal');
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: principalId });
  if (operation !== 'reactions.add') await db.insert(sessionMessageReactions).values({ accountId: cell.accountId, projectId: cell.projectId, sessionId, userId: principalId, messageKey: 'root', emoji: '🎉' });
  const input = operation === 'reactions.list' ? { query: { session_ids: sessionId } }
    : operation === 'reactions.add' ? { params: { sessionId }, body: { message_key: 'root', emoji: '🎉', confirm: false } }
    : { params: { sessionId }, query: { message_key: 'root', emoji: '🎉' } };
  const response = await cell.request(operation, input);
  let ran = false;
  if (cell.sessionCaller && operation === 'reactions.list' && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && operation === 'reactions.list' && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    }
  } else {
    const allowed = !cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account');
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      ran = true;
      if (operation === 'reactions.list') expect(output).toEqual({ reactions: [{ session_id: sessionId, message_key: 'root', emoji: '🎉', count: 1, user_ids: [principalId], option: null }] });
      if (operation === 'reactions.add') expect(output).toEqual({ ok: true, message_key: 'root', emoji: '🎉', answer: null });
      if (operation === 'reactions.remove') expect(output).toEqual({ removed: true, answered: false });
    } else if (cell.sessionCaller) expect(output).toHaveProperty('code', operation === 'reactions.list' ? cell.role === 'none' && cell.caller === 'my-kortix' ? 'workspace_access_denied' : 'REACTION_REQUIRES_HUMAN' : 'operation_not_for_agents');
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  const rows = await db.select().from(sessionMessageReactions).where(eq(sessionMessageReactions.sessionId, sessionId));
  expect(rows).toHaveLength(operation === 'reactions.add' ? ran ? 1 : 0 : operation === 'reactions.remove' && ran ? 0 : 1);
  if (rows.length) expect(rows[0]).toMatchObject({ userId: principalId, messageKey: 'root', emoji: '🎉', optionLabel: null });
  expect(await db.select().from(sessionLifecycleCommands).where(and(eq(sessionLifecycleCommands.projectId, cell.projectId), eq(sessionLifecycleCommands.sessionId, sessionId)))).toEqual([]);
}])), { metadata: { experimental: { channels: true } } });
