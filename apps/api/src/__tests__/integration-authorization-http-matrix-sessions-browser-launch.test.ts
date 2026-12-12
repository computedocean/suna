import { afterAll, expect } from 'bun:test';
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_URL = 'https://platinum.invalid';
// eslint-disable-next-line no-restricted-properties -- Synthetic provider config before application import.
process.env.PLATINUM_API_KEY = 'synthetic-browser-launch';
const { browserAccountRuns } = await import('@kortix/db');
const { and, eq } = await import('drizzle-orm');
const { db } = await import('../shared/db');
const { setPlatinumBrowsersFetchForTests } = await import('../connectors/kortix-agent/browser/platinum');
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

// Only the provider transport is synthetic. No browser/CDP or sandbox starts.
const providerCalls: Array<{ key: string; body: Record<string, unknown> | null; idempotency: string | null }> = [];
setPlatinumBrowsersFetchForTests(async (input, init) => {
  const url = new URL(input);
  if (url.hostname !== 'platinum.invalid') throw new Error('Only the synthetic browser provider is allowed');
  const key = `${init?.method ?? 'GET'} ${url.pathname}`;
  const body: Record<string, unknown> | null = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  providerCalls.push({ key, body, idempotency: new Headers(init?.headers).get('idempotency-key') });
  if (key === 'POST /v1/browsers') return Response.json({ id: `brw_local${crypto.randomUUID().replaceAll('-', '')}`,
    status: 'running', headful: body?.headful, cdp_url: 'wss://browser.example.test/synthetic-cdp' });
  if (key.startsWith('GET /v1/browsers/brw_local')) return Response.json({ id: url.pathname.split('/')[3], status: 'running', headful: true });
  if (key.endsWith('/cdp-url')) return Response.json({ cdp_url: 'wss://browser.example.test/synthetic-cdp', expires_at: '2026-12-31T00:00:00.000Z' });
  throw new Error(`Unexpected synthetic provider call: ${key}`);
});
afterAll(() => setPlatinumBrowsersFetchForTests(null));

registerAuthorizationMatrix('sessions-browser-launch', {
  'sessions.browser.box.launch': async cell => {
    const operation = 'sessions.browser.box.launch';
    const rows = () => db.select().from(browserAccountRuns).where(and(eq(browserAccountRuns.projectId, cell.projectId), eq(browserAccountRuns.purpose, 'session')));
    expect(await rows()).toEqual([]);
    const start = providerCalls.length;
    const response = await cell.request(operation, { body: { agent_browser_session: 'synthetic-launch' } });
    const allowed = cell.sessionCaller && cell.role !== 'none';
    expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (!allowed) {
      if (cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix')) {
        expect(output).toEqual({ code: 'workspace_access_denied', error: 'You do not have access to this workspace' });
      } else if (!cell.sessionCaller) {
        expect(output).toEqual({ code: 'session_browser_session_only', error: 'Only an agent session launches its browser. People watch it in the session’s Agent browser panel.' });
      } else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      expect(await rows()).toEqual([]);
      expect(providerCalls).toHaveLength(start);
      return;
    }
    const saved = await rows();
    expect(saved).toHaveLength(1);
    const run = saved[0];
    if (!run) throw new Error('Missing local browser run');
    expect(output).toEqual({ kind: 'cloud', cdp_url: 'wss://browser.example.test/synthetic-cdp', run_id: run.runId,
      browser: 'session', account: null, headful: cell.caller !== 'cron' });
    expect(run).toMatchObject({ accountId: cell.accountId, projectId: cell.projectId, sessionId: cell.sessionId,
      purpose: 'session', browserAccountId: null, closedAt: null, platinumBrowserId: expect.stringMatching(/^brw_local/) });
    expect(providerCalls.slice(start)).toEqual([{ key: 'POST /v1/browsers', idempotency: `kortix-session-browser-${run.runId}`,
      body: expect.objectContaining({ cdp_access: 'restricted', on_expire: 'delete', headful: cell.caller !== 'cron',
        max_duration_minutes: 240, metadata: expect.objectContaining({ kortix_session: cell.sessionId }) }) }]);
    const replay = await cell.request(operation, { body: { agent_browser_session: 'synthetic-reconnect' } });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ kind: 'cloud', run_id: run.runId, cdp_url: 'wss://browser.example.test/synthetic-cdp' });
    expect(await rows()).toEqual(saved);
    expect(providerCalls.slice(start).filter(call => call.key === 'POST /v1/browsers')).toHaveLength(1);
    await db.delete(browserAccountRuns).where(eq(browserAccountRuns.runId, run.runId));
  },
}, { metadata: { experimental: { platinum_browser: true }, browser_defaults: { country: 'DE', settings: { region: 'eu-central-1', display: 'headful' } } } });
