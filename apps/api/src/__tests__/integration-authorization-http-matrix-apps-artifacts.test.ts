import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { artifacts, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensureProjectDrive } from '../drives/service';
import { installFakePlatinum, removeFakePlatinum } from './helpers/config-import';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real approval settlement persists its resume command. Only delivery is
// inert: this test must never wake a provider or run a session worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

const operations = ['artifacts.list', 'artifacts.update', 'artifacts.delete', 'artifacts.pin', 'artifacts.unpin'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  const artifactId = crypto.randomUUID();
  const hiddenId = crypto.randomUUID();
  const pinUserId = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : cell.userId;
  if (!pinUserId) throw new Error('Missing fixture pin principal');
  // Project sharing is explicit; a private sibling belongs to another person.
  await db.insert(artifacts).values([
    { artifactId, projectId: cell.projectId, accountId: cell.accountId, driveId: drive.driveId, root: `/Shared/${artifactId}`, entry: 'index.md', folder: true, title: 'Before', type: 'doc', visibility: 'project', createdByUserId: cell.userId, pinnedByUserIds: operation === 'artifacts.unpin' ? [pinUserId] : [] },
    { artifactId: hiddenId, projectId: cell.projectId, accountId: cell.accountId, driveId: drive.driveId, root: `/Shared/${hiddenId}`, entry: 'index.md', folder: true, title: 'Private sibling', type: 'doc', visibility: 'private', createdByUserId: crypto.randomUUID() },
  ]);
  const stored = () => db.select({ title: artifacts.title, pinned: artifacts.pinnedByUserIds }).from(artifacts).where(eq(artifacts.artifactId, artifactId));
  const before = await stored();
  const response = await cell.request(operation, { ...(operation === 'artifacts.list' ? {} : { params: { artifactId } }), ...(operation === 'artifacts.update' ? { body: { title: 'After' } } : {}) });
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await stored()).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, source: sessionLifecycleCommands.source, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, source: 'system:approval-resume', status: 'queued', attempts: 0 }] : []);
      executed = cell.decision === 'approve';
      expect(await cell.held(id)).toMatchObject(executed ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
    }
  } else {
    // Standalone service accounts have their own member role but are not the creator.
    const member = cell.role !== 'none' || cell.caller === 'service-account';
    const management = operation === 'artifacts.update' || operation === 'artifacts.delete';
    executed = member && !(cell.caller === 'service-account' && management);
    expect(response.status).toBe(executed ? 200 : 403);
    const body = await response.json();
    if (executed) {
      if (operation === 'artifacts.list') expect(body.artifacts.map((row: { artifact_id: string }) => row.artifact_id)).toEqual([artifactId]);
      else if (operation === 'artifacts.delete') expect(body).toEqual({ deleted: true });
      else expect(body).toMatchObject({ artifact_id: artifactId, title: operation === 'artifacts.update' ? 'After' : 'Before', pinned: operation === 'artifacts.pin' });
      if (operation !== 'artifacts.list') {
        const hidden = await cell.request(operation, { params: { artifactId: hiddenId }, ...(operation === 'artifacts.update' ? { body: { title: 'Not changed' } } : {}) });
        expect(hidden.status).toBe(404);
        expect(await hidden.json()).toMatchObject({ error: 'Artifact not found' });
      }
    } else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  const after = await stored();
  if (executed && operation === 'artifacts.delete') expect(after).toEqual([]);
  else {
    expect(after[0]?.title).toBe(executed && operation === 'artifacts.update' ? 'After' : 'Before');
    expect(after[0]?.pinned).toEqual(operation === 'artifacts.unpin' ? executed ? [] : [pinUserId] : executed && operation === 'artifacts.pin' ? [pinUserId] : []);
  }
  expect((await db.select({ title: artifacts.title }).from(artifacts).where(eq(artifacts.artifactId, hiddenId)))[0]).toEqual({ title: 'Private sibling' });
}]));

registerAuthorizationMatrix('apps-artifacts', contracts);
