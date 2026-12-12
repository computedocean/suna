import { afterAll, expect, spyOn } from 'bun:test';
import { projectSessions, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { config } from '../config';
import { PlatinumProvider } from '../platform/providers/platinum';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// A protocol peer only; no real repository push, runtime or provider request.
const calls: Array<{ sessionId: string; method: string; path: string; body: unknown }> = [];
// replica-local: synthetic daemon scope exists only for this suite process.
const peers = new Set<string>();
const head = 'd'.repeat(40);
const daemon = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  const url = new URL(request.url);
  const sessionId = url.pathname.split('/')[1] ?? '';
  if (!peers.has(sessionId) || request.headers.get('authorization') !== `Bearer local-${sessionId}`) return Response.json({ error: 'unscoped synthetic peer' }, { status: 403 });
  const path = url.pathname.slice(sessionId.length + 1);
  if (path !== '/kortix/git/commit-push' || request.method !== 'POST') throw new Error('Unexpected local commit peer call');
  calls.push({ sessionId, method: request.method, path, body: await request.json() });
  return Response.json({ ok: true, committed: true, pushed: true, nothingToDo: false, branch: sessionId, headSha: head });
} });
const ingress = spyOn(PlatinumProvider.prototype, 'resolveIngress').mockImplementation(async (externalId, request) => {
  const sessionId = externalId.replace(/^local-/, '');
  if (!peers.has(sessionId)) throw new Error('Only the local synthetic peer is allowed');
  return { url: `http://127.0.0.1:${daemon.port}/${sessionId}`, headers: {}, effectivePort: request.port };
});
const keyBefore = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-commit-peer';
afterAll(() => { ingress.mockRestore(); config.PLATINUM_API_KEY = keyBefore; daemon.stop(true); });

registerAuthorizationMatrix('sessions-commit-push', {
  'sessions.commit_push': async cell => {
    const operation = 'sessions.commit_push';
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
        status: 'active', provider: 'platinum', externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` } });
    } else await db.update(sessionSandboxes).set({ externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` } }).where(eq(sessionSandboxes.sessionId, sessionId));
    peers.add(sessionId);
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    const before = await rows();
    const sandboxBefore = await boxes();
    const start = calls.length;
    const message = 'Save synthetic local fixture';
    const expected = { committed: true, pushed: true, nothing_to_do: false, branch: sessionId, head_sha: head };
    const response = await cell.request(operation, { params: { sessionId }, body: { message } });
    const mayPush = cell.caller !== 'service-account' && (cell.caller === 'person' || cell.caller === 'my-kortix'
      ? cell.role === 'owner' || cell.role === 'manager' : cell.role !== 'none');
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
        allowed = cell.decision === 'approve' && mayPush;
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : mayPush ? { state: 'ok' } : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toEqual({ status: 200, data: expected });
      }
    } else {
      allowed = mayPush;
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual(expected);
      else {
        const output = await response.json();
        if (cell.caller === 'service-account') expect(output).toMatchObject({ code: 'service_account_scope_insufficient', action: 'project.gitops.push' });
        else if (cell.role === 'member') expect(output).toMatchObject({ code: 'project_role_insufficient', action: 'project.gitops.push' });
        else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      }
    }
    expect(await rows()).toEqual(before);
    expect(await boxes()).toEqual(sandboxBefore);
    expect(calls.slice(start)).toEqual(allowed ? [{ sessionId, method: 'POST', path: '/kortix/git/commit-push', body: { message } }] : []);
  },
});
