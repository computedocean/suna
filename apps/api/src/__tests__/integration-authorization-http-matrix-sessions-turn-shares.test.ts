import { expect, mock } from 'bun:test';
import { SessionLogJournalRequestSchema } from '@kortix/api-contract/session-log';
import { projectSessionPublicShares, projectSessions, serviceAccounts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertResponseShare } from '../shared/session-public-shares';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Snapshots are persisted locally. No public URL is visited and no runtime starts.
// eslint-disable-next-line kortix-api/projects-surface -- Disable only remote runtime delivery.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
// eslint-disable-next-line kortix-api/projects-surface -- Seed native stored messages through the real journal writer.
const { ingestSessionLogJournal } = await import('../projects/session-log-ingest');
const at = '2026-12-01T10:00:00.000Z';
const snapshot = { title: 'Synthetic response', prompt: null, include_prompt: false, markdown: 'Synthetic response', agent_name: null, model_id: null, responded_at: at };
const rows = (sessionId: string) => db.select().from(projectSessionPublicShares).where(eq(projectSessionPublicShares.sessionId, sessionId));

async function conversation(cell: AuthorizationMatrixCell) {
  const sessionId = crypto.randomUUID();
  const owner = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : cell.userId;
  if (!owner) throw new Error('Missing local response owner');
  await db.insert(projectSessions).values({ sessionId, projectId: cell.projectId, accountId: cell.accountId,
    branchName: sessionId, createdBy: owner, status: 'stopped', visibility: 'project', agentName: 'mykortix',
    ...(cell.sessionId ? { parentSessionId: cell.sessionId, metadata: { spawned_by_session: cell.sessionId } } : {}) });
  const turnId = `user-${crypto.randomUUID()}`;
  const base = { schema: 'kortix.session/2', v: 1, thread_id: 'main', kind: 'turn', status: 'complete', in_context: true,
    model: null, usage: null, finish: null, error: null, created_at: at, completed_at: at,
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' }, ext: {} };
  const user = { ...base, message_id: turnId, seq: 1, role: 'user', blocks: [{ type: 'text', id: 'prompt', text: 'Synthetic private prompt', ext: {} }] };
  const assistant = { ...base, message_id: `assistant-${turnId}`, seq: 2, role: 'assistant', reply_to: turnId,
    blocks: [{ type: 'text', id: 'answer', text: 'Synthetic response', ext: {} }] };
  const journal = SessionLogJournalRequestSchema.parse({ generation: 0,
    session: { schema: 'kortix.session/2', v: 1, session_id: sessionId, title: 'Local response share', created_at: at,
      restore_grade: 'native', harness: { current: 'pi', history: [] }, selection: { agent: null, model: null },
      todos: [], pending: { questions: [], permissions: [] }, ext: {} },
    threads: [{ schema: 'kortix.session/2', v: 1, thread_id: 'main', parent_thread_id: null, spawned_by: null, agent: null, title: 'Main', created_at: at, ext: {} }],
    puts: [{ rev: 1, message: user }, { rev: 1, message: assistant }], tombstones: [] });
  expect(await ingestSessionLogJournal({ sessionId, projectId: cell.projectId, accountId: cell.accountId }, journal)).toMatchObject({ status: 200 });
  return { sessionId, turnId };
}

async function publish(cell: AuthorizationMatrixCell, operation: string, sessionId: string, turnId: string) {
  const response = await cell.request(operation, { params: { sessionId, turnId }, ...(operation.endsWith('.set') ? { body: { include_prompt: true } } : {}) });
  const allowed = cell.caller === 'person' && cell.role !== 'none';
  expect(response.status, operation).toBe(allowed ? 200 : 403);
  const output = await response.json();
  if (!allowed) {
    if (cell.sessionCaller && operation.endsWith('.get')) expect(output).toMatchObject({ code: 'operation_not_for_agents', operation });
    else if (cell.sessionCaller || cell.caller === 'service-account') expect(output.error).toBe("Publishing a response to the public web is the person's decision: the session owner or a project manager publishes it with Share on the response.");
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  return { allowed, output };
}

registerAuthorizationMatrix('sessions-turn-shares', {
  'sessions.turns.share.get': async cell => {
    const { sessionId, turnId } = await conversation(cell);
    const share = await upsertResponseShare({ sessionId, turnId, projectId: cell.projectId, accountId: cell.accountId, userId: cell.userId, snapshot });
    const before = await rows(sessionId);
    const { allowed, output } = await publish(cell, 'sessions.turns.share.get', sessionId, turnId);
    if (allowed) expect(output).toMatchObject({ share: { share_id: share.shareId, turn_id: turnId, stale: false, include_prompt: false } });
    expect(await rows(sessionId)).toEqual(before);
  },
  'sessions.turns.share.set': async cell => {
    const { sessionId, turnId } = await conversation(cell);
    const { allowed, output } = await publish(cell, 'sessions.turns.share.set', sessionId, turnId);
    const stored = await rows(sessionId);
    expect(stored).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(output).toMatchObject({ share: { share_id: stored[0]?.shareId, turn_id: turnId, stale: false, include_prompt: true } });
      expect(stored[0]?.snapshot).toMatchObject({ markdown: 'Synthetic response', prompt: 'Synthetic private prompt', include_prompt: true });
    }
  },
  'sessions.turns.share.delete': async cell => {
    const { sessionId, turnId } = await conversation(cell);
    const share = await upsertResponseShare({ sessionId, turnId, projectId: cell.projectId, accountId: cell.accountId, userId: cell.userId, snapshot });
    const response = await cell.request('sessions.turns.share.delete', { params: { sessionId, turnId } });
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'sessions.turns.share.delete' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'sessions.turns.share.delete');
      expect((await rows(sessionId)).find(row => row.shareId === share.shareId)?.revokedAt).toBeNull();
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(allowed ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) expect(output).toEqual({ share: null });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    const stored = (await rows(sessionId)).find(row => row.shareId === share.shareId);
    if (allowed) expect(stored?.revokedAt).toBeInstanceOf(Date);
    else expect(stored?.revokedAt).toBeNull();
  },
});
