import { afterAll, expect, mock, spyOn } from 'bun:test';
import { projectSessions, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { PlatinumProvider } from '../platform/providers/platinum';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The protocol peer is a loopback daemon. Only provider ingress discovery is
// replaced; authentication, handlers, config reload and quarantine stay real.
const calls: Array<{ sessionId: string; method: string; path: string }> = [];
// replica-local: synthetic daemon state belongs only to this suite process.
const applied = new Map<string, boolean>();
const report = (fresh: boolean) => ({ release_id: (fresh ? 'b' : 'a').repeat(64), desired_release_id: 'b'.repeat(64),
  source: 'release', mode: 'follow-base', proven: true, fallback_reason: null, failed_release_id: null });
const daemon = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const url = new URL(request.url);
  const sessionId = url.pathname.split('/')[1] ?? '';
  const path = url.pathname.slice(sessionId.length + 1);
  if (!applied.has(sessionId) || request.headers.get('authorization') !== `Bearer local-${sessionId}`) return Response.json({ error: 'unscoped local daemon request' }, { status: 403 });
  calls.push({ sessionId, method: request.method, path: `${path}${url.search}` });
  if (path === '/kortix/health') return Response.json({ agent_config_etag: applied.get(sessionId) ? 'fresh-etag' : 'prior-etag',
    commit_sha: 'c'.repeat(40), turn_in_flight: false, capabilities: ['config.release.v1'], config: report(applied.get(sessionId) === true) });
  if (path === '/kortix/config/converge' && request.method === 'POST') {
    applied.set(sessionId, true);
    return Response.json({ ok: true, outcome: 'applied', config: report(true), reload: null, reason: null });
  }
  throw new Error(`Unexpected local daemon request: ${request.method} ${path}`);
} });
const ingress = spyOn(PlatinumProvider.prototype, 'resolveIngress').mockImplementation(async (externalId, request) => {
  if (!externalId.startsWith('local-') || !applied.has(externalId.slice(6))) throw new Error('Only the local synthetic daemon is allowed');
  return { url: `http://127.0.0.1:${daemon.port}/${externalId.slice(6)}`, headers: {}, effectivePort: request.port };
});
const keyBefore = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-reload';
// eslint-disable-next-line kortix-api/projects-surface -- Only approval runtime wake-up is inert; the actual reload uses the loopback daemon.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
afterAll(() => { ingress.mockRestore(); config.PLATINUM_API_KEY = keyBefore; daemon.stop(true); });

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  let actor = cell.userId;
  if (cell.caller === 'service-account') {
    const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
    if (!service) throw new Error('Missing local service account');
    actor = service.serviceAccountId;
  }
  if (!cell.sessionId) {
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'mykortix', status: 'running', visibility: 'project' });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: cell.accountId, projectId: cell.projectId,
      status: 'active', provider: 'platinum', externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` } });
  } else {
    await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' }).where(eq(projectSessions.sessionId, sessionId));
    await db.update(sessionSandboxes).set({ externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` } }).where(eq(sessionSandboxes.sessionId, sessionId));
  }
  applied.set(sessionId, false);
  const start = calls.length;
  const row = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
  const before = await row();
  const response = await cell.request(operation, { params: { sessionId }, body: { refresh_repo: false } });
  const expected = { applied: true, previous_etag: 'prior-etag', etag: 'fresh-etag', repo_refreshed: false, commit_sha: 'c'.repeat(40),
    agent_files: 'updated', runtime_reload: null, turn_ended: null, config_path: 'release', release_outcome: 'applied', workspace_checkout: 'not-requested',
    release: { running_release_id: 'b'.repeat(64), desired_release_id: 'b'.repeat(64), proven: true } };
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
      if (allowed) {
        const output = JSON.parse(String(held?.outcome?.output_preview));
        expect(output.status).toBe(200);
        if (operation === 'sessions.reload') expect(output.data).toMatchObject({ ...expected, release: '[object]' });
        // Approval receipts bound long SSE previews; daemon effects below are exact.
        else expect(output.data).toMatch(/^\[\d+ chars omitted\]$/);
      }
    }
  } else {
    allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    if (!allowed) {
      const output = await response.json();
      expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    } else if (operation === 'sessions.reload') expect(await response.json()).toMatchObject(expected);
    else {
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const frames = (await response.text()).split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.replace(/^data: /, '')));
      expect(frames.filter(frame => frame.type === 'done')).toHaveLength(1);
      expect(frames.find(frame => frame.type === 'done')).toMatchObject({ type: 'done', result: expected });
      expect(frames.filter(frame => frame.type === 'error')).toEqual([]);
    }
  }
  expect(await row()).toEqual(before);
  expect(calls.slice(start)).toEqual(allowed ? [
    { sessionId, method: 'GET', path: '/kortix/health?turn=1' },
    { sessionId, method: 'POST', path: '/kortix/config/converge' },
    { sessionId, method: 'GET', path: '/kortix/health' },
  ] : []);
  expect(applied.get(sessionId)).toBe(allowed);
}
registerAuthorizationMatrix('sessions-reload-apply', {
  'sessions.reload': cell => contract(cell, 'sessions.reload'),
  'sessions.reload_stream': cell => contract(cell, 'sessions.reload_stream'),
});
