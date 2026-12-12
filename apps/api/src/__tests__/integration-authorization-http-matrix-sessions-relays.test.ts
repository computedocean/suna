import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { auditEvents, projectSessions, sessionPendingPermissions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

async function target(cell: AuthorizationMatrixCell, sessionId = cell.sessionId ?? crypto.randomUUID()) {
  if (sessionId !== cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  return sessionId;
}

const workspaceDenied = (cell: AuthorizationMatrixCell) => cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix');
const workspaceRefusal = { code: 'workspace_access_denied', error: 'You do not have access to this workspace' };

registerAuthorizationMatrix('sessions-relays', {
  'sessions.audit.events.ingest': async cell => {
    const operation = 'sessions.audit.events.ingest';
    const sessionId = await target(cell);
    const sourceId = createHash('sha256').update(crypto.randomUUID()).digest('hex');
    const event = { event_id: sourceId, source_revision: crypto.randomUUID(), type: 'tool.execute.after',
      occurred_at: new Date().toISOString(), runtime_session_id: 'synthetic-runtime', outcome: 'success', phase: 'completed',
      input_summary: { tool: 'read', status: 'completed' }, output_summary: { type: 'object' },
      input_sha256: 'b'.repeat(64), output_sha256: 'c'.repeat(64) };
    const rows = () => db.select().from(auditEvents).where(and(eq(auditEvents.sessionId, sessionId), eq(auditEvents.sourceRecordId, sourceId)));
    const input = { events: [event], source: 'runtime', harness: 'pi' };
    const response = await cell.request(operation, { params: { sessionId }, body: input });
    const allowed = cell.sessionCaller && !workspaceDenied(cell);
    expect(response.status).toBe(allowed ? 200 : 403);
    if (!allowed) {
      expect(await response.json()).toEqual(workspaceDenied(cell) ? workspaceRefusal : { error: 'audit ingestion requires a sandbox token' });
      expect(await rows()).toEqual([]);
      return;
    }
    expect(await response.json()).toEqual({ accepted: 1, inserted: 1, duplicates: 0, suppressed: 0 });
    const inserted = await rows();
    expect(inserted).toEqual([expect.objectContaining({ sessionId, projectId: cell.projectId, accountId: cell.accountId,
      sourceRecordId: sourceId, sourceRevision: event.source_revision, action: 'agent.tool.execute.after',
      authoritativeSource: 'runtime', sourceLedger: 'agent_events', inputSha256: event.input_sha256, outputSha256: event.output_sha256 })]);
    const replay = await cell.request(operation, { params: { sessionId }, body: input });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ accepted: 1, inserted: 0, duplicates: 1, suppressed: 0 });
    expect(await rows()).toEqual(inserted);
    const siblingId = await target(cell, crypto.randomUUID());
    const sibling = await cell.request(operation, { params: { sessionId: siblingId }, body: input });
    expect(sibling.status).toBe(403);
    expect(await sibling.json()).toEqual({ error: 'sandbox token is not scoped to this session' });
    expect(await rows()).toEqual(inserted);
  },
  'turn_permission.relay': async cell => {
    const operation = 'turn_permission.relay';
    const sessionId = await target(cell);
    const requestId = `permission-${crypto.randomUUID()}`;
    const argsHash = createHash('sha256').update(requestId).digest('hex');
    // Consume an existing local human decision: no new notification or tool is sent.
    const [approved] = await db.insert(sessionPendingPermissions).values({ accountId: cell.accountId, projectId: cell.projectId,
      sessionId, surfaceSessionId: sessionId, requestId, tool: 'read', permission: 'read', argsHash,
      decision: 'once', decidedAt: new Date().toISOString(), decidedBy: cell.userId }).returning();
    if (!approved) throw new Error('Missing local approved permission');
    const rows = () => db.select().from(sessionPendingPermissions).where(eq(sessionPendingPermissions.id, approved.id));
    const response = await cell.request(operation, { body: { session_id: sessionId, request_id: requestId,
      permission: 'read', tool: 'read', args_hash: argsHash, patterns: [] } });
    const allowed = cell.sessionCaller && !workspaceDenied(cell);
    expect(response.status).toBe(allowed ? 200 : 403);
    if (!allowed) {
      expect(await response.json()).toEqual(workspaceDenied(cell) ? workspaceRefusal : { error: 'turn-permission requires a sandbox token' });
      expect(await rows()).toEqual([approved]);
      return;
    }
    expect(await response.json()).toEqual({ ok: true, notified: false, approved: true });
    const consumed = (await rows())[0];
    expect(consumed).toMatchObject({ id: approved.id, decision: 'once', argsHash, consumedAt: expect.any(String) });
    const siblingId = await target(cell, crypto.randomUUID());
    const sibling = await cell.request(operation, { body: { session_id: siblingId, request_id: requestId,
      permission: 'read', tool: 'read', args_hash: argsHash, patterns: [] } });
    expect(sibling.status).toBe(403);
    expect(await sibling.json()).toEqual({ error: 'sandbox token is not scoped to this session' });
    expect((await rows())[0]).toEqual(consumed);
  },
  'turn_stream.relay': async cell => {
    const operation = 'turn_stream.relay';
    const sessionId = await target(cell);
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const before = await rows();
    // A daemon root pin changes only the synthetic row: no live stream, channel,
    // turn delivery, model request, sandbox start or external runtime is used.
    const runtimeId = `ses-local-${crypto.randomUUID()}`;
    const response = await cell.request(operation, { body: { session_id: sessionId, kind: 'runtime_session', runtime_session_id: runtimeId } });
    const allowed = cell.sessionCaller && !workspaceDenied(cell);
    expect(response.status).toBe(allowed ? 200 : 403);
    if (!allowed) {
      const output = await response.json();
      if (workspaceDenied(cell)) expect(output).toEqual(workspaceRefusal);
      else expect(output).toEqual({ error: 'runtime_session requires a sandbox token' });
      expect(await rows()).toEqual(before);
      return;
    }
    expect(await response.json()).toEqual({ ok: true });
    expect((await rows())[0]).toMatchObject({ sessionId, runtimeSessionId: runtimeId });
    const after = await rows();
    const siblingId = await target(cell, crypto.randomUUID());
    const siblingBefore = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, siblingId));
    const sibling = await cell.request(operation, { body: { session_id: siblingId, kind: 'runtime_session', runtime_session_id: runtimeId } });
    expect(sibling.status).toBe(403);
    expect(await sibling.json()).toEqual({ error: 'sandbox token is not scoped to this session' });
    expect(await rows()).toEqual(after);
    expect(await db.select().from(projectSessions).where(eq(projectSessions.sessionId, siblingId))).toEqual(siblingBefore);
  },
});
