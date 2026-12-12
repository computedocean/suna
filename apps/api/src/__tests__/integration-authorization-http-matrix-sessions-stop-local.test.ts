import { afterAll, expect, spyOn } from 'bun:test';
import { projectSessions, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { config } from '../config';
import { PlatinumProvider } from '../platform/providers/platinum';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// No real computer stops. Only provider power and daemon transport are synthetic;
// route authorization, stop claim, transaction and held decisions stay real.
const calls: Array<{ sessionId: string; kind: string }> = [];
// replica-local: synthetic peer scope belongs only to this suite process.
const peers = new Set<string>();
const daemon = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const url = new URL(request.url);
  const sessionId = url.pathname.split('/')[1] ?? '';
  if (!peers.has(sessionId) || request.headers.get('authorization') !== `Bearer local-${sessionId}`) return Response.json({ error: 'unscoped synthetic peer' }, { status: 403 });
  if (request.method !== 'POST' || !url.pathname.endsWith('/kortix/abort')) throw new Error('Unexpected local stop peer call');
  expect(request.headers.get('x-kortix-user-context')).toBeString();
  calls.push({ sessionId, kind: 'abort' });
  return Response.json({ ok: true });
} });
const ingress = spyOn(PlatinumProvider.prototype, 'resolveIngress').mockImplementation(async (externalId, request) => {
  const sessionId = externalId.replace(/^local-/, '');
  if (!peers.has(sessionId)) throw new Error('Only the local synthetic peer is allowed');
  return { url: `http://127.0.0.1:${daemon.port}/${sessionId}`, headers: {}, effectivePort: request.port };
});
const power = spyOn(PlatinumProvider.prototype, 'stop').mockImplementation(async externalId => {
  const sessionId = externalId.replace(/^local-/, '');
  if (!peers.has(sessionId)) throw new Error('Only the synthetic power peer is allowed');
  calls.push({ sessionId, kind: 'power-stop' });
});
const keyBefore = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-stop-peer';
afterAll(() => { ingress.mockRestore(); power.mockRestore(); config.PLATINUM_API_KEY = keyBefore; daemon.stop(true); });

registerAuthorizationMatrix('sessions-stop-local', {
  'sessions.stop': async cell => {
    const operation = 'sessions.stop';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let owner = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      owner = service.serviceAccountId;
    }
    if (!cell.sessionId) {
      await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId,
        createdBy: owner, agentName: 'mykortix', status: 'running', visibility: 'project' });
      await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: cell.accountId, projectId: cell.projectId,
        status: 'active', provider: 'platinum', externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` }, metadata: { synthetic: true } });
    } else await db.update(sessionSandboxes).set({ externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` }, metadata: { synthetic: true } }).where(eq(sessionSandboxes.sessionId, sessionId));
    peers.add(sessionId);
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    const before = await rows();
    const sandboxBefore = await boxes();
    const start = calls.length;
    const expected = { ok: true, session_id: sessionId, status: 'stopped' };
    const response = await cell.request(operation, { params: { sessionId } });
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(calls).toHaveLength(start);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toEqual({ status: 200, data: expected });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual(expected);
      else {
        const output = await response.json();
        expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      }
    }
    expect(calls.slice(start)).toEqual(allowed ? [{ sessionId, kind: 'abort' }, { sessionId, kind: 'power-stop' }] : []);
    if (!allowed) {
      expect(await rows()).toEqual(before);
      expect(await boxes()).toEqual(sandboxBefore);
    } else {
      expect((await rows())[0]).toMatchObject({ sessionId, status: 'stopped', createdBy: owner });
      const [box] = await boxes();
      expect(box).toMatchObject({ status: 'stopped', externalId: `local-${sessionId}`, metadata: { synthetic: true, stopReason: 'manual', stoppedBy: owner } });
      expect(box?.metadata?.stoppedAt).toBeString();
      expect(box?.metadata?.stopSettledAt).toBeString();
      expect(box?.metadata).not.toHaveProperty('lifecycleStopClaim');
      expect(box?.metadata).not.toHaveProperty('activeTurns');
    }
  },
});
