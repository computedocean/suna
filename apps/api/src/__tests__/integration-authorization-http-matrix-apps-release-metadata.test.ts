import { expect, mock } from 'bun:test';
import { appDeploymentEvents, appDeployments, appDomains, appRuntimes, apps, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Persist the real approval result and resume row, but never deliver it to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const operations = ['apps.deployments.get', 'apps.deployments.logs.list', 'apps.domains.get'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const appId = crypto.randomUUID();
  const deploymentId = crypto.randomUUID();
  const domainId = crypto.randomUUID();
  const time = new Date('2026-01-01T00:00:00Z');
  const hostname = `fixture-${appId}.example.test`;
  await db.insert(apps).values({ appId, accountId: cell.accountId, projectId: cell.projectId, slug: `matrix-${appId}`, name: 'Local release', routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode: 'project', externalUrl: 'https://fixture.example.test', createdBy: cell.userId });
  // Terminal status and no runtime: the route reads stored events, never provider logs.
  await db.insert(appDeployments).values({ deploymentId, appId, version: 1, status: 'failed', sourceKind: 'static', hostingType: 'static', runtimeVersion: 'fixture', createdBy: cell.userId, error: 'Synthetic build fixture' });
  await db.insert(appDeploymentEvents).values({ deploymentId, type: 'build_log', message: 'Synthetic build fixture', createdAt: time });
  await db.insert(appDomains).values({ domainId, appId, projectId: cell.projectId, accountId: cell.accountId, hostname, status: 'pending', verificationToken: 'fixture' });
  const params: Record<string, string> = operation === 'apps.domains.get' ? { appId, domainId } : { appId, deploymentId };
  const response = await cell.request(operation, { params });
  const governed = cell.sessionCaller && cell.caller !== 'my-kortix';
  const member = cell.role !== 'none' || cell.caller === 'service-account';
  const manager = cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager');
  const allowed = member && (operation === 'apps.domains.get' || governed || manager);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      expect(await db.select({ status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    const body = await response.json();
    if (allowed) {
      if (operation === 'apps.deployments.get') expect(body).toMatchObject({ deployment: { deployment_id: deploymentId, app_id: appId, version: 1, status: 'failed', source_kind: 'static', hosting_type: 'static', attempt_count: 0 }, events: [{ type: 'build_log', message: 'Synthetic build fixture', created_at: time.toISOString() }] });
      if (operation === 'apps.deployments.logs.list') {
        expect(body).toEqual({ entries: [{ cursor: 1, time: time.toISOString(), source: 'build', line: 'Synthetic build fixture' }], next_cursor: 1 });
        const after = await cell.request(operation, { params, query: { after: '1', limit: '1' } });
        expect(after.status).toBe(200);
        expect(await after.json()).toEqual({ entries: [], next_cursor: 1 });
      }
      if (operation === 'apps.domains.get') expect(body).toMatchObject({ domain_id: domainId, hostname, status: 'pending', url: `https://${hostname}`, verified_at: null, last_checked_at: null, dns_records: [expect.objectContaining({ type: 'TXT', purpose: 'ownership', done: false }), expect.objectContaining({ type: 'CNAME', name: hostname, purpose: 'routing', done: false })] });
      const absent = await cell.request(operation, { params: operation === 'apps.domains.get' ? { appId, domainId: crypto.randomUUID() } : { appId, deploymentId: crypto.randomUUID() } });
      expect(absent.status).toBe(404);
      expect(await absent.json()).toEqual({ error: 'Not found' });
    } else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  expect(await db.select({ status: appDeployments.status, attempts: appDeployments.attemptCount }).from(appDeployments).where(eq(appDeployments.deploymentId, deploymentId))).toEqual([{ status: 'failed', attempts: 0 }]);
  expect(await db.select({ id: appRuntimes.runtimeId }).from(appRuntimes).where(eq(appRuntimes.deploymentId, deploymentId))).toEqual([]);
  expect(await db.select({ checked: appDomains.lastCheckedAt, charges: appDomains.chargedPeriods }).from(appDomains).where(eq(appDomains.domainId, domainId))).toEqual([{ checked: null, charges: 0 }]);
}]));
registerAuthorizationMatrix('apps-release-metadata', contracts);
