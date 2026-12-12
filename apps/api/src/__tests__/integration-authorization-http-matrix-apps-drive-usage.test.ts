import { afterAll, beforeAll, expect } from 'bun:test';
import { sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { ensurePersonalFolder, ensureProjectDrive } from '../drives/service';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// eslint-disable-next-line kortix-api/layers -- Observe the real replay response before held-outcome depth redaction.
const { app: replayApp } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replayResponse: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await replayApp.fetch(request, env);
  replayResponse = response.clone();
  return response;
});
async function replayJson() {
  if (!replayResponse) throw new Error('Missing actual Drive usage replay');
  expect(replayResponse.status).toBe(200);
  return replayResponse.json();
}

const origin = 'http://127.0.0.1:41239';
const original = { url: config.PLATINUM_API_URL, key: config.PLATINUM_API_KEY, fetch: globalThis.fetch };
// replica-local: synthetic response data lives only in this isolated test process.
const fixtures = new Map<string, { bytes: number; folder: string }>();
const reads: string[] = [];
const limits = { max_mounts_per_sandbox: 8, max_bytes_per_volume: 65536, sub_path_max_bytes: 4096 };
beforeAll(() => {
  config.PLATINUM_API_URL = origin;
  config.PLATINUM_API_KEY = 'pt_local_usage_fixture';
  const fetch = async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin) return original.fetch(input, init);
    const target = url.pathname;
    if ((init?.method ?? 'GET') !== 'GET') throw new Error('Drive usage must not write storage');
    if (target === '/v1/volumes/limits') return Response.json(limits);
    const name = decodeURIComponent(target.split('/')[3] ?? '');
    const row = fixtures.get(name);
    if (!row || target !== `/v1/volumes/${encodeURIComponent(name)}`) throw new Error(`Unexpected local usage path ${target}`);
    reads.push(name);
    return Response.json({ id: name, type: 'sharedfs', logical_bytes: row.bytes, file_count: 1, folders: [{ path: row.folder, bytes: row.bytes }] });
  };
  globalThis.fetch = Object.assign(fetch, { preconnect: original.fetch.preconnect });
});
afterAll(() => {
  globalThis.fetch = original.fetch;
  config.PLATINUM_API_URL = original.url;
  config.PLATINUM_API_KEY = original.key;
});

const operations = ['drives.usage.get', 'drives.usage.list'];
registerAuthorizationMatrix('apps-drive-usage', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  const folder = await ensurePersonalFolder(drive, cell.userId);
  const volume = drive.platinumVolumeName;
  const bytes = Buffer.byteLength('local usage evidence\n');
  fixtures.set(volume, { bytes, folder });
  const start = reads.length;
  const project = operation === 'drives.usage.get';
  // The account check follows the project check in this cell, so it reuses that volume measurement.
  const expectedReads = project ? [volume] : [];
  const limitFields = { projectBytes: 65536, folderMountBytes: 4096, mountsPerSession: 8 };
  const expectedBody = project
    ? { driveId: drive.driveId, projectId: cell.projectId, usedBytes: bytes, fileCount: 1, limits: limitFields,
      folders: cell.caller === 'cron' ? [] : [{ path: folder, bytes, complete: true, state: 'ok' }],
    }
    : { accountId: cell.accountId, usedBytes: bytes, complete: true, limits: limitFields,
      projects: [{ projectId: cell.projectId, driveId: drive.driveId, usedBytes: bytes, fileCount: 1 }],
    };
  const input = project ? { params: { driveId: drive.driveId } } : { query: { account_id: cell.accountId } };
  const response = await cell.request(operation, input);
  const allowed = cell.role !== 'none' && cell.caller !== 'service-account';
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    expect(reads).toHaveLength(start);
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(reads).toHaveLength(start);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      replayResponse = null;
      await cell.runHeldCall(id);
      const held = await cell.held(id);
      expect(held).toMatchObject(cell.decision === 'approve' ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
      if (cell.decision === 'approve') {
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200,
          data: { ...expectedBody, limits: '[object]', [project ? 'folders' : 'projects']: '[array]' },
        });
        // The persisted preview collapses nested values; verify those on the actual HTTP replay too.
        expect(await replayJson()).toMatchObject(expectedBody);
      }
      expect(reads.slice(start)).toEqual(cell.decision === 'approve' ? expectedReads : []);
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : project ? 404 : 403);
    const body = await response.json();
    if (!allowed) {
      expect(body.message ?? body.error).toEqual(expect.any(String));
      expect(reads).toHaveLength(start);
    } else {
      expect(reads.slice(start)).toEqual(expectedReads);
      expect(body).toMatchObject(expectedBody);
    }
  }
  fixtures.delete(volume);
}])), { metadata: { experimental: { shared_drives: false, path_access: false } } });
