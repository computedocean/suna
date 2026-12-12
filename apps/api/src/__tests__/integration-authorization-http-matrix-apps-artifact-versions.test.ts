import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { artifacts, drives, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensureProjectDrive } from '../drives/service';
import { fakePlatinum } from './helpers/fake-config-volume';

// Persist the real resume command, but never deliver it to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const fake = fakePlatinum();
beforeAll(() => fake.install());
afterAll(() => fake.uninstall());

const operation = 'artifacts.versions.list';
const [initial, unrelated, latest] = ['1', '2', '3'].map(digit => `vc_${digit.padStart(26, '0')}`);
const expected = { versions: [
  { id: latest, number: 2, created_at: '2026-01-01T00:02:00.000Z' },
  { id: initial, number: 1, created_at: '2026-01-01T00:00:00.000Z' },
] };
registerAuthorizationMatrix('apps-artifact-versions', {
  [operation]: async cell => {
    const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
    // The local fixture answers real commit and stat requests by volume name.
    await db.update(drives).set({ platinumVolumeId: `vol_${drive.driveId}` }).where(eq(drives.driveId, drive.driveId));
    const artifactId = crypto.randomUUID();
    const hiddenId = crypto.randomUUID();
    const root = `/Shared/${artifactId}`;
    const hiddenRoot = `/Shared/${hiddenId}`;
    const entry = 'index.md';
    const entryPath = `${root.slice(1)}/${entry}`;
    const otherPath = `${hiddenRoot.slice(1)}/${entry}`;
    const versions = new Map([
      [initial, new Map([[entryPath, '# first\n'], [otherPath, '# other\n']])],
      [unrelated, new Map([[entryPath, '# first\n'], [otherPath, '# other changed\n']])],
      [latest, new Map([[entryPath, '# second is longer\n'], [otherPath, '# other changed\n']])],
    ]);
    fake.volumes.set(drive.platinumVolumeName, versions);
    await db.insert(artifacts).values([
      { artifactId, root, entry, title: 'Local history fixture', type: 'doc', projectId: cell.projectId, accountId: cell.accountId, driveId: drive.driveId, folder: true, visibility: 'project', createdByUserId: cell.userId },
      { artifactId: hiddenId, root: hiddenRoot, entry, title: 'Private history fixture', type: 'doc', projectId: cell.projectId, accountId: cell.accountId, driveId: drive.driveId, folder: true, visibility: 'private', createdByUserId: crypto.randomUUID() },
    ]);
    const reads = fake.reads.length;
    const writes = fake.writes.length;
    const response = await cell.request(operation, { params: { artifactId } });
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(fake.reads).toHaveLength(reads);
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(fake.reads).toHaveLength(reads);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'approve' ? { state: 'ok', outcome: { upstream_status: 200 } } : { state: 'cancelled' });
        if (cell.decision === 'approve') {
          expect(fake.reads.slice(reads).filter(read => read.route === 'stat')).toEqual(expect.arrayContaining(
            [initial, unrelated, latest].map(at => ({ route: 'stat', path: `/${entryPath}`, at })),
          ));
        }
        expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
          .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
        if (cell.decision === 'deny') expect(fake.reads).toHaveLength(reads);
      }
    } else {
      expect(response.status, `${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
      const body = await response.json();
      if (allowed) {
        expect(body).toEqual(expected);
        const beforeHidden = fake.reads.length;
        const hidden = await cell.request(operation, { params: { artifactId: hiddenId } });
        expect(hidden.status).toBe(404);
        expect(await hidden.json()).toEqual({ error: 'Artifact not found' });
        expect(fake.reads).toHaveLength(beforeHidden);
      } else {
        expect(body.message ?? body.error).toEqual(expect.any(String));
        expect(fake.reads).toHaveLength(reads);
      }
    }
    expect(fake.writes).toHaveLength(writes);
    expect([...versions.keys()]).toEqual([initial, unrelated, latest]);
    expect(versions.get(latest)?.get(entryPath)).toBe('# second is longer\n');
  },
}, { metadata: { experimental: { path_access: false } } });
