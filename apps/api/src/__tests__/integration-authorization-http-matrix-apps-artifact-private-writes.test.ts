import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { artifacts, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { ensurePersonalFolder, ensureProjectDrive, openVolumeFor } from '../drives/service';
import { headOf, installFakePlatinum, platinum, putFakeFile, removeFakePlatinum } from './helpers/config-import';

// Persist the real resume command, but never deliver it to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const previousAnalyticsKey = config.POSTHOG_PROJECT_KEY;
beforeAll(() => {
  config.POSTHOG_PROJECT_KEY = '';
  installFakePlatinum();
});
afterAll(() => {
  removeFakePlatinum();
  config.POSTHOG_PROJECT_KEY = previousAnalyticsKey;
});

const operations = ['artifacts.create', 'artifacts.share', 'artifacts.save'];
registerAuthorizationMatrix('apps-artifact-private-writes', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const { accountId, projectId, sessionId } = cell;
  const standalone = cell.caller === 'service-account';
  const principal = standalone
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, accountId)))[0]?.id
    : cell.userId;
  if (!principal) throw new Error('Missing fixture principal');
  const drive = await ensureProjectDrive(accountId, projectId);
  await openVolumeFor(drive);
  const volume = platinum.volumes.get(drive.platinumVolumeName);
  if (!volume) throw new Error('Missing fixture volume');
  // A standalone service account has a project role but no personal Files folder.
  const home = await ensurePersonalFolder(drive, cell.userId);
  const create = operation === 'artifacts.create';
  const share = operation === 'artifacts.share';
  const save = operation === 'artifacts.save';
  const artifactId = crypto.randomUUID();
  const root = `${home}/${create ? 'Artifacts/local-publish' : share ? 'local-share' : 'local-save'}`;
  const entry = 'index.md';
  const path = `${root}/${entry}`;
  const current = '# Original local document\n';
  const next = share ? current : '# Updated local document\n';
  const title = create ? 'Local publish' : share ? 'Local share' : 'Local save';
  const status = save ? 200 : 201;
  const fixture = { projectId, accountId, driveId: drive.driveId, root, entry, folder: true, type: 'doc', visibility: 'private', createdByUserId: principal };
  if (!create) putFakeFile(volume.name, path, Buffer.from(current));
  if (save) await db.insert(artifacts).values({ ...fixture, artifactId, title: 'Before save',
    // The standalone account can see a project-shared document but has no write grant on its owner's folder.
    ...(standalone ? { visibility: 'project', createdByUserId: cell.userId } : {}),
  });
  const read = () => db.select().from(artifacts).where(eq(artifacts.projectId, projectId)).orderBy(artifacts.artifactId);
  const before = await read();
  const beforeFiles = headOf(volume).files;
  const head = headOf(volume).id;
  const writes = platinum.writes().length;
  const commits = volume.commits.length;
  const input = share ? { body: { title, path: root, visibility: 'private' } }
    : { ...(save ? { params: { artifactId } } : {}), body: { title, files: { [entry]: { content: next } } } };
  const response = await cell.request(operation, input);
  const allowed = cell.role !== 'none' && !standalone;
  const refused = standalone && !save ? 404 : 403;
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await read()).toEqual(before);
    expect(platinum.writes()).toHaveLength(writes);
    expect(headOf(volume).id).toBe(head);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      executed = cell.decision === 'approve';
      const settled = await cell.held(id);
      if (executed) {
        expect(settled).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const preview = settled?.outcome?.output_preview;
        if (typeof preview !== 'string') throw new Error('Missing approval replay preview');
        expect(JSON.parse(preview)).toMatchObject({ status, data: { project_id: projectId, title, entry, visibility: 'private' } });
      } else expect(settled).toMatchObject({ state: 'cancelled' });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(executed ? [{ sessionId, status: 'queued', attempts: 0 }] : []);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? status : refused);
    const body = await response.json();
    if (allowed) {
      executed = true;
      expect(body).toMatchObject({ artifact_id: save ? artifactId : expect.any(String), project_id: projectId, title, path: root, entry, visibility: 'private', created_by: { user_id: principal }, public_url: null, public_content_url: null });
    } else if (standalone && save) expect(body).toMatchObject({ code: 'artifact_read_only' });
    else if (standalone && share) expect(body).toMatchObject({ code: 'not_found' });
    else if (standalone) expect(body.message ?? body.error).toBe('principal_id is not a known user');
    else expect(body.message ?? body.error).toEqual(expect.any(String));
  }
  if (!executed) {
    expect(await read()).toEqual(before);
    expect(platinum.writes()).toHaveLength(writes);
    expect(headOf(volume).id).toBe(head);
  } else {
    const after = await read();
    expect(after).toHaveLength(before.length + (save ? 0 : 1));
    const stored = after.find(row => row.root === root);
    expect(stored).toMatchObject({ ...fixture, artifactId: save ? artifactId : expect.any(String), title, createdBySessionId: save ? null : sessionId, sharedWithUserIds: [], editUserIds: [] });
    expect(after.filter(row => row.artifactId !== stored?.artifactId)).toEqual(before.filter(row => row.artifactId !== stored?.artifactId));
    const files = headOf(volume).files;
    expect(files.get(path)?.bytes).toEqual(new Uint8Array(Buffer.from(next)));
    expect([...files].filter(([name]) => name !== path)).toEqual([...beforeFiles].filter(([name]) => name !== path));
    expect(volume.commits).toHaveLength(commits + (share ? 0 : 1));
    if (share) expect(platinum.writes()).toHaveLength(writes);
  }
}])));
