import { expect, mock } from 'bun:test';
import { projectSessions, sessionLifecycleCommands, sessionPendingQuestions } from '@kortix/db';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Approval dispatch and its durable resume remain real. Only delivery of that
// resume into a cloud runtime is disabled in this local synthetic contract.
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the runtime queue drain, never HTTP authorization.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function target(cell: AuthorizationMatrixCell) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project',
    metadata: { name: 'Synthetic authorization session' },
  });
  return sessionId;
}

async function read(cell: AuthorizationMatrixCell, operation: string, sessionId: string, expected: object) {
  const response = await cell.request(operation, { params: { sessionId } });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') return;
    await cell.runHeldCall(id);
    if (cell.decision === 'deny') {
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    } else {
      const final = await cell.held(id);
      expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      // The persisted preview intentionally collapses nested values. Verify
      // its actual handler status and the full response through a person read.
      expect(JSON.parse(String(final?.outcome?.output_preview))).toMatchObject({ status: 200 });
      const verified = await cell.request(operation, { params: { sessionId }, credential: cell.person });
      expect(verified.status).toBe(200);
      expect(await verified.json()).toMatchObject(expected);
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status, operation).toBe(allowed ? 200 : 403);
    const body = await response.json();
    if (allowed) expect(body, operation).toMatchObject(expected);
    else expect(body.message ?? body.error).toBe('You do not have access to this workspace');
  }
}

async function prompt(cell: AuthorizationMatrixCell, sessionId: string) {
  const commandId = crypto.randomUUID();
  const messageId = `matrix-${commandId}`;
  await db.insert(sessionLifecycleCommands).values({ commandId, sessionId, projectId: cell.projectId,
    accountId: cell.accountId, actorUserId: cell.userId, commandType: 'continue_session', source: 'test',
    payload: { clientMessageId: messageId, wireMessageId: messageId, text: 'Synthetic local message' },
    result: { held: true },
  });
  return { commandId, messageId };
}

registerAuthorizationMatrix('sessions-reads', {
  'sessions.get': async cell => {
    const sessionId = await target(cell);
    await read(cell, 'sessions.get', sessionId, { session_id: sessionId, project_id: cell.projectId,
      agent_name: 'mykortix', visibility: 'project', name: 'Synthetic authorization session' });
  },
  'sessions.participants.list': async cell => {
    const sessionId = await target(cell);
    const noPersonMember = cell.caller === 'service-account' && cell.role === 'none';
    await read(cell, 'sessions.participants.list', sessionId, { participants: noPersonMember ? [] : expect.arrayContaining([
      expect.objectContaining({ user_id: cell.userId }),
    ]), total: noPersonMember ? 0 : 1, multi_user: false });
  },
  'sessions.prompts.list': async cell => {
    const sessionId = await target(cell);
    const { commandId, messageId } = await prompt(cell, sessionId);
    await read(cell, 'sessions.prompts.list', sessionId, { prompts: [expect.objectContaining({ prompt_id: commandId,
      client_message_id: messageId, message_id: messageId, full_text: 'Synthetic local message', state: 'waiting', reason: 'held' })],
      sent: [], paired: [], observed_at: expect.any(String) });
  },
  'sessions.message_authors.list': async cell => {
    const sessionId = await target(cell);
    const { messageId } = await prompt(cell, sessionId);
    await read(cell, 'sessions.message_authors.list', sessionId, { authors: { [messageId]: {
      kind: 'member', user_id: cell.userId, email: `${cell.userId}@example.test`,
    } }, initial_author: null, stops: {} });
  },
  'sessions.question.get': async cell => {
    const sessionId = await target(cell);
    const id = crypto.randomUUID();
    const questions = [{ header: 'Local choice', question: 'Which synthetic option?', options: [{ label: 'One', description: 'First synthetic option' }], multiple: false, custom: false }];
    await db.insert(sessionPendingQuestions).values({ id, sessionId, accountId: cell.accountId, projectId: cell.projectId, requestId: 'matrix-question', questions });
    await read(cell, 'sessions.question.get', sessionId, { question: { id, session_id: sessionId, request_id: 'matrix-question', questions } });
  },
  'sessions.previews.list': async cell => {
    await read(cell, 'sessions.previews.list', await target(cell), { candidates: [
      { id: 'web', label: 'App preview', port: 3000, path: '/', source: 'default', status: 'unknown' },
      { id: 'vite', label: 'Frontend preview', port: 5173, path: '/', source: 'default', status: 'unknown' },
      { id: 'dev-server', label: 'Dev server', port: 8080, path: '/', source: 'default', status: 'unknown' },
      { id: 'api-docs', label: 'API docs', port: 8001, path: '/', source: 'default', status: 'unknown' },
    ] });
  },
  'sessions.model_usage.get': async cell => {
    await read(cell, 'sessions.model_usage.get', await target(cell), { latest: null, billed_cost: 0, turns: {} });
  },
  'sessions.usage.get': async cell => {
    const sessionId = await target(cell);
    await read(cell, 'sessions.usage.get', sessionId, { session_id: sessionId, currency: 'USD',
      total: { cost: 0, request_count: 0, billed_cost: 0 },
      sessions: [expect.objectContaining({ session_id: sessionId, cost: 0, depth: 0 })], hidden_sessions: 0, truncated: false });
  },
  'sessions.drives.list': async cell => {
    await read(cell, 'sessions.drives.list', await target(cell), { drives: [], personal: false, skipped: [], skippedMessage: null });
  },
  'sessions.network.get': async cell => {
    await read(cell, 'sessions.network.get', await target(cell), { environment: null, mode: 'open', allow: null,
      deny: null, enforced: null, blocked: null });
  },
});
