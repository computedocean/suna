import { afterAll, beforeAll, expect, mock, spyOn } from 'bun:test';
import { driveConflicts, projectSessions, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { ensurePersonalFolder, ensureProjectDrive, listFolderGrants, openVolumeFor, setFolderGrant } from '../drives/service';
import { transitionSandbox } from '../projects/surface';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { headOf, installFakePlatinum, platinum, PT, putFakeFile, removeFakePlatinum } from './helpers/config-import';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep the durable approval settlement and resume row. Never deliver to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const upstream = createLocalGitUpstream('drive-metadata', {
  'kortix.yaml': 'kortix_version: 3\nagents:\n  fixture-agent:\n    prompt: Help.\n  mykortix:\n    prompt: Help.\n',
});
const unexpectedRequests: string[] = [];
beforeAll(() => {
  platinum.limits = { node_share: 1, max_total_mounts_per_sandbox: 8 };
  installFakePlatinum();
  const fake = globalThis.fetch;
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== PT || !/^\/v1\/volumes\/[^/]+(?:\/files\/(?:content|move))?$/.test(url.pathname)) {
      unexpectedRequests.push(url.pathname);
      throw new Error('Drive metadata fixture permits only known synthetic volume requests');
    }
    return fake(input, init);
  }, { preconnect: fake.preconnect }));
});
afterAll(() => { removeFakePlatinum(); upstream.remove(); });

const operations = ['drives.conflicts.dismiss', 'drives.files.mkdir', 'drives.files.move'];
const folder = '/Shared/Reports';
const copy = `${folder}/report (conflict).txt`;
const original = `${folder}/report.txt`;
const moved = `${folder}/renamed.txt`;
const newFolder = `${folder}/new-folder`;
const marker = `${newFolder}/.keep`;
const control = `${folder}/control.txt`;
const content = 'Synthetic report\n';

const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const dismiss = operation === 'drives.conflicts.dismiss';
  const mkdir = operation === 'drives.files.mkdir';
  // Auth accepts a provisioning lease without any active provider object or mount.
  const leases = () => db.select({ id: sessionSandboxes.sandboxId, status: sessionSandboxes.status, externalId: sessionSandboxes.externalId, metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes).where(eq(sessionSandboxes.projectId, cell.projectId)).orderBy(sessionSandboxes.sandboxId);
  // Dismiss is the first operation in each cell and seeds the shared resources.
  if (dismiss) {
    for (const box of await leases()) {
      expect(box.externalId).toBeNull();
      expect(box.metadata).not.toHaveProperty('driveMounts');
      expect(await transitionSandbox('provision', box.id)).not.toBeNull();
    }
    if (cell.sessionId) await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' }).where(eq(projectSessions.sessionId, cell.sessionId));
  }
  const beforeLeases = await leases();
  expect(beforeLeases).toHaveLength(cell.sessionCaller ? cell.caller === 'child' ? 2 : 1 : 0);
  for (const box of beforeLeases) {
    expect(box).toMatchObject({ status: 'provisioning', externalId: null });
    expect(box.metadata).not.toHaveProperty('driveMounts');
  }

  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  if (dismiss) {
    const agentId = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await setFolderGrant({ drive, path: folder, principal: { type: 'agent', id: agentId }, level: 'read', grantedBy: cell.userId });
    await ensurePersonalFolder(drive, cell.userId);
    await openVolumeFor(drive);
    for (const path of [copy, original, control]) putFakeFile(drive.platinumVolumeName, path, Buffer.from(content));
  }
  const volume = platinum.volumes.get(drive.platinumVolumeName);
  if (!volume) throw new Error('Missing synthetic volume');
  const beforeHead = headOf(volume);
  const conflictId = crypto.randomUUID();
  if (dismiss) await db.insert(driveConflicts).values([
    { conflictId, driveId: drive.driveId, path: copy, originalPath: original },
    { driveId: drive.driveId, path: control, originalPath: `${folder}/control-original.txt` },
  ]);
  const readNotices = () => db.select().from(driveConflicts).where(eq(driveConflicts.driveId, drive.driveId)).orderBy(driveConflicts.conflictId);
  const notices = await readNotices();
  expect(notices).toHaveLength(2);
  const grants = await listFolderGrants(drive);
  const requests = platinum.requests.length;
  const inputs: Parameters<AuthorizationMatrixCell['request']>[1] = dismiss ? { params: { driveId: drive.driveId, conflictId } }
    : { params: { driveId: drive.driveId }, body: mkdir ? { path: newFolder } : { from: original, to: moved } };
  const response = await cell.request(operation, inputs);

  const member = cell.role !== 'none' && cell.caller !== 'service-account';
  const canWrite = cell.role === 'owner' || cell.role === 'manager' || cell.caller === 'named-agent' || cell.caller === 'child';
  const allowed = member && canWrite && cell.caller !== 'cron';
  const refusal = member && cell.caller === 'cron' ? 403 : 404;
  const refusalMessage = cell.caller === 'service-account' ? 'principal_id is not a known user'
    : member ? 'File or folder not found' : 'Files not found';
  const success = dismiss ? 204 : 200;
  const payload = mkdir ? { path: newFolder } : { from: original, to: moved };
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await readNotices()).toEqual(notices);
    expect(headOf(volume).id).toBe(beforeHead.id);
    expect(platinum.requests).toHaveLength(requests);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      executed = cell.decision === 'approve' && allowed;
      const final = await cell.held(id);
      expect(final).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok' } : { state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${refusal}`) } });
      if (executed) {
        const preview = final?.outcome?.output_preview;
        if (typeof preview !== 'string') throw new Error('Missing approved Drive result');
        expect(JSON.parse(preview)).toMatchObject({ status: success, ...(dismiss ? {} : { data: payload }) });
      }
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts })
        .from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
    }
  } else {
    executed = allowed;
    expect(response.status, `${operation}/${cell.caller}/${cell.role}: ${await response.clone().text()}`).toBe(allowed ? success : refusal);
    if (allowed && dismiss) expect(await response.text()).toBe('');
    else if (allowed) expect(await response.json()).toEqual(payload);
    else if (refusal === 403) expect(await response.json()).toMatchObject({ code: 'folder_read_only_for_agent' });
    else expect(await response.json()).toMatchObject({ message: refusalMessage });
  }

  expect(await readNotices()).toEqual(notices.map(row => executed && dismiss && row.conflictId === conflictId
    ? { ...row, dismissedAt: expect.any(Date), dismissedBy: cell.userId }
    : row));
  const after = headOf(volume);
  if (!executed || dismiss) {
    expect(after.id).toBe(beforeHead.id);
    expect(platinum.requests).toHaveLength(requests);
  } else {
    const expected = new Map(beforeHead.files);
    if (mkdir) expected.set(marker, { bytes: new Uint8Array(), mode: 0o644 });
    else {
      const source = expected.get(original);
      if (!source) throw new Error('Missing seeded move source');
      expected.delete(original);
      expected.set(moved, source);
    }
    expect(after.id).not.toBe(beforeHead.id);
    expect(after.files).toEqual(expected);
  }
  expect(after.files.get(copy)?.bytes).toEqual(new Uint8Array(Buffer.from(content)));
  expect(await listFolderGrants(drive)).toEqual(grants);
  expect(await leases()).toEqual(beforeLeases);
  expect(unexpectedRequests).toEqual([]);
}]));
registerAuthorizationMatrix('apps-drive-metadata', contracts, { metadata: { experimental: { shared_drives: true } }, repoUrl: upstream.repoUrl });
