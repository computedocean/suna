import { expect, mock } from 'bun:test';
import { projectSessionPublicShares, projectSessions, serviceAccounts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { createPublicShare } from '../shared/session-public-shares';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Public-link metadata stays in the local DB; no share URL is opened and no
// held-call resume is delivered to a cloud runtime.
// eslint-disable-next-line kortix-api/projects-surface -- Disable only external runtime delivery.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function target(cell: AuthorizationMatrixCell) {
  if (cell.sessionId) return cell.sessionId;
  const sessionId = crypto.randomUUID();
  const owner = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : cell.userId;
  if (!owner) throw new Error('Missing local share owner');
  await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: owner, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  return sessionId;
}
const rows = (sessionId: string) => db.select().from(projectSessionPublicShares)
  .where(eq(projectSessionPublicShares.sessionId, sessionId)).orderBy(projectSessionPublicShares.shareId);

async function seedShare(cell: AuthorizationMatrixCell, sessionId: string) {
  const share = await createPublicShare({ preview_id: 'web', label: 'Synthetic preview' }, {
    sessionId, projectId: cell.projectId, accountId: cell.accountId, userId: cell.userId,
  });
  if (!share.ok) throw new Error('Valid synthetic share was refused');
  return share.share;
}

async function execute(cell: AuthorizationMatrixCell, operation: string, sessionId: string,
  input: { params?: Record<string, string>; body?: object }, expected: object, status = 200) {
  const before = await rows(sessionId);
  const response = await cell.request(operation, { ...input, params: { sessionId, ...input.params } });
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
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status });
        const read = await cell.request('sessions.public_shares.list', { params: { sessionId }, credential: cell.person });
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject(operation === 'sessions.public_shares.list' ? expected : { shares: expect.any(Array) });
        return true;
      }
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status, operation).toBe(allowed ? status : 403);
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

registerAuthorizationMatrix('sessions-shares', {
  'sessions.public_shares.list': async cell => {
    const sessionId = await target(cell);
    const share = await seedShare(cell, sessionId);
    const before = await rows(sessionId);
    await execute(cell, 'sessions.public_shares.list', sessionId, {}, { shares: [expect.objectContaining({
      share_id: share.share_id, session_id: sessionId, resource_type: 'preview', label: 'Synthetic preview', port: 3000, mode: 'view', revoked_at: null,
    })] });
    expect(await rows(sessionId)).toEqual(before);
  },
  'sessions.public_shares.create': async cell => {
    const sessionId = await target(cell);
    const before = await rows(sessionId);
    const allowed = await execute(cell, 'sessions.public_shares.create', sessionId, { body: { preview_id: 'web', label: 'Created over HTTP' } }, {
      share: { session_id: sessionId, resource_type: 'preview', label: 'Created over HTTP', port: 3000, mode: 'view', revoked_at: null },
    }, 201);
    const after = await rows(sessionId);
    expect(after).toHaveLength(before.length + (allowed ? 1 : 0));
    if (allowed) expect(after.find(row => row.label === 'Created over HTTP')).toMatchObject({ port: 3000, resourceType: 'preview', mode: 'view', revokedAt: null });
  },
  'sessions.public_shares.delete': async cell => {
    const sessionId = await target(cell);
    const share = await seedShare(cell, sessionId);
    const allowed = await execute(cell, 'sessions.public_shares.delete', sessionId, { params: { shareId: share.share_id } }, {
      share: { share_id: share.share_id, session_id: sessionId, revoked_at: expect.any(String) },
    });
    const stored = (await rows(sessionId)).find(row => row.shareId === share.share_id);
    if (allowed) expect(stored?.revokedAt).toBeInstanceOf(Date);
    else expect(stored?.revokedAt).toBeNull();
  },
});
