import { afterAll, expect } from 'bun:test';
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_URL = 'https://platinum.invalid';
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_KEY = 'synthetic-session-browser';
const { browserAccountRuns, projectSessions } = await import('@kortix/db');
const { eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { setPlatinumBrowsersFetchForTests } = await import('../connectors/kortix-agent/browser/platinum');
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only the provider transport is synthetic: no browser or sandbox is started,
// no CDP connection opens and every handler/credential/DB lookup remains real.
const providerCalls: Array<{ key: string; body: unknown }> = [];
setPlatinumBrowsersFetchForTests(async (input, init) => {
  const url = new URL(input);
  if (url.hostname !== 'platinum.invalid') throw new Error('Only the synthetic browser provider is allowed');
  const key = `${init?.method ?? 'GET'} ${url.pathname}`;
  const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  providerCalls.push({ key, body });
  if (key.endsWith('/captcha')) return Response.json({}, { status: 404 });
  if (/^DELETE \/v1\/browsers\/brw_local/.test(key)) return Response.json({ ok: true });
  if (/^GET \/v1\/browsers\/brw_local/.test(key)) return Response.json({ id: url.pathname.split('/')[3], status: 'running', headful: true, mode: 'auto', captcha: { solve: 'off' } });
  if (key.endsWith('/live-url')) return Response.json({ id: 'synthetic-link', url: 'https://browser.example.test/view', expires_at: '2026-12-31T00:00:00.000Z' });
  if (key.endsWith('/handoff/complete')) return Response.json({ ok: true });
  if (key.endsWith('/handoff')) return Response.json({ handoff: { id: 'synthetic-handoff' }, url: 'https://browser.example.test/control', expires_at: '2026-12-31T00:00:00.000Z' });
  throw new Error(`Unexpected synthetic provider call: ${key}`);
});
afterAll(() => setPlatinumBrowsersFetchForTests(null));

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const box = operation.startsWith('sessions.browser.box.');
  const close = operation === 'sessions.browser.box.close';
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
  const browserId = `brw_local${crypto.randomUUID().replaceAll('-', '')}`;
  const [run] = await db.insert(browserAccountRuns).values({ accountId: cell.accountId, projectId: cell.projectId, sessionId,
    userId: cell.userId, purpose: 'session', platinumBrowserId: browserId }).returning();
  if (!run) throw new Error('Missing local browser run');
  const rows = () => db.select().from(browserAccountRuns).where(eq(browserAccountRuns.runId, run.runId));
  const before = await rows();
  const calls = providerCalls.length;
  const response = await cell.request(operation, { ...(box ? {} : { params: { sessionId } }),
    ...(close ? { body: { run_id: run.runId } } : {}),
    ...(operation === 'sessions.browser.live_url.create' ? { body: { mode: 'view' } } : {}),
    ...(operation === 'sessions.browser.release' ? { body: { handoff_id: 'synthetic-handoff' } } : {}) });
  const workspaceDenied = cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix');
  const allowed = box ? cell.sessionCaller && cell.role !== 'none' : cell.caller === 'person' && cell.role !== 'none';
  expect(response.status).toBe(allowed ? 200 : 403);
  const output = await response.json();
  if (!allowed) {
    if (!box && cell.sessionCaller) expect(output).toMatchObject({ code: 'session_browser_people_only', operation });
    else if (!box && cell.caller === 'service-account') expect(output).toEqual({ error: 'Only a person watches or takes over a session’s browser.', code: 'session_browser_people_only' });
    else if (workspaceDenied) expect(output).toEqual({ code: 'workspace_access_denied', error: 'You do not have access to this workspace' });
    else if (box && !cell.sessionCaller) expect(output).toEqual({ error: 'Only an agent session launches its browser. People watch it in the session’s Agent browser panel.', code: 'session_browser_session_only' });
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    expect(providerCalls).toHaveLength(calls);
  } else if (close) {
    expect(output).toEqual({ closed: true });
    expect((await rows())[0]).toMatchObject({ runId: run.runId, closedAt: expect.any(Date), closeReason: 'closed' });
    expect(providerCalls.slice(calls)).toContainEqual({ key: `DELETE /v1/browsers/${browserId}`, body: null });
    const replay = await cell.request(operation, { body: { run_id: run.runId } });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ closed: false });
  } else if (operation === 'sessions.browser.live_url.create') {
    expect(output).toEqual({ url: 'https://browser.example.test/view', expires_at: '2026-12-31T00:00:00.000Z' });
    expect(providerCalls.slice(calls)).toEqual([{ key: `POST /v1/browsers/${browserId}/live-url`, body: { mode: 'view', ttl_seconds: 900 } }]);
  } else if (operation === 'sessions.browser.release') {
    expect(output).toEqual({ released: true });
    expect(providerCalls.slice(calls)).toEqual([{ key: `POST /v1/browsers/${browserId}/handoff/complete`, body: { result: 'done', handoff_id: 'synthetic-handoff' } }]);
  } else if (operation === 'sessions.browser.takeover') {
    expect(output).toEqual({ live_url: 'https://browser.example.test/control', expires_at: '2026-12-31T00:00:00.000Z', handoff_id: 'synthetic-handoff' });
    expect(providerCalls.slice(calls)).toContainEqual({ key: `POST /v1/browsers/${browserId}/handoff`, body: {
      instructions: 'A person has control. The agent waits until they release it.', timeout_seconds: 1800, block: 'input' } });
  } else {
    expect(output).toMatchObject({ enabled: true, browser: { kind: 'session', state: 'running', account: null, headful: true,
      proxy: 'auto', takeover: null, starting: null, request: null, captcha: { mode: 'off', solved: 0, last: null }, activity: null } });
  }
  if (!close || !allowed) expect(await rows()).toEqual(before);
  await db.delete(browserAccountRuns).where(eq(browserAccountRuns.runId, run.runId));
}

registerAuthorizationMatrix('sessions-browser-controls', {
  'sessions.browser.box.get': cell => contract(cell, 'sessions.browser.box.get'),
  'sessions.browser.box.close': cell => contract(cell, 'sessions.browser.box.close'),
  'sessions.browser.get': cell => contract(cell, 'sessions.browser.get'),
  'sessions.browser.live_url.create': cell => contract(cell, 'sessions.browser.live_url.create'),
  'sessions.browser.release': cell => contract(cell, 'sessions.browser.release'),
  'sessions.browser.takeover': cell => contract(cell, 'sessions.browser.takeover'),
}, { metadata: { experimental: { platinum_browser: true } } });
