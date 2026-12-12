import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { artifactFolders, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { installFakePlatinum, removeFakePlatinum } from './helpers/config-import';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The real approval settlement persists its resume command. Only delivery is
// inert: this test must never wake a provider or run a session worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

// Artifact authorization requires Drive storage to be configured even for metadata.
// This fixture configures an inert local provider; no remote request is needed.
beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

const operations = ['artifacts.types.list', 'artifacts.folders.list', 'artifacts.folders.create', 'artifacts.folders.update', 'artifacts.folders.delete'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const folderId = crypto.randomUUID();
  // Ownership is explicit. No fake object store is touched by gallery metadata.
  await db.insert(artifactFolders).values({ folderId, projectId: cell.projectId, name: 'Before', createdByUserId: cell.userId });
  const read = () => db.select({ name: artifactFolders.name }).from(artifactFolders).where(eq(artifactFolders.folderId, folderId));
  const before = await read();
  const response = await cell.request(operation, {
    ...(operation === 'artifacts.folders.update' || operation === 'artifacts.folders.delete' ? { params: { folderId } } : {}),
    ...(operation === 'artifacts.folders.create' ? { body: { name: 'Created' } } : {}),
    ...(operation === 'artifacts.folders.update' ? { body: { name: 'After' } } : {}),
  });
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await read()).toEqual(before);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, source: sessionLifecycleCommands.source, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, source: 'system:approval-resume', status: 'queued', attempts: 0 }] : []);
      executed = cell.decision === 'approve';
      expect(await cell.held(id)).toMatchObject(executed
        ? { state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${operation === 'artifacts.folders.create' ? 201 : 200}`) } }
        : { state: 'cancelled' });
    }
  } else {
    executed = (cell.role !== 'none' || cell.caller === 'service-account') && !(cell.caller === 'service-account' && ['artifacts.folders.update', 'artifacts.folders.delete'].includes(operation));
    expect(response.status).toBe(executed ? operation === 'artifacts.folders.create' ? 201 : 200 : 403);
    const body = await response.json();
    if (executed) {
      if (operation === 'artifacts.types.list') expect(body.types.map((type: { type: string }) => type.type)).toContain('doc');
      if (operation === 'artifacts.folders.list') expect(body.folders).toContainEqual(expect.objectContaining({ folder_id: folderId, name: 'Before' }));
      if (operation === 'artifacts.folders.create') expect(body).toMatchObject({ name: 'Created', project_id: cell.projectId, can_manage: true });
      if (operation === 'artifacts.folders.update') expect(body).toMatchObject({ folder_id: folderId, name: 'After' });
      if (operation === 'artifacts.folders.delete') expect(body).toEqual({ deleted: true });
    } else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  expect(await read()).toEqual(executed && operation === 'artifacts.folders.delete' ? [] : [{ name: executed && operation === 'artifacts.folders.update' ? 'After' : 'Before' }]);
  if (operation === 'artifacts.folders.create') {
    const created = await db.select({ name: artifactFolders.name }).from(artifactFolders).where(eq(artifactFolders.projectId, cell.projectId));
    expect(created.filter(row => row.name === 'Created')).toHaveLength(executed ? 1 : 0);
  }
}]));

registerAuthorizationMatrix('apps-folders', contracts);
