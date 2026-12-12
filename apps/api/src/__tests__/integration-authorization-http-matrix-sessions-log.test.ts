import { expect, mock } from 'bun:test';
import { SessionLogJournalRequestSchema } from '@kortix/api-contract/session-log';
import { projectSessions, sessionLogs } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only delivery of the approval resume into a cloud runtime is disabled.
// eslint-disable-next-line kortix-api/projects-surface -- The HTTP handler and held execution stay real.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
// eslint-disable-next-line kortix-api/projects-surface -- Reuse the production ingest to seed a valid stored native conversation.
const { ingestSessionLogJournal } = await import('../projects/session-log-ingest');

async function conversation(cell: AuthorizationMatrixCell) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
  const at = '2026-12-01T10:00:00.000Z';
  const message = { schema: 'kortix.session/2', v: 1, message_id: 'matrix-message', thread_id: 'main', seq: 1,
    role: 'user', kind: 'turn', status: 'complete', in_context: true, model: null, usage: null, finish: null,
    error: null, created_at: at, completed_at: null,
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks: [{ type: 'text', id: 'text', text: 'Synthetic stored conversation', ext: {} }], ext: {} };
  const request = SessionLogJournalRequestSchema.parse({ generation: 0,
    session: { schema: 'kortix.session/2', v: 1, session_id: sessionId, title: 'Local conversation', created_at: at,
      restore_grade: 'native', harness: { current: 'pi', history: [] }, selection: { agent: null, model: null },
      todos: [], pending: { questions: [], permissions: [] }, ext: {} },
    threads: [{ schema: 'kortix.session/2', v: 1, thread_id: 'main', parent_thread_id: null, spawned_by: null,
      agent: null, title: 'Main', created_at: at, ext: {} }], puts: [{ rev: 1, message }], tombstones: [] });
  expect(await ingestSessionLogJournal({ sessionId, projectId: cell.projectId, accountId: cell.accountId }, request))
    .toMatchObject({ status: 200, body: { acked: [{ message_id: 'matrix-message', rev: 1 }] } });
  return { sessionId, message };
}

async function read(cell: AuthorizationMatrixCell, operation: string, sessionId: string, expected: object, body?: object) {
  const before = await db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, sessionId));
  const response = await cell.request(operation, { params: { sessionId }, body });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(id);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
        const check = await cell.request(operation, { params: { sessionId }, body, credential: cell.person });
        expect(check.status).toBe(200);
        expect(await check.json()).toMatchObject(expected);
      }
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) expect(output).toMatchObject(expected);
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  expect(await db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, sessionId))).toEqual(before);
}

registerAuthorizationMatrix('sessions-log', {
  'sessions.log.get': async cell => {
    const { sessionId, message } = await conversation(cell);
    await read(cell, 'sessions.log.get', sessionId, { generation: 0, thread_id: 'main',
      messages: [message], has_more: false, source: 'store', session: { session_id: sessionId, title: 'Local conversation' } });
  },
  'sessions.log.switch_preflight': async cell => {
    const { sessionId } = await conversation(cell);
    await read(cell, 'sessions.log.switch_preflight', sessionId, { session_id: sessionId, from: 'pi', to: 'pi',
      available: false, reason: 'same_harness', losses: [], unsupported: [] }, { to: 'pi' });
  },
  'sessions.snapshot.get': async cell => {
    const { sessionId } = await conversation(cell);
    await read(cell, 'sessions.snapshot.get', sessionId, { session: { session_id: sessionId, agent_name: 'mykortix' },
      turn: { known: true, turns: [] }, queue: { known: true, prompts: [], held: false },
      log: { known: true, page: { generation: 0, thread_id: 'main', messages: [expect.objectContaining({ message_id: 'matrix-message' })] } } });
  },
  'sessions.open_bundle.get': async cell => {
    const { sessionId } = await conversation(cell);
    await read(cell, 'sessions.open_bundle.get', sessionId, { session: { session_id: sessionId, agent_name: 'mykortix' },
      turn: { known: true, turns: [] }, queue: { known: true, prompts: [], held: false },
      log: { known: true, page: { generation: 0, thread_id: 'main', messages: [expect.objectContaining({ message_id: 'matrix-message' })] } } });
  },
  'sessions.turn.get': async cell => {
    const { sessionId } = await conversation(cell);
    await read(cell, 'sessions.turn.get', sessionId, { turns: [] });
  },
});
