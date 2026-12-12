import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensurePersonalFolder, ensureProjectDrive, openVolumeFor } from '../drives/service';
import { headOf, installFakePlatinum, platinum, putFakeFile, removeFakePlatinum } from './helpers/config-import';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The queue write is real; no delivery worker runs in this suite.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

const operations = ['drives.list', 'drives.files.list', 'drives.files.content.get'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  const folder = await ensurePersonalFolder(drive, cell.userId);
  await openVolumeFor(drive);
  const volume = platinum.volumes.get(drive.platinumVolumeName);
  if (!volume) throw new Error('Missing local Drive volume');
  const bytes = 'Local Drive file\n';
  const name = `${operation.split('.').at(-1)}-${crypto.randomUUID()}.txt`;
  const path = `${folder}/${name}`;
  putFakeFile(drive.platinumVolumeName, path, Buffer.from(bytes));
  const head = headOf(volume).id;
  const writes = platinum.writes().length;
  const reads = platinum.requests.length;
  const options = operation === 'drives.list' ? { query: { projectId: cell.projectId } } : {
    params: { driveId: drive.driveId },
    query: operation === 'drives.files.list' ? { path: folder } : { path, download: '1' },
  };
  const response = await cell.request(operation, options);
  // Cron may discover its workspace Drive but doesn't inherit the creator's personal folder.
  const member = cell.role !== 'none' && cell.caller !== 'service-account';
  const allowed = member && (operation === 'drives.list' || cell.caller !== 'cron');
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
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 404') } });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
      if (cell.decision === 'deny') expect(platinum.requests).toHaveLength(reads);
    }
  } else {
    const refusal = operation === 'drives.list' && cell.caller !== 'service-account' ? 403 : 404;
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : refusal);
    if (!allowed) {
      const body = await response.json();
      // A standalone service account has no personal folder subject in auth.users.
      const message = cell.caller === 'service-account' ? 'principal_id is not a known user'
        : member ? 'File or folder not found' : 'Files not found';
      if (member && operation === 'drives.files.content.get') expect(body).toMatchObject({ code: 'folder_not_granted_to_agent' });
      else if (refusal === 404) expect(body).toMatchObject({ message });
      else expect(body).toMatchObject({ message: expect.any(String) });
      expect(platinum.requests).toHaveLength(reads);
    } else if (operation === 'drives.list') {
      expect(await response.json()).toMatchObject({ drives: [{ driveId: drive.driveId, projectId: cell.projectId, kind: 'project', personalFolder: cell.caller === 'cron' ? null : folder, openConflicts: 0 }] });
    } else if (operation === 'drives.files.list') {
      const body = await response.json();
      expect(body).toMatchObject({ access: 'manage' });
      expect(body.entries).toContainEqual({ path, name, type: 'file', size: Buffer.byteLength(bytes), mtime: 0, access: 'manage' });
    } else {
      expect(await response.text()).toBe(bytes);
      expect(response.headers.get('content-disposition')).toBe(`attachment; filename*=UTF-8''${name}`);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    }
  }
  expect(platinum.writes()).toHaveLength(writes);
  expect(headOf(volume).id).toBe(head);
}]));
registerAuthorizationMatrix('apps-drive-files', contracts, { metadata: { experimental: { shared_drives: false, path_access: false } } });
