import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { artifacts, sessionLifecycleCommands } from '@kortix/db';
import { emptyCanvas } from '@kortix/shared/canvas';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensureProjectDrive, openVolumeFor } from '../drives/service';
import { headOf, installFakePlatinum, platinum, putFakeFile, removeFakePlatinum } from './helpers/config-import';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Real settlement persists resume rows; the fixture never delivers them.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

const operations = ['artifacts.get', 'artifacts.content.get', 'artifacts.canvas.get'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  await openVolumeFor(drive);
  const volumeName = drive.platinumVolumeName;
  const volume = platinum.volumes.get(volumeName);
  if (!volume) throw new Error('Missing local Drive volume');
  const canvas = operation === 'artifacts.canvas.get';
  const entry = canvas ? 'canvas.json' : 'index.md';
  const artifactId = crypto.randomUUID();
  const hiddenId = crypto.randomUUID();
  const root = `/Shared/${artifactId}`;
  const hiddenRoot = `/Shared/${hiddenId}`;
  const title = 'Local artifact fixture';
  const old = canvas ? JSON.stringify(emptyCanvas('Earlier canvas')) : '# Earlier text\n';
  const current = canvas ? JSON.stringify(emptyCanvas(title)) : '# Current text is different\n';
  await db.insert(artifacts).values([
    { artifactId, root, entry, title, type: canvas ? 'canvas' : 'doc', projectId: cell.projectId, accountId: cell.accountId, driveId: drive.driveId, folder: true, visibility: 'project', createdByUserId: cell.userId },
    { artifactId: hiddenId, root: hiddenRoot, entry, title: 'Private sibling', type: canvas ? 'canvas' : 'doc', projectId: cell.projectId, accountId: cell.accountId, driveId: drive.driveId, folder: true, visibility: 'private', createdByUserId: crypto.randomUUID() },
  ]);
  putFakeFile(volumeName, `${hiddenRoot}/${entry}`, Buffer.from(current));
  putFakeFile(volumeName, `${root}/${entry}`, Buffer.from(old));
  const oldVersion = headOf(volume).id;
  putFakeFile(volumeName, `${root}/${entry}`, Buffer.from(current));
  const head = headOf(volume).id;
  const stored = () => db.select({ id: artifacts.artifactId, updatedAt: artifacts.updatedAt }).from(artifacts).where(eq(artifacts.projectId, cell.projectId)).orderBy(artifacts.artifactId);
  const before = await stored();
  const writes = platinum.writes().length;
  const reads = platinum.requests.length;
  const query = canvas ? { format: 'json' } : operation === 'artifacts.content.get' ? { path: entry } : {};
  const response = await cell.request(operation, { params: { artifactId }, query });
  const allowed = cell.role !== 'none' || cell.caller === 'service-account';
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    expect(platinum.requests).toHaveLength(reads);
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(platinum.requests).toHaveLength(reads);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'approve' ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
      if (cell.decision === 'deny') expect(platinum.requests).toHaveLength(reads);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    if (allowed) {
      const earlier = await cell.request(operation, { params: { artifactId }, query: { ...query, version: oldVersion } });
      expect(earlier.status).toBe(200);
      if (operation === 'artifacts.content.get') {
        expect(await response.text()).toBe(current);
        expect(await earlier.text()).toBe(old);
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('cache-control')).toBe('private, no-store');
      } else if (canvas) {
        expect(await response.json()).toMatchObject({ title, entry_version: head, canvas: { title } });
        expect(await earlier.json()).toMatchObject({ title: 'Earlier canvas', entry_version: oldVersion, canvas: { title: 'Earlier canvas' } });
      } else {
        expect(await response.json()).toMatchObject({ artifact_id: artifactId, title, entry, entry_version: head, version: { id: null, files: [{ path: entry, size: Buffer.byteLength(current) }] } });
        expect(await earlier.json()).toMatchObject({ artifact_id: artifactId, title, entry, entry_version: oldVersion, version: { id: oldVersion, files: [{ path: entry, size: Buffer.byteLength(old) }] } });
      }
      const beforeHidden = platinum.requests.length;
      const hidden = await cell.request(operation, { params: { artifactId: hiddenId }, query });
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toEqual({ error: 'Artifact not found' });
      expect(platinum.requests).toHaveLength(beforeHidden);
    } else {
      const body = await response.json();
      expect(body.message ?? body.error).toEqual(expect.any(String));
      expect(platinum.requests).toHaveLength(reads);
    }
  }
  expect(await stored()).toEqual(before);
  expect(platinum.writes()).toHaveLength(writes);
  expect(headOf(volume).id).toBe(head);
}]));
registerAuthorizationMatrix('apps-artifact-content', contracts, { metadata: { experimental: { canvas: true, path_access: false } } });
