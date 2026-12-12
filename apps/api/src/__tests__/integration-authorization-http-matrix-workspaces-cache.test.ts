import { afterAll, beforeAll, expect } from 'bun:test';
import { projectSessions } from '@kortix/db';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
const calls: Array<{ method: string; path: string; namespace: string | null }> = [];
const entry = { id: 'local-cache-entry', key: 'ws-matrix', size_bytes: 64, file_count: 2, hits: 3, created_at: null, last_hit_at: null, expires_at: null };
const provider = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const body = request.method === 'POST' ? await request.json() : null;
    // A provider reachability probe does not read or write a cache.
    if (request.method === 'HEAD' && url.pathname === '/') return new Response(null, { status: 200 });
    calls.push({ method: request.method, path: url.pathname, namespace: url.searchParams.get('namespace') ?? body?.namespace ?? null });
    if (request.method === 'GET' && url.pathname === '/v1/caches') return Response.json({ entries: [entry], used_bytes: 64, max_bytes: 1024 });
    if (request.method === 'POST' && /^\/v1\/volumes\/kws-[a-f0-9-]+\/commit$/.test(url.pathname)) return Response.json({ commit_id: 'local-commit' });
    if (request.method === 'POST' && url.pathname === '/v1/caches') return Response.json({ ...entry, evicted: [] });
    return Response.json({ code: 'fake_route_missing' }, { status: 501 });
  },
});
beforeAll(() => {
  config.PLATINUM_API_URL = `http://127.0.0.1:${provider.port}`;
  config.PLATINUM_API_KEY = 'pt_synthetic_cache_matrix';
});
afterAll(() => { Object.assign(config, original); provider.stop(true); });

async function list(cell: AuthorizationMatrixCell) {
  const { caller, role, policy, sessionCaller, request, approvalId, resolve, decision, held, runHeldCall } = cell;
  const start = calls.length;
  const response = await request('workspace_cache.list');
  const expected = { namespace: `proj:${cell.projectId}:ws`, entries: [entry], used_bytes: 64, max_bytes: 1024 };
  let runs = false;
  if (sessionCaller && policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'workspace_cache.list' });
  } else if (sessionCaller && policy.startsWith('ask')) {
    const id = await approvalId(response, 'workspace_cache.list');
    expect(calls).toHaveLength(start);
    expect((await resolve(id, decision)).status).toBe(role === 'none' ? 403 : 200);
    if (role !== 'none') {
      await runHeldCall(id);
      expect(await held(id)).toMatchObject(decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
      runs = decision === 'approve';
    }
  } else {
    runs = caller === 'service-account' || role !== 'none';
    expect(response.status).toBe(runs ? 200 : 403);
    if (runs) expect(await response.json()).toEqual(expected);
  }
  expect(calls.slice(start)).toEqual(runs ? [{ method: 'GET', path: '/v1/caches', namespace: expected.namespace }] : []);
}

registerAuthorizationMatrix('workspaces-cache', {
  'workspace_cache.list': list,
  'workspace_cache.save': async cell => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: cell.userId,
      metadata: { workspace_volume: { name: `kws-${sessionId}`, location: null } },
    });
    const start = calls.length;
    const response = await cell.request('workspace_cache.save', { body: { session_id: sessionId, key: 'ws-matrix' } });
    const allowed = cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager');
    expect(response.status).toBe(allowed ? 201 : 403);
    if (allowed) {
      expect(await response.json()).toEqual({ entry, evicted: [], commit_id: 'local-commit' });
      expect(calls.slice(start)).toEqual([
        { method: 'POST', path: `/v1/volumes/kws-${sessionId}/commit`, namespace: null },
        { method: 'POST', path: '/v1/caches', namespace: `proj:${cell.projectId}:ws` },
      ]);
    } else expect(calls).toHaveLength(start);
  },
}, { metadata: { region: 'eu', experimental: { platinum_cache: true } } });
