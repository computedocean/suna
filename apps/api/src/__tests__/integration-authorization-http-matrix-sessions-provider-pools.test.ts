import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionProviderSecretPools } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only synthetic secret identifiers are stored. No credential is read or used.
// eslint-disable-next-line kortix-api/projects-surface -- Disable external approval wake-up delivery only.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function target(cell: AuthorizationMatrixCell) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) {
    const owner = cell.caller === 'service-account'
      ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
      : cell.userId;
    if (!owner) throw new Error('Missing local pool owner');
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: owner, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  } else await db.update(projectSessions).set({ visibility: 'project' }).where(eq(projectSessions.sessionId, sessionId));
  return sessionId;
}
const rows = (sessionId: string) => db.select().from(sessionProviderSecretPools).where(eq(sessionProviderSecretPools.sessionId, sessionId));

async function execute(cell: AuthorizationMatrixCell, operation: string, sessionId: string, expected: object) {
  const before = await rows(sessionId);
  const response = await cell.request(operation, { params: { sessionId, ...(operation.endsWith('.list') ? {} : { providerId: 'openai' }) },
    ...(operation.endsWith('.set') ? { body: { secret_ids: null } } : {}) });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await rows(sessionId)).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'approve') {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(id);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
        if (!operation.endsWith('.set')) {
          const verified = await cell.request(operation, { params: { sessionId, ...(operation.endsWith('.list') ? {} : { providerId: 'openai' }) }, credential: cell.person });
          expect(verified.status).toBe(200);
          expect(await verified.json()).toMatchObject(operation.endsWith('.list')
            ? { ...expected, can_edit: true }
            : expected);
        }
        return true;
      }
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toMatchObject(expected);
      return true;
    }
    expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  expect(await rows(sessionId)).toEqual(before);
  return false;
}

async function pool(cell: AuthorizationMatrixCell) {
  const sessionId = await target(cell);
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  await db.insert(sessionProviderSecretPools).values({ sessionId, providerId: 'openai', secretIds: ids })
    .onConflictDoUpdate({ target: [sessionProviderSecretPools.sessionId, sessionProviderSecretPools.providerId], set: { secretIds: ids } });
  return { sessionId, ids };
}

registerAuthorizationMatrix('sessions-provider-pools', {
  'sessions.provider_secret_pools.get': async cell => {
    const { sessionId, ids } = await pool(cell);
    const before = await rows(sessionId);
    await execute(cell, 'sessions.provider_secret_pools.get', sessionId, { provider_id: 'openai', configured: true, secret_ids: ids });
    expect(await rows(sessionId)).toEqual(before);
  },
  'sessions.provider_secret_pools.list': async cell => {
    const { sessionId, ids } = await pool(cell);
    const before = await rows(sessionId);
    await execute(cell, 'sessions.provider_secret_pools.list', sessionId, { pools: [{ provider_id: 'openai', configured: true, secret_ids: ids }],
      can_edit: true, personal_user_id: null, personal_keys_reason: 'shared' });
    expect(await rows(sessionId)).toEqual(before);
  },
  'sessions.provider_secret_pools.set': async cell => {
    const { sessionId } = await pool(cell);
    const allowed = await execute(cell, 'sessions.provider_secret_pools.set', sessionId, { provider_id: 'openai', configured: false, secret_ids: [] });
    expect(await db.select().from(sessionProviderSecretPools).where(and(eq(sessionProviderSecretPools.sessionId, sessionId), eq(sessionProviderSecretPools.providerId, 'openai')))).toHaveLength(allowed ? 0 : 1);
  },
});
