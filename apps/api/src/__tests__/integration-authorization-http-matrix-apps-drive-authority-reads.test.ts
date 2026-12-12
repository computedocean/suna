import { afterAll, beforeAll, expect, mock, spyOn } from 'bun:test';
import { driveFolderAdminReads, projectSessions, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensurePersonalFolder, ensureProjectDrive, listFolderGrants, setFolderGrant } from '../drives/service';
import { noteAdminFolderAccess } from '../drives/admin-access';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { installFakePlatinum, platinum, PT, removeFakePlatinum } from './helpers/config-import';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// Approval settlement and resume enqueue are real; delivery never runs a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const externalRequests: string[] = [];
beforeAll(() => {
  platinum.limits = { node_share: 1, max_total_mounts_per_sandbox: 8 };
  installFakePlatinum();
  const fake = globalThis.fetch;
  // The fake normally forwards other origins. This slice permits none.
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== PT) {
      externalRequests.push(url.origin);
      throw new Error('Drive authority fixture refuses external transport');
    }
    return fake(input, init);
  }, { preconnect: fake.preconnect }));
});
const upstream = createLocalGitUpstream('drive-authority-reads', { 'kortix.yaml': 'kortix_version: 3\nagents:\n  fixture-agent:\n    prompt: Help.\n  mykortix:\n    prompt: Help.\n' });
afterAll(() => { removeFakePlatinum(); upstream.remove(); });

const operations = ['drives.mounts.list', 'drives.agents.mounts.list', 'drives.principals.list', 'drives.admin_reads.list'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  const agentId = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
  if (cell.sessionId) await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' }).where(eq(projectSessions.sessionId, cell.sessionId));
  const grantId = await setFolderGrant({ drive, path: '/Shared/Reports', principal: { type: 'agent', id: agentId }, level: 'write', grantedBy: cell.userId });
  const folder = await ensurePersonalFolder(drive, cell.userId);
  // A real synthetic daily audit row gives the read a nonempty positive payload.
  await noteAdminFolderAccess({ driveId: drive.driveId, accountId: cell.accountId, projectId: cell.projectId, folder, path: `${folder}/report.txt`, adminUserId: cell.userId, level: 'read' });
  const grants = await listFolderGrants(drive);
  const reads = await db.select().from(driveFolderAdminReads).where(eq(driveFolderAdminReads.driveId, drive.driveId));
  const audit = reads[0];
  if (!audit) throw new Error('Missing synthetic admin read');
  expect(reads).toHaveLength(1);
  const writes = platinum.writes().length;
  const requests = platinum.requests.length;
  const response = await cell.request(operation, { params: { driveId: drive.driveId, ...(operation === 'drives.agents.mounts.list' ? { agentName: 'fixture-agent' } : {}) }, ...(operation === 'drives.admin_reads.list' ? { query: { path: folder } } : {}) });
  // These are handler authority expectations, independent of the operation gate.
  const member = cell.role !== 'none' && cell.caller !== 'service-account';
  const allowed = member && (operation !== 'drives.admin_reads.list' || cell.caller !== 'cron');
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    expect(platinum.requests).toHaveLength(requests);
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(platinum.requests).toHaveLength(requests);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, source: sessionLifecycleCommands.source, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, source: 'system:approval-resume', status: 'queued', attempts: 0 }] : []);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 404') } });
      if (cell.decision === 'approve' && allowed) {
        const final = await cell.held(id);
        const preview = final?.outcome?.output_preview;
        if (typeof preview !== 'string') throw new Error('Missing approved read output');
        expect(JSON.parse(preview)).toMatchObject({ status: 200, data: operation === 'drives.admin_reads.list' ? { folder } : operation === 'drives.principals.list' ? { people: expect.anything(), agents: expect.anything() } : { slots: 8 } });
      }
      if (cell.decision === 'deny') expect(platinum.requests).toHaveLength(requests);
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 404);
    const body = await response.json();
    if (allowed) {
      if (operation === 'drives.mounts.list') expect(body).toEqual({ mounts: [], skipped: [], slots: expect.any(Number) });
      if (operation === 'drives.agents.mounts.list') {
        // Plain members have no agent-use grant. My Kortix is bound to a different agent.
        const visible = cell.role !== 'member' || ['named-agent', 'child', 'cron'].includes(cell.caller);
        expect(body).toMatchObject({ mounts: visible ? [expect.objectContaining({ path: '/Shared/Reports', readOnly: false, via: 'agent', grantId, level: 'write' })] : [], skipped: [], slots: expect.any(Number) });
      }
      if (operation === 'drives.principals.list') {
        expect(body.people).toContainEqual({ id: cell.userId, label: `${cell.userId}@example.test` });
        expect(body.agents).toContainEqual({ id: 'fixture-agent', label: 'fixture-agent' });
        expect(body.teams).toEqual([]);
      }
      if (operation === 'drives.admin_reads.list') expect(body).toEqual({ folder, reads: [{ adminUserId: cell.userId, label: `${cell.userId}@example.test`, day: audit.day, firstAt: audit.firstAt.toISOString(), lastAt: audit.lastAt.toISOString(), opens: 1 }] });
    } else {
      expect(body.message ?? body.error).toEqual(expect.any(String));
      expect(platinum.requests).toHaveLength(requests);
    }
  }
  expect(await listFolderGrants(drive)).toEqual(grants);
  expect(await db.select().from(driveFolderAdminReads).where(eq(driveFolderAdminReads.driveId, drive.driveId))).toEqual(reads);
  expect(platinum.writes()).toHaveLength(writes);
  expect(platinum.requests.filter(request => request.includes('/sandboxes/'))).toEqual([]);
  expect(externalRequests).toEqual([]);
}]));
registerAuthorizationMatrix('apps-drive-authority-reads', contracts, { metadata: { experimental: { shared_drives: true } }, repoUrl: upstream.repoUrl });
