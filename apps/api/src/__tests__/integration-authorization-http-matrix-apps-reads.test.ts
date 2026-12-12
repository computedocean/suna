import { expect, mock } from 'bun:test';
import { apps, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real approval settlement persists its resume command. Only delivery is
// inert: this test must never wake a provider or run a session worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

// External Apps have no provider runtime. These reads exercise real IAM, App
// visibility and SQL without starting machines, publishing or reading Git.
const reads: Record<string, (appId: string) => object> = {
  'apps.list': appId => ({ apps: [expect.objectContaining({ app_id: appId, access_mode: 'project' })] }),
  'apps.get': appId => ({ app_id: appId, access_mode: 'project', external_url: 'https://fixture.example.test' }),
  'apps.access.get': () => ({ mode: 'project', revision: 1, member_ids: [], group_ids: [], password_configured: false }),
  'apps.domains.list': () => ({ domains: [] }),
  'apps.deployments.list': () => ({ deployments: [] }),
  'apps.events.list': () => ({ events: [], next_cursor: null }),
  'apps.machines.list': () => ({ machines: [] }),
  'apps.volumes.list': () => ({ volumes: [] }),
  'apps.access_sessions.create': () => ({ url: 'https://fixture.example.test', expires_at: expect.any(String) }),
};

const contracts = Object.fromEntries(Object.entries(reads).map(([operation, output]) => [operation,
  async (cell: AuthorizationMatrixCell) => {
    const appId = crypto.randomUUID();
    const privateId = crypto.randomUUID();
    const owner = crypto.randomUUID();
    await db.insert(apps).values([
      { appId, accountId: cell.accountId, projectId: cell.projectId, slug: `matrix-${appId}`, name: 'Shared fixture', routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode: 'project', externalUrl: 'https://fixture.example.test', createdBy: owner },
      { appId: privateId, accountId: cell.accountId, projectId: cell.projectId, slug: `matrix-${privateId}`, name: 'Private fixture', routeKey: privateId.replaceAll('-', '').slice(0, 16), accessMode: 'private', externalUrl: 'https://private.example.test', createdBy: owner },
    ]);
    // Managers may manage private Apps; ordinary members cannot discover them.
    const manager = cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager');
    const member = cell.caller === 'service-account' || cell.role !== 'none';
    const deployRead = ['apps.deployments.list', 'apps.events.list', 'apps.machines.list', 'apps.volumes.list'].includes(operation);
    const elevated = deployRead || operation === 'apps.access.get';
    const governed = cell.sessionCaller && cell.caller !== 'my-kortix';
    const allowed = member && (!elevated || governed || (cell.caller !== 'service-account' && manager));
    const response = await cell.request(operation, operation === 'apps.list' ? {} : { params: { appId } });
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
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
          ? { state: 'cancelled' }
          : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
            : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    } else {
      expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
      if (allowed) {
        const body = await response.json();
        if (operation === 'apps.list') {
          expect(body.apps.map((app: { app_id: string }) => app.app_id).sort()).toEqual((manager ? [appId, privateId] : [appId]).sort());
        } else expect(body).toMatchObject(output(appId));
        if (!manager && operation !== 'apps.list') {
          const hidden = await cell.request(operation, { params: { appId: privateId } });
          expect(hidden.status).toBe(404);
          expect(await hidden.json()).toMatchObject({ error: 'Not found' });
        }
      } else {
        const body = await response.json();
        expect(body.message ?? body.error).toEqual(expect.any(String));
      }
    }
    // Reads and external access sessions never change access or provision a runtime.
    expect((await db.select({ mode: apps.accessMode }).from(apps).where(eq(apps.appId, appId)))[0]).toEqual({ mode: 'project' });
  },
]));

registerAuthorizationMatrix('apps-reads', contracts);
