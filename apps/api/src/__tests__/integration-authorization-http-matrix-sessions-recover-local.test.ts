import { afterAll, expect } from 'bun:test';
import { SessionLogJournalRequestSchema } from '@kortix/api-contract/session-log';
import { projectSessions, serviceAccounts, sessionSandboxes, sessionLogMessages } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Seed a real saved native conversation; recovery is exercised only through HTTP.
import { ingestSessionLogJournal } from '../projects/session-log-ingest';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const original = { SESSION_LOG_INGEST_ENABLED: config.SESSION_LOG_INGEST_ENABLED, SESSION_LOG_RESTORE_ENABLED: config.SESSION_LOG_RESTORE_ENABLED };
config.SESSION_LOG_INGEST_ENABLED = true;
config.SESSION_LOG_RESTORE_ENABLED = true;
afterAll(() => Object.assign(config, original));

registerAuthorizationMatrix('sessions-recover-local', {
  'sessions.recover': async cell => {
    // The calling session stays live. Its own already-lost child has a stopped
    // lease and cannot call for itself. No provider or new computer is started.
    const operation = 'sessions.recover';
    const sessionId = crypto.randomUUID();
    const agent = cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent';
    let owner = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      owner = service.serviceAccountId;
    }
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId,
      createdBy: owner, agentName: agent, status: 'stopped', visibility: 'project', parentSessionId: cell.sessionId,
      metadata: { synthetic: true, ...(cell.sessionId ? { spawned_by_session: cell.sessionId } : {}) } });
    const externalId = `lost-local-${sessionId}`;
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: cell.accountId, projectId: cell.projectId,
      status: 'stopped', provider: 'platinum', externalId, metadata: { synthetic: true, runtimeIdentityState: 'unavailable',
        runtimeUnavailableReason: 'synthetic-lost', runtimeUnavailableAt: '2026-01-01T00:00:00.000Z', preservedExternalId: externalId,
        providerRemovedAt: '2026-01-01T00:00:00.000Z' } });
    const at = '2026-01-01T00:00:00.000Z';
    const message = { schema: 'kortix.session/2', v: 1, message_id: `recover-${sessionId}`, thread_id: 'main', seq: 1,
      role: 'user', kind: 'turn', status: 'complete', in_context: true, model: null, usage: null, finish: null,
      error: null, created_at: at, completed_at: null, producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
      blocks: [{ type: 'text', id: 'text', text: 'Synthetic saved recovery conversation', ext: {} }], ext: {} };
    const batch = SessionLogJournalRequestSchema.parse({ generation: 0,
      session: { schema: 'kortix.session/2', v: 1, session_id: sessionId, title: 'Recovery fixture', created_at: at,
        restore_grade: 'native', harness: { current: 'pi', history: [] }, selection: { agent: null, model: null },
        todos: [], pending: { questions: [], permissions: [] }, ext: {} },
      threads: [{ schema: 'kortix.session/2', v: 1, thread_id: 'main', parent_thread_id: null, spawned_by: null,
        agent: null, title: 'Main', created_at: at, ext: {} }], puts: [{ rev: 1, message }], tombstones: [] });
    expect(await ingestSessionLogJournal({ sessionId, projectId: cell.projectId, accountId: cell.accountId }, batch)).toMatchObject({ status: 200 });
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    const transcript = () => db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, sessionId));
    const before = await rows();
    const boxBefore = await boxes();
    const logBefore = await transcript();
    const response = await cell.request(operation, { params: { sessionId } });
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await boxes()).toEqual(boxBefore);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toEqual({ status: 200, data: { ok: true } });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual({ ok: true });
      else {
        const output = await response.json();
        expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      }
    }
    expect(await transcript()).toEqual(logBefore);
    if (!allowed) {
      expect(await rows()).toEqual(before);
      expect(await boxes()).toEqual(boxBefore);
    } else {
      const [saved] = await rows();
      const [box] = await boxes();
      expect(saved).toMatchObject({ status: 'stopped', createdBy: owner, metadata: { synthetic: true } });
      expect(saved?.metadata?.lostRecoveredAt).toBeString();
      expect(box).toMatchObject({ status: 'stopped', externalId: null,
        metadata: { synthetic: true, ephemeralRetiredExternalId: externalId } });
      expect(box?.metadata?.providerRemovedAt).toBeString();
      for (const key of ['runtimeIdentityState', 'runtimeUnavailableReason', 'runtimeUnavailableAt', 'preservedExternalId']) expect(box?.metadata).not.toHaveProperty(key);
    }
  },
});
