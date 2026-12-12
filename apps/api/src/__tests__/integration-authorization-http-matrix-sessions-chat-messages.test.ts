import { expect } from 'bun:test';
import { agentChatMessages, agentChats, connectorActions, connectorCalls, connectors, projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { installOperationExecutor } from '../shared/in-process-caller';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Observe the real route response without replacing auth or held-call dispatch.
// eslint-disable-next-line kortix-api/layers -- Integration test forwards approved calls to the assembled HTTP app.
const { app } = await import('../app');
let replayResponse: Response | null = null;
let replayCount = 0;
installOperationExecutor(async (request, env) => {
  replayCount++;
  const response = await app.fetch(request, env);
  replayResponse = response.clone();
  return response;
});

async function chat(cell: AuthorizationMatrixCell) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project' });
  const [row] = await db.insert(agentChats).values({ projectId: cell.projectId, agentName: `fixture-${crypto.randomUUID()}`,
    userId: cell.userId, currentSessionId: sessionId, generation: 1, lastMessageSeq: 2 }).returning();
  if (!row) throw new Error('Missing local chat');
  const priorId = crypto.randomUUID();
  await db.insert(agentChatMessages).values([
    { messageId: crypto.randomUUID(), chatId: row.chatId, seq: 1, author: 'person', userId: cell.userId, sessionId, text: 'Different older text', source: 'person' },
    { messageId: priorId, chatId: row.chatId, seq: 2, author: 'person', userId: cell.userId, sessionId, text: 'Distinct Needle text', source: 'person' },
  ]);
  return { sessionId, chatId: row.chatId, priorId,
    rows: () => db.select().from(agentChatMessages).where(eq(agentChatMessages.chatId, row.chatId)).orderBy(agentChatMessages.seq) };
}

async function exercise(cell: AuthorizationMatrixCell, operation: string) {
  const fixture = await chat(cell);
  const writing = operation === 'sessions.chatMessages.create';
  const messageId = crypto.randomUUID();
  const expected = writing
    ? { message: { message_id: messageId, chat_id: fixture.chatId, session_id: fixture.sessionId, author: 'agent', source: 'cli', text: 'Synthetic approved post' } }
    : { messages: [expect.objectContaining({ message_id: fixture.priorId, seq: 2, text: 'Distinct Needle text' })], has_more: false };
  const input = { params: { sessionId: fixture.sessionId }, ...(writing
    ? { body: { message_id: messageId, text: 'Synthetic approved post' } }
    : { query: { q: 'nEeDlE', before: 3, limit: 1 } }) };
  const before = await fixture.rows();
  const response = await cell.request(operation, input);
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const executionId = await cell.approvalId(response, operation);
    expect(await fixture.rows()).toEqual(before);
    expect(await db.select({ action: connectorCalls.actionPath, session: connectorCalls.sessionId })
      .from(connectorCalls).where(eq(connectorCalls.executionId, executionId)))
      .toEqual([{ action: `kortix.${operation}`, session: cell.sessionId }]);
    expect((await cell.resolve(executionId, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    const count = replayCount;
    replayResponse = null;
    await cell.runHeldCall(executionId);
    if (cell.role !== 'none' && cell.decision === 'approve') {
      expect(await cell.held(executionId)).toMatchObject({ state: 'ok' });
      if (!replayResponse) throw new Error('Missing approved HTTP response');
      const replay: Response = replayResponse;
      expect(replay.status).toBe(writing ? 201 : 200);
      expect(await replay.json()).toMatchObject(expected);
      expect(replayCount).toBe(count + 1);
      executed = true;
    } else {
      expect(await cell.held(executionId)).toMatchObject({ state: cell.role === 'none' ? 'held' : 'cancelled' });
      expect(replayCount).toBe(count);
    }
    const afterRun = replayCount;
    await cell.runHeldCall(executionId);
    expect(replayCount).toBe(afterRun);
  } else {
    const allowed = cell.sessionCaller && cell.role !== 'none';
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? writing ? 201 : 200 : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toMatchObject(expected);
      executed = true;
    } else if (cell.role !== 'none' || cell.caller === 'service-account') expect(output).toMatchObject({ code: 'bot_forbidden' });
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  if (writing && executed) {
    expect(await fixture.rows()).toEqual([...before, expect.objectContaining({ messageId, sessionId: fixture.sessionId,
      author: 'agent', userId: null, text: 'Synthetic approved post', seq: 3 })]);
  } else expect(await fixture.rows()).toEqual(before);

  // The actual catalog preserves exact IDs and does not invent lowercase aliases.
  const catalog = await db.select({ path: connectorActions.path }).from(connectorActions)
    .innerJoin(connectors, eq(connectors.connectorId, connectorActions.connectorId))
    .where(and(eq(connectors.projectId, cell.projectId), eq(connectors.slug, 'kortix')));
  expect(catalog).toContainEqual({ path: operation });
  expect(catalog).not.toContainEqual({ path: operation.toLowerCase() });
  if (cell.sessionCaller) {
    const unknown = await cell.request('connectors.session.call', { body: { connector: 'kortix', action: 'sessions.chatmessages.missing', args: {} } });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ status: 'denied', reason: 'action_not_found' });
    expect(await fixture.rows()).toHaveLength(before.length + Number(writing && executed));
  }
  await db.delete(agentChats).where(eq(agentChats.chatId, fixture.chatId));
}

registerAuthorizationMatrix('sessions-chat-messages', {
  'sessions.chatMessages.create': cell => exercise(cell, 'sessions.chatMessages.create'),
  'sessions.chatMessages.list': cell => exercise(cell, 'sessions.chatMessages.list'),
}, { metadata: { experimental: { kortix_bot: true } } });
