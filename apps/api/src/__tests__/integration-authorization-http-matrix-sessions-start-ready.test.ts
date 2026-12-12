import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { projectSessions, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { PlatinumProvider } from '../platform/providers/platinum';
import { runtimeAssetsManifest } from '../runtime-assets/manifest';
import { upsertResourceGrant } from '../iam/resource-grants';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Only the provider and daemon are synthetic; authorization, runtime readiness,
// canonical root adoption, floor proof and held operation replay stay real.
const calls: Array<{ sessionId: string; path: string }> = [];
// replica-local: the loopback daemon accepts only this suite's seeded peers.
const peers = new Set<string>();
let running: Record<string, unknown> = {};
beforeAll(async () => {
  const manifest = await runtimeAssetsManifest();
  running = { cli_sha256: manifest.cli_sha256, managed_skills_hash: manifest.managed_skills_hash,
    agent_sha256: manifest.components.agent?.sha256 ?? null };
});
const daemon = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const url = new URL(request.url);
  const sessionId = url.pathname.split('/')[1] ?? '';
  const path = url.pathname.slice(sessionId.length + 1);
  if (!peers.has(sessionId)) return Response.json({ error: 'unscoped synthetic peer' }, { status: 403 });
  expect(request.method).toBe('GET');
  calls.push({ sessionId, path: `${path}${url.search}` });
  if (path === '/kortix/health') return Response.json({ daemon: 'ok', runtimeReady: true,
    capabilities: ['runtime.log.v1', 'config.release.v1'], harness: { id: 'pi', state: 'ok', session: { root_thread_id: `root-${sessionId}` } },
    runtime: { running, components: {}, agentSwapPending: false }, runtime_truth: { daemon_build: Number.MAX_SAFE_INTEGER } });
  if (path === '/kortix/runtime/pending') {
    expect(request.headers.get('authorization')).toBe(`Bearer local-${sessionId}`);
    expect(request.headers.get('x-kortix-user-context')).toBeString();
    return Response.json({ threads: [], questions: [], permissions: [] });
  }
  throw new Error(`Unexpected synthetic daemon request: ${path}`);
} });
const ingress = spyOn(PlatinumProvider.prototype, 'resolveIngress').mockImplementation(async (externalId, request) => {
  const sessionId = externalId.replace(/^local-/, '');
  if (!peers.has(sessionId)) throw new Error('Only the local synthetic peer is allowed');
  return { url: `http://127.0.0.1:${daemon.port}/${sessionId}`, headers: {}, effectivePort: request.port };
});
const status = spyOn(PlatinumProvider.prototype, 'getStatus').mockImplementation(async externalId => {
  const sessionId = externalId.replace(/^local-/, '');
  if (!peers.has(sessionId)) throw new Error('Only the local synthetic provider is allowed');
  calls.push({ sessionId, path: 'provider-status' });
  return 'running';
});
const create = spyOn(PlatinumProvider.prototype, 'create').mockImplementation(async () => { throw new Error('No computer may be created'); });
const start = spyOn(PlatinumProvider.prototype, 'start').mockImplementation(async () => { throw new Error('No computer may be started'); });
const stop = spyOn(PlatinumProvider.prototype, 'stop').mockImplementation(async () => { throw new Error('No computer may be stopped'); });
const exec = spyOn(PlatinumProvider.prototype, 'exec').mockImplementation(async () => { throw new Error('No external command may run'); });
const keyBefore = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-start-peer';
afterAll(() => { ingress.mockRestore(); status.mockRestore(); create.mockRestore(); start.mockRestore(); stop.mockRestore(); exec.mockRestore(); config.PLATINUM_API_KEY = keyBefore; daemon.stop(true); });

registerAuthorizationMatrix('sessions-start-ready', {
  'sessions.start': async cell => {
    const operation = 'sessions.start';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    const agent = cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent';
    let owner = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      owner = service.serviceAccountId;
    }
    if (!cell.sessionId) {
      await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId,
        createdBy: owner, agentName: agent, status: 'running', visibility: 'project', metadata: { synthetic: true } });
      await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: cell.accountId, projectId: cell.projectId,
        provider: 'platinum', status: 'active', externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` }, metadata: { synthetic: true } });
    } else {
      await db.update(projectSessions).set({ agentName: agent, metadata: { synthetic: true } }).where(eq(projectSessions.sessionId, sessionId));
      await db.update(sessionSandboxes).set({ externalId: `local-${sessionId}`, config: { serviceKey: `local-${sessionId}` }, metadata: { synthetic: true } }).where(eq(sessionSandboxes.sessionId, sessionId));
    }
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId, resourceType: 'agent',
      resourceId: agent, principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    peers.add(sessionId);
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    const before = await rows();
    const boxBefore = await boxes();
    const callCount = calls.length;
    const response = await cell.request(operation, { params: { sessionId } });
    let allowed = false;
    const expected = { stage: 'ready', agent_name: agent, retriable: false, runtime_session_id: `root-${sessionId}`,
      reason: 'healed', runtime_transport: 'rest', action: 'checked_provider', capabilities: ['runtime.log.v1', 'config.release.v1'] };
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(calls).toHaveLength(callCount);
      expect(await rows()).toEqual(before);
      expect(await boxes()).toEqual(boxBefore);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200, data: { stage: 'ready', runtime_session_id: `root-${sessionId}` } });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) {
        const output = await response.json();
        expect(output).toMatchObject(expected);
        expect(output.sandbox).toMatchObject({ sandbox_id: sessionId, external_id: `local-${sessionId}`, status: 'active' });
        expect(output.observation).toMatchObject({ provider: { known: true, status: 'running' }, runtime: { known: true, state: 'ready' } });
        expect(output.observed_at).toBeString();
      } else {
        const output = await response.json();
        expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      }
    }
    const observed = calls.slice(callCount);
    expect(observed.filter(call => call.path === 'provider-status')).toEqual(allowed ? [{ sessionId, path: 'provider-status' }] : []);
    expect(observed.filter(call => call.path === '/kortix/runtime/pending')).toEqual(allowed ? [{ sessionId, path: '/kortix/runtime/pending' }] : []);
    expect(observed.filter(call => call.path === '/kortix/health')).toHaveLength(allowed ? 4 : 0);
    expect(create).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    if (!allowed) {
      expect(await rows()).toEqual(before);
      expect(await boxes()).toEqual(boxBefore);
    } else {
      expect((await rows())[0]).toMatchObject({ status: 'running', createdBy: owner, runtimeSessionId: `root-${sessionId}`, metadata: { synthetic: true } });
      const [box] = await boxes();
      expect(box).toMatchObject({ status: 'active', externalId: `local-${sessionId}`, metadata: { synthetic: true,
        runtimeFloor: { current: { externalId: `local-${sessionId}` } } } });
      expect(box?.metadata?.runtimeProvenAt).toBeString();
    }
  },
});
