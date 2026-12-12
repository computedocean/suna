import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { apps, configVolumes, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { fakePlatinum } from './helpers/fake-config-volume';
// eslint-disable-next-line kortix-api/projects-surface -- Seed the isolated config-volume pointer for the local fixture.
import { insertConfigVolumeRow } from '../projects/config-volume/rows';

// Keep the real approval and durable resume write, without delivering to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const fake = fakePlatinum();
beforeAll(() => fake.install());
afterAll(() => fake.uninstall());

const operation = 'apps.agents.list';
const version = `vc_${'1'.padStart(26, '0')}`;
const manifest = `default_agent: reporter
agents:
  reporter:
    apps: [dashboards]
  all-reader:
    apps: all
  unrelated:
    apps: [other-app]
`;
const output = { agents: [
  { agent_name: 'all-reader', grant: 'all', path: 'kortix.yaml#agents.all-reader' },
  { agent_name: 'reporter', grant: 'listed', path: 'kortix.yaml#agents.reporter' },
] };
registerAuthorizationMatrix('apps-agent-manifest', {
  [operation]: async cell => {
    const volumeId = `vol_${cell.projectId}`;
    const files = new Map([['kortix.yaml', manifest]]);
    fake.volumes.set(volumeId, new Map([[version, files]]));
    await insertConfigVolumeRow({ projectId: cell.projectId, volumeId, headVersionId: version, region: null });
    const appId = crypto.randomUUID();
    await db.insert(apps).values({ appId, accountId: cell.accountId, projectId: cell.projectId, slug: 'dashboards', name: 'Local dashboards', routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode: 'project', externalUrl: 'https://fixture.example.test', createdBy: cell.userId });
    const reads = fake.reads.length;
    const writes = fake.writes.length;
    const response = await cell.request(operation, { params: { appId } });
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(fake.reads).toHaveLength(reads);
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(fake.reads).toHaveLength(reads);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'approve' ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
        if (cell.decision === 'approve') {
          expect(fake.reads.slice(reads)).toContainEqual({ route: 'content', path: '/kortix.yaml', at: version });
        }
        expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
          .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
        if (cell.decision === 'deny') expect(fake.reads).toHaveLength(reads);
      }
    } else {
      expect(response.status, `${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
      const body = await response.json();
      if (allowed) {
        expect(body).toEqual(output);
        const absent = await cell.request(operation, { params: { appId: crypto.randomUUID() } });
        expect(absent.status).toBe(404);
        expect(await absent.json()).toEqual({ error: 'Not found' });
      } else {
        expect(body.message ?? body.error).toEqual(expect.any(String));
        expect(fake.reads).toHaveLength(reads);
      }
    }
    expect(await db.select({ head: configVolumes.headVersionId }).from(configVolumes).where(eq(configVolumes.projectId, cell.projectId))).toEqual([{ head: version }]);
    expect(fake.volumes.get(volumeId)?.get(version)?.get('kortix.yaml')).toBe(manifest);
    expect(fake.writes).toHaveLength(writes);
  },
}, { metadata: { experimental: { config_volume: true } } });
