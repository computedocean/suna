import { afterAll, beforeAll, expect, mock, spyOn } from 'bun:test';
import { projectSessions, sessionLifecycleCommands, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { ensurePersonalFolder, ensureProjectDrive, listFolderGrants, setFolderGrant } from '../drives/service';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { transitionSandbox } from '../projects/surface';
import { installFakePlatinum, platinum, PT, removeFakePlatinum } from './helpers/config-import';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep approval settlement and its durable resume row, but never deliver it.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const upstream = createLocalGitUpstream('drive-grant-writes', { 'kortix.yaml': 'kortix_version: 3\nagents:\n  fixture-agent:\n    prompt: Help.\n  mykortix:\n    prompt: Help.\n' });
const externalRequests: string[] = [];
beforeAll(() => {
  platinum.limits = { node_share: 1, max_total_mounts_per_sandbox: 8 };
  installFakePlatinum();
  const fake = globalThis.fetch;
  spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== PT || url.pathname.startsWith('/v1/sandboxes/')) {
      externalRequests.push(url.origin + url.pathname);
      throw new Error('Grant fixture refuses external transport and sandbox delivery');
    }
    return fake(input, init);
  }, { preconnect: fake.preconnect }));
});
afterAll(() => { removeFakePlatinum(); upstream.remove(); });

const operations = ['drives.access.set', 'drives.access.delete'];
const contracts = Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  // Auth accepts a provisioning lease. Enforcement considers only active boxes
  // or nonempty recorded mounts: these synthetic rows have neither, and no provider object.
  const boxes = await db.select({ id: sessionSandboxes.sandboxId, externalId: sessionSandboxes.externalId, metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.projectId, cell.projectId));
  for (const box of boxes) {
    expect(box.externalId).toBeNull();
    expect(box.metadata).not.toHaveProperty('driveMounts');
    expect(await transitionSandbox('provision', box.id, { columns: { externalId: null } })).not.toBeNull();
  }
  if (cell.sessionId) await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' }).where(eq(projectSessions.sessionId, cell.sessionId));
  const leases = () => db.select({ status: sessionSandboxes.status, externalId: sessionSandboxes.externalId, metadata: sessionSandboxes.metadata }).from(sessionSandboxes).where(eq(sessionSandboxes.projectId, cell.projectId));
  const beforeLeases = await leases();
  expect(beforeLeases).toHaveLength(cell.sessionCaller ? cell.caller === 'child' ? 2 : 1 : 0);
  for (const lease of beforeLeases) {
    expect(lease).toMatchObject({ status: 'provisioning', externalId: null });
    expect(lease.metadata).not.toHaveProperty('driveMounts');
  }
  const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
  await ensurePersonalFolder(drive, cell.userId);
  const agentId = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
  const path = `/Shared/${operation === 'drives.access.set' ? 'Set' : 'Delete'}`;
  const grantId = await setFolderGrant({ drive, path, principal: { type: 'agent', id: agentId }, level: 'read', grantedBy: cell.userId });
  const control = await setFolderGrant({ drive, path: '/Shared/Control', principal: { type: 'agent', id: agentId }, level: 'read', grantedBy: cell.userId });
  const read = async () => (await listFolderGrants(drive)).filter(grant => grant.path === path);
  const before = await read();
  expect(before).toEqual([{ grantId, path, level: 'read', principalType: 'agent', principalId: agentId, source: 'manual' }]);
  const untouched = (await listFolderGrants(drive)).filter(grant => grant.path !== path);
  expect(untouched).toContainEqual(expect.objectContaining({ grantId: control, path: '/Shared/Control', level: 'read' }));
  const requests = platinum.requests.length;
  const response = await cell.request(operation, { params: { driveId: drive.driveId, ...(operation === 'drives.access.delete' ? { grantId } : {}) }, ...(operation === 'drives.access.set' ? { body: { path, principalType: 'agent', principalId: 'fixture-agent', level: 'write' } } : {}) });
  const member = cell.role !== 'none' && cell.caller !== 'service-account';
  const manager = cell.role === 'owner' || cell.role === 'manager';
  const governed = cell.caller === 'named-agent' || cell.caller === 'child';
  const allowed = member && cell.caller !== 'cron' && (manager || governed);
  const refusal = !member || (!manager && !governed && cell.caller !== 'cron') ? 404 : 403;
  let executed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    expect(await read()).toEqual(before);
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await read()).toEqual(before);
    expect(platinum.requests).toHaveLength(requests);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      executed = cell.decision === 'approve' && allowed;
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok' } : { state: 'error', outcome: { message: expect.stringContaining(`answered HTTP ${refusal}`) } });
      expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, source: sessionLifecycleCommands.source, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
        .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, source: 'system:approval-resume', status: 'queued', attempts: 0 }] : []);
      if (executed) {
        const final = await cell.held(id);
        const preview = final?.outcome?.output_preview;
        if (typeof preview !== 'string') throw new Error('No approved grant result');
        expect(JSON.parse(preview)).toMatchObject({ status: operation === 'drives.access.set' ? 200 : 204 });
      }
    }
  } else {
    executed = allowed;
    expect(response.status, `${operation}/${cell.caller}/${cell.role}: ${await response.clone().text()}`).toBe(allowed ? operation === 'drives.access.set' ? 200 : 204 : refusal);
    if (allowed && operation === 'drives.access.set') {
      const body = await response.json();
      expect(body).toEqual({ grantId: expect.any(String) });
      expect(await read()).toContainEqual(expect.objectContaining({ grantId: body.grantId, path, level: 'write', principalId: agentId }));
    } else if (allowed) expect(await response.text()).toBe('');
    else expect((await response.json()).message).toEqual(expect.any(String));
  }
  const after = await read();
  if (!executed) expect(after).toEqual(before);
  else if (operation === 'drives.access.delete') expect(after).toEqual([]);
  else expect(after).toEqual([{ grantId: expect.any(String), path, level: 'write', principalType: 'agent', principalId: agentId, source: 'manual' }]);
  expect((await listFolderGrants(drive)).filter(grant => grant.path !== path)).toEqual(untouched);
  expect(await leases()).toEqual(beforeLeases);
  expect(platinum.requests).toHaveLength(requests);
  expect(externalRequests).toEqual([]);
}]));
registerAuthorizationMatrix('apps-drive-grant-writes', contracts, { metadata: { experimental: { shared_drives: true } }, repoUrl: upstream.repoUrl });
