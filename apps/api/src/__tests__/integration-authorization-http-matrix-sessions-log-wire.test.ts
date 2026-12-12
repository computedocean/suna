import { expect } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { SessionLogJournalRequestSchema } from '@kortix/api-contract/session-log';
import { projectSessions, sessionLogMessages, sessionLogThreads, sessionLogs } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
// eslint-disable-next-line kortix-api/projects-surface -- Reuse the native ingest only to seed valid stored log reads; the tested operation always uses HTTP.
import { ingestSessionLogJournal } from '../projects/session-log-ingest';

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  const at = '2026-12-01T10:00:00.000Z';
  const message = { schema: 'kortix.session/2', v: 1, message_id: `wire-${crypto.randomUUID()}`, thread_id: 'main', seq: 1,
    role: 'user', kind: 'turn', status: 'complete', in_context: true, model: null, usage: null, finish: null,
    error: null, created_at: at, completed_at: null, producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks: [{ type: 'text', id: 'text', text: 'Synthetic daemon journal', ext: {} }], ext: {} };
  const batch = SessionLogJournalRequestSchema.parse({ generation: 0,
    session: { schema: 'kortix.session/2', v: 1, session_id: sessionId, title: 'Wire fixture', created_at: at,
      restore_grade: 'native', harness: { current: 'pi', history: [] }, selection: { agent: null, model: null },
      todos: [], pending: { questions: [], permissions: [] }, ext: {} },
    threads: [{ schema: 'kortix.session/2', v: 1, thread_id: 'main', parent_thread_id: null, spawned_by: null,
      agent: null, title: 'Main', created_at: at, ext: {} }], puts: [{ rev: 1, message }], tombstones: [] });
  if (operation !== 'sessions.log.journal') expect(await ingestSessionLogJournal({ sessionId, projectId: cell.projectId, accountId: cell.accountId }, batch))
    .toMatchObject({ status: 200, body: { acked: [{ message_id: message.message_id, rev: 1 }] } });
  const clear = async () => {
    await db.delete(sessionLogMessages).where(eq(sessionLogMessages.sessionId, sessionId));
    await db.delete(sessionLogThreads).where(eq(sessionLogThreads.sessionId, sessionId));
    await db.delete(sessionLogs).where(eq(sessionLogs.sessionId, sessionId));
  };
  const logs = () => db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, sessionId));
  const messages = () => db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, sessionId));
  const before = { logs: await logs(), messages: await messages() };
  const input = operation === 'sessions.log.journal' ? {
    headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    rawBody: new Blob([gzipSync(JSON.stringify(batch))]),
  } : {};
  const response = await cell.request(operation, { params: { sessionId }, ...input });
  const output = await response.json();
  // Workspace membership still gates personal/My Kortix credentials. Named
  // agents retain their independent service-account workspace authority.
  const workspaceDenied = cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix');
  const allowed = cell.sessionCaller && !workspaceDenied;
  expect(response.status).toBe(allowed ? 200 : 403);
  if (!allowed) {
    expect(output).toEqual(workspaceDenied ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
      : { error: 'The session log takes the session sandbox credential' });
    expect({ logs: await logs(), messages: await messages() }).toEqual(before);
    await clear();
    return;
  }
  if (operation === 'sessions.log.journal') {
    expect(output).toEqual({ acked: [{ message_id: message.message_id, rev: 1 }] });
    expect(await messages()).toEqual([expect.objectContaining({ sessionId, messageId: message.message_id, rev: 1, seq: 1, record: message })]);
    expect(await logs()).toEqual([expect.objectContaining({ sessionId, generation: 0, harnessCurrent: 'pi' })]);
  } else if (operation === 'sessions.log.manifest.get') {
    expect(output).toEqual({ generation: 0, messages: [{ message_id: message.message_id,
      content_hash: before.messages[0]?.contentHash, rev: 1, deleted: false }] });
    expect({ logs: await logs(), messages: await messages() }).toEqual(before);
  } else {
    expect(output).toMatchObject({ generation: 1, log: { session_id: sessionId, title: 'Wire fixture',
      threads: [{ thread_id: 'main', messages: [message] }] }, revs: { [message.message_id]: 1 }, seq_max: { main: 1 }, blobs: [] });
    expect(await logs()).toEqual(before.logs.map(log => ({ ...log, generation: 1 })));
    expect(await messages()).toEqual(before.messages);
  }
  const sibling = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId: sibling, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sibling, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  const siblingBatch = SessionLogJournalRequestSchema.parse({ ...batch, session: { ...batch.session, session_id: sibling } });
  expect(await ingestSessionLogJournal({ sessionId: sibling, projectId: cell.projectId, accountId: cell.accountId }, siblingBatch))
    .toMatchObject({ status: 200 });
  const siblingLogs = await db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, sibling));
  const refused = await cell.request(operation, { params: { sessionId: sibling }, ...input });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toEqual({ error: 'The session log takes the session sandbox credential' });
  expect(await db.select().from(sessionLogs).where(eq(sessionLogs.sessionId, sibling))).toEqual(siblingLogs);
  // The next operation gets an empty journal on the same live fixture credential.
  await clear();
}

registerAuthorizationMatrix('sessions-log-wire', {
  'sessions.log.journal': cell => contract(cell, 'sessions.log.journal'),
  'sessions.log.manifest.get': cell => contract(cell, 'sessions.log.manifest.get'),
  'sessions.log.restore': cell => contract(cell, 'sessions.log.restore'),
});
