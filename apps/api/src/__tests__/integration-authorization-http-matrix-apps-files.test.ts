import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { db } from '../shared/db';
import { configVolumes, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { fakePlatinum } from './helpers/fake-config-volume';
// eslint-disable-next-line kortix-api/projects-surface -- Fixture-only insertion of the isolated config-volume row, not a production dependency.
import { insertConfigVolumeRow } from '../projects/config-volume/rows';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real approval settlement persists its resume command. Only delivery is
// inert: this test must never wake a provider or run a session worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const fake = fakePlatinum();
beforeAll(() => fake.install());
afterAll(() => fake.uninstall());
const VERSION = `vc_${'1'.padStart(26, '0')}`;
const CONTENT = '# Local fixture\n';
const operations = ['files.list', 'files.content.get', 'files.raw.get', 'files.search', 'files.history.list'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const volumeId = `vol_${cell.projectId}`;
  fake.volumes.set(volumeId, new Map([[VERSION, new Map([['kortix.yaml', 'agents: {}\n'], ['notes.md', CONTENT]])]]));
  await insertConfigVolumeRow({ projectId: cell.projectId, volumeId, headVersionId: VERSION, region: null });
  const query = operation === 'files.list' ? { depth: '1' } : operation === 'files.search' ? { q: 'notes' } : { path: 'notes.md' };
  const response = await cell.request(operation, { query });
  const governed = cell.sessionCaller && cell.caller !== 'my-kortix';
  const member = cell.role !== 'none' || cell.caller === 'service-account';
  const allowed = member && (governed || (cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager')));
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, source: sessionLifecycleCommands.source, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, source: 'system:approval-resume', status: 'queued', attempts: 0 }] : []);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    if (allowed) {
      if (operation === 'files.raw.get') expect(await response.text()).toBe(CONTENT);
      else {
        const body = await response.json();
        if (operation === 'files.list') expect(body.entries.map((entry: { path: string }) => entry.path)).toEqual(['kortix.yaml', 'notes.md']);
        if (operation === 'files.content.get') expect(body).toMatchObject({ path: 'notes.md', content: CONTENT, revision: createHash('sha1').update(`blob ${Buffer.byteLength(CONTENT)}\0`).update(CONTENT).digest('hex') });
        if (operation === 'files.search') expect(body).toMatchObject({ query: 'notes', content_search: false, results: [{ path: 'notes.md' }] });
        if (operation === 'files.history.list') expect(body).toMatchObject({ path: 'notes.md', source: 'config_volume', commits: expect.any(Array) });
      }
    } else {
      const body = await response.json();
      expect(body.message ?? body.error).toEqual(expect.any(String));
    }
  }
  expect((await db.select({ head: configVolumes.headVersionId }).from(configVolumes).where(eq(configVolumes.projectId, cell.projectId)))[0]).toEqual({ head: VERSION });
  expect(fake.volumes.get(volumeId)?.get(VERSION)?.get('notes.md')).toBe(CONTENT);
}]));
registerAuthorizationMatrix('apps-files', contracts, { metadata: { experimental: { config_volume: true } } });
