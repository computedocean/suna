import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { artifacts, sessionLifecycleCommands } from '@kortix/db';
import { emptyCanvas, parseCanvas } from '@kortix/shared/canvas';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensurePersonalFolder, ensureProjectDrive, openVolumeFor } from '../drives/service';
import { headOf, installFakePlatinum, platinum, putFakeFile, removeFakePlatinum } from './helpers/config-import';

// Persist the real resume command, but never deliver it to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

beforeAll(installFakePlatinum);
afterAll(removeFakePlatinum);

const operations = ['artifacts.restore', 'artifacts.canvas.ops'];
registerAuthorizationMatrix('apps-artifact-restore-canvas', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const { accountId, projectId, sessionId, userId } = cell;
  const canvas = operation === 'artifacts.canvas.ops';
  const standalone = cell.caller === 'service-account';
  const artifactId = crypto.randomUUID();
  const drive = await ensureProjectDrive(accountId, projectId);
  await openVolumeFor(drive);
  const volume = platinum.volumes.get(drive.platinumVolumeName);
  if (!volume) throw new Error('Missing fixture volume');
  const home = await ensurePersonalFolder(drive, userId);
  const root = `${home}/${canvas ? 'local-canvas' : 'local-doc'}`;
  const entry = canvas ? 'canvas.json' : 'index.md';
  const path = `${root}/${entry}`;
  const title = canvas ? 'Local canvas artifact' : 'Local document artifact';
  const old = '# Previous document bytes\n';
  const current = canvas ? JSON.stringify(emptyCanvas('Before title')) : '# Current document bytes\n';
  const nextTitle = 'Updated canvas title';
  const fixture = { artifactId, projectId, accountId, driveId: drive.driveId, root, entry, folder: true, title,
    type: canvas ? 'canvas' : 'doc', visibility: standalone ? 'project' : 'private', createdByUserId: userId };
  await db.insert(artifacts).values(fixture);
  const read = () => db.select().from(artifacts).where(eq(artifacts.artifactId, artifactId));
  putFakeFile(volume.name, `${home}/untouched.md`, Buffer.from('# Sibling outside the artifact\n'));
  if (!canvas) putFakeFile(volume.name, path, Buffer.from(old));
  const oldVersion = headOf(volume).id;
  putFakeFile(volume.name, `${home}/untouched.md`, Buffer.from('# Newer sibling outside the artifact\n'));
  putFakeFile(volume.name, path, Buffer.from(current));
  const before = await read();
  const { id: head, files: beforeFiles } = headOf(volume);
  const writes = platinum.writes().length;
  const commits = volume.commits.length;
  const unchanged = async () => {
    expect(await read()).toEqual(before);
    expect(platinum.writes()).toHaveLength(writes);
    expect(headOf(volume).id).toBe(head);
  };
  const response = await cell.request(operation, { params: { artifactId }, body: canvas
    ? { base_version: head, ops: [{ op: 'title', title: nextTitle }] }
    : { version: oldVersion },
  });
  const result = canvas
    ? { entry_version: expect.any(String), results: [{ op: 'title', ids: [] }], files: [], outline: expect.stringContaining(`# ${nextTitle}`) }
    : { artifact_id: artifactId, project_id: projectId, title, entry, visibility: 'private' };
  const allowed = cell.role !== 'none' && !standalone;
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    await unchanged();
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      executed = cell.decision === 'approve';
      const settled = await cell.held(id);
      if (executed) {
        expect(settled).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const preview = settled?.outcome?.output_preview;
        if (typeof preview !== 'string') throw new Error('Missing approval replay preview');
        expect(JSON.parse(preview)).toMatchObject({ status: 200, data: canvas
          ? { outline: expect.stringContaining(`# ${nextTitle}`) }
          : result,
        });
      } else expect(settled).toMatchObject({ state: 'cancelled' });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(executed ? [{ sessionId, status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    const body = await response.json();
    if (allowed) {
      executed = true;
      expect(body).toMatchObject(result);
      expect(body.entry_version).not.toBe(head);
    } else if (standalone) expect(body).toMatchObject({ code: 'artifact_read_only' });
    else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  if (!executed) await unchanged();
  else {
    expect(await read()).toEqual([expect.objectContaining({ ...fixture, sharedWithUserIds: [], editUserIds: [] })]);
    const after = headOf(volume);
    expect(volume.commits).toHaveLength(commits + 1);
    expect(after.id).not.toBe(head);
    const bytes = Buffer.from(after.files.get(path)?.bytes ?? []).toString('utf8');
    if (canvas) expect(parseCanvas(bytes)).toEqual({ ...emptyCanvas('Before title'), title: nextTitle });
    else expect(bytes).toBe(old);
    expect([...after.files].filter(([name]) => name !== path)).toEqual([...beforeFiles].filter(([name]) => name !== path));
    expect(Buffer.from(beforeFiles.get(path)?.bytes ?? []).toString('utf8')).toBe(current);
  }
}])), { metadata: { experimental: { canvas: true, path_access: false } } });
