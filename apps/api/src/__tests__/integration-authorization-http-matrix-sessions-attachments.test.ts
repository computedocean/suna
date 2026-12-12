import { afterAll, expect, mock } from 'bun:test';
import { createHash } from 'node:crypto';
import { promptAttachments, projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { fakeSessionStorage } from './helpers/fake-session-storage';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Storage is local synthetic bytes; authorization and metadata use the real DB.
const bucket = fakeSessionStorage();
const supabase = await import('../shared/supabase');
mock.module('../shared/supabase', () => ({ ...supabase, getSupabase: () => ({ storage: bucket.storage }) }));
// eslint-disable-next-line kortix-api/projects-surface -- Do not deliver approval resumes to a cloud runtime.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
// replica-local: isolated synthetic Storage objects belong to this suite process.
const objects = new Map<string, Uint8Array>();
const fetchBefore = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || !url.pathname.startsWith('/storage/v1/object/')) {
    throw new Error('Only local synthetic Storage requests are permitted');
  }
  const key = decodeURIComponent(url.pathname).replace(/^\/storage\/v1\/object\/(?:authenticated\/|sign\/|upload\/sign\/)?staged-files\/?/, '');
  if (url.pathname.includes('/object/upload/sign/')) return Response.json({ url: `/object/upload/sign/staged-files/${key}?token=synthetic` });
  if (request.method === 'DELETE') {
    const body = await request.json();
    if (!Array.isArray(body.prefixes) || !body.prefixes.every((value: unknown) => typeof value === 'string')) throw new Error('Invalid Storage removal');
    for (const prefix of body.prefixes) objects.delete(prefix);
    return Response.json([]);
  }
  const bytes = objects.get(key);
  return bytes ? new Response(Uint8Array.from(bytes)) : Response.json({ message: 'missing' }, { status: 404 });
}, { preconnect: fetchBefore.preconnect });
const modeBefore = config.PROMPT_ATTACHMENT_UPLOAD_MODE;
config.PROMPT_ATTACHMENT_UPLOAD_MODE = 'direct';
afterAll(() => { globalThis.fetch = fetchBefore; config.PROMPT_ATTACHMENT_UPLOAD_MODE = modeBefore; });
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const bytes = new TextEncoder().encode('Synthetic attachment bytes');
const digest = createHash('sha256').update(bytes).digest('hex');
const rows = (projectId: string) => db.select().from(promptAttachments).where(eq(promptAttachments.projectId, projectId)).orderBy(promptAttachments.attachmentId);

async function author(cell: AuthorizationMatrixCell) {
  if (cell.caller !== 'service-account') return cell.userId;
  const [sa] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
    .where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
  if (!sa) throw new Error('Missing standalone service account');
  return sa.id;
}
async function handle(cell: AuthorizationMatrixCell) {
  const attachmentId = crypto.randomUUID();
  const objectPath = `prompt-attachments/${cell.projectId}/${attachmentId}`;
  await db.insert(promptAttachments).values({ attachmentId, accountId: cell.accountId, projectId: cell.projectId,
    userId: await author(cell), objectPath, filename: 'local.txt', mime: 'text/plain', sizeBytes: bytes.length,
    expiresAt: new Date(Date.now() + 60_000) });
  objects.set(`${objectPath}/file`, bytes);
  return attachmentId;
}

async function execute(cell: AuthorizationMatrixCell, operation: string, input: { params?: Record<string, string>; body?: object }, expected: object | string, status = 200) {
  const before = await rows(cell.projectId);
  const response = await cell.request(operation, input);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await rows(cell.projectId)).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'approve') {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(id);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status, ...(typeof expected === 'string' ? { data: expected } : {}) });
        return true;
      }
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status, operation).toBe(allowed ? status : 403);
    if (!allowed) {
      const output = await response.json();
      expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    } else {
      if (typeof expected === 'string') expect(await response.text()).toBe(expected);
      else if (status !== 204) expect(await response.json()).toMatchObject(expected);
      return true;
    }
  }
  expect(await rows(cell.projectId)).toEqual(before);
  return false;
}

registerAuthorizationMatrix('sessions-attachments', {
  'attachments.create': async cell => {
    const before = await rows(cell.projectId);
    const allowed = await execute(cell, 'attachments.create', { body: { filename: 'created.txt', mime: 'text/plain', size: bytes.length } },
      { filename: 'created.txt', mime: 'text/plain', size: bytes.length, upload: { kind: 'direct', method: 'PUT' } }, 201);
    const after = await rows(cell.projectId);
    expect(after).toHaveLength(before.length + (allowed ? 1 : 0));
    if (allowed) expect(after.find(row => row.filename === 'created.txt')).toMatchObject({ userId: await author(cell), status: 'uploading', sizeBytes: bytes.length });
  },
  'attachments.complete': async cell => {
    const attachmentId = await handle(cell);
    const allowed = await execute(cell, 'attachments.complete', { params: { attachmentId } }, { attachment_id: attachmentId, filename: 'local.txt', size: bytes.length });
    expect((await rows(cell.projectId)).find(row => row.attachmentId === attachmentId)).toMatchObject(allowed ? { status: 'ready', sha256: digest } : { status: 'uploading', sha256: null });
  },
  'attachments.delete': async cell => {
    const attachmentId = await handle(cell);
    const allowed = await execute(cell, 'attachments.delete', { params: { attachmentId } }, {}, 204);
    const stored = (await rows(cell.projectId)).find(row => row.attachmentId === attachmentId);
    expect(stored?.status).toBe(allowed ? 'deleting' : 'uploading');
    expect(stored && objects.has(`${stored.objectPath}/file`)).toBe(!allowed);
  },
  'sessions.attachments.get': async cell => {
    const sessionId = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
    bucket.objects.set(`${cell.projectId}/${sessionId}/${attachmentId}`, new Blob([bytes], { type: 'text/plain' }));
    await execute(cell, 'sessions.attachments.get', { params: { sessionId, attachmentId } }, 'Synthetic attachment bytes');
  },
});
