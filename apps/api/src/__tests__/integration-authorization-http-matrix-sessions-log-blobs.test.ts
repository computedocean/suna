import { afterAll, expect, mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { projectSessions, sessionLogBlobs } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { fakeSessionStorage } from './helpers/fake-session-storage';

const bucket = fakeSessionStorage();
const supabase = await import('../shared/supabase');
// Only the object bucket is local memory. Auth, credential scope, HTTP handlers
// and the attachment index remain real against the isolated migrated database.
mock.module('../shared/supabase', () => ({ ...supabase, getSupabase: () => ({ storage: bucket.storage }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  const bytes = Buffer.from(`Synthetic attachment ${crypto.randomUUID()}`);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const rows = () => db.select().from(sessionLogBlobs).where(eq(sessionLogBlobs.sessionId, sessionId));
  const workspaceDenied = cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix');
  const allowed = cell.sessionCaller && !workspaceDenied;
  const raw = { headers: { 'content-type': 'text/plain' }, rawBody: new Blob([bytes]) };
  const params = { sessionId, sha256 };
  // The read gets a real index and matching synthetic object. The write below
  // drives the upload route and proves its stored bytes and idempotent replay.
  if (operation === 'sessions.log.blobs.get') {
    const objectKey = `${cell.projectId}/${sessionId}/${crypto.randomUUID()}`;
    await bucket.storage.from('session-attachments').upload(objectKey, bytes, { contentType: 'text/plain' });
    await db.insert(sessionLogBlobs).values({ sessionId, sha256, objectKey, bytes: bytes.byteLength, mime: 'text/plain' });
  }
  const before = await rows();
  const uploads = bucket.uploads.length;
  const response = await cell.request(operation, { params, ...(operation.endsWith('.set') ? raw : {}) });
  expect(response.status).toBe(allowed ? 200 : 403);
  if (!allowed) {
    expect(await response.json()).toEqual(workspaceDenied ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
      : { error: 'The session log takes the session sandbox credential' });
    expect(await rows()).toEqual(before);
    expect(bucket.uploads).toHaveLength(uploads);
    return;
  }
  const indexed = await rows();
  expect(indexed).toEqual([expect.objectContaining({ sessionId, sha256, bytes: bytes.byteLength, mime: 'text/plain' })]);
  const row = indexed[0];
  if (!row) throw new Error('Missing local attachment index');
  expect(await response.json()).toEqual({ ref: `kortix-attachment://${row.objectKey}` });
  expect(await bucket.objects.get(row.objectKey)?.text()).toBe(bytes.toString());
  const replay = await cell.request(operation, { params, ...(operation.endsWith('.set') ? raw : {}) });
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual({ ref: `kortix-attachment://${row.objectKey}` });
  expect(await rows()).toEqual(indexed);
  expect(bucket.uploads).toHaveLength(uploads + (operation.endsWith('.set') ? 1 : 0));
  const siblingId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId: siblingId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: siblingId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
  const sibling = await cell.request(operation, { params: { ...params, sessionId: siblingId }, ...(operation.endsWith('.set') ? raw : {}) });
  expect(sibling.status).toBe(403);
  expect(await sibling.json()).toEqual({ error: 'The session log takes the session sandbox credential' });
  expect(await rows()).toEqual(indexed);
  expect(await db.select().from(sessionLogBlobs).where(eq(sessionLogBlobs.sessionId, siblingId))).toEqual([]);
  // Each operation starts with a fresh index for this credential's session.
  await db.delete(sessionLogBlobs).where(eq(sessionLogBlobs.sessionId, sessionId));
  bucket.objects.delete(row.objectKey);
}

registerAuthorizationMatrix('sessions-log-blobs', {
  'sessions.log.blobs.set': cell => contract(cell, 'sessions.log.blobs.set'),
  'sessions.log.blobs.get': cell => contract(cell, 'sessions.log.blobs.get'),
});
afterAll(() => bucket.objects.clear());
