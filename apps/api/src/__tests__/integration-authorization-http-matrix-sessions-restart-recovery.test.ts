import { afterAll, expect, spyOn } from 'bun:test';
import { projectSessions, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { PlatinumProvider } from '../platform/providers/platinum';
import { upsertResourceGrant } from '../iam/resource-grants';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Only the provider is synthetic. Authorization, recovery claims and the
// accepted same-identity transition execute against the isolated migrated DB.
// replica-local: these synthetic identities belong only to this isolated suite.
const peers = new Set<string>();
const calls: Array<{ externalId: string; method: string }> = [];
const status = spyOn(PlatinumProvider.prototype, 'getStatus').mockImplementation(async externalId => {
  if (!peers.has(externalId)) throw new Error('Only the seeded synthetic identity is allowed');
  calls.push({ externalId, method: 'status' });
  return 'removed';
});
const recover = spyOn(PlatinumProvider.prototype, 'recoverInPlace').mockImplementation(async externalId => {
  if (!peers.has(externalId)) throw new Error('Only the seeded synthetic identity is allowed');
  calls.push({ externalId, method: 'recover' });
  return 'recovering';
});
const create = spyOn(PlatinumProvider.prototype, 'create').mockImplementation(async () => { throw new Error('No computer may be created'); });
const start = spyOn(PlatinumProvider.prototype, 'start').mockImplementation(async () => { throw new Error('No computer may be started'); });
const stop = spyOn(PlatinumProvider.prototype, 'stop').mockImplementation(async () => { throw new Error('No computer may be stopped'); });
const exec = spyOn(PlatinumProvider.prototype, 'exec').mockImplementation(async () => { throw new Error('No external command may run'); });
const original = { KORTIX_URL: config.KORTIX_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
config.KORTIX_URL = 'https://api.synthetic.example';
config.PLATINUM_API_KEY = 'synthetic-restart-peer';
afterAll(() => { status.mockRestore(); recover.mockRestore(); create.mockRestore(); start.mockRestore(); stop.mockRestore(); exec.mockRestore(); Object.assign(config, original); });

registerAuthorizationMatrix('sessions-restart-recovery', {
  'sessions.restart': async cell => {
    const operation = 'sessions.restart';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    const externalId = `restart-local-${sessionId}`;
    const agent = cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent';
    let owner = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      owner = service.serviceAccountId;
    }
    if (!cell.sessionId) {
      await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId,
        createdBy: owner, agentName: agent, status: 'running', visibility: 'project', sandboxProvider: 'platinum', runtimeSessionId: `root-${sessionId}`, metadata: { synthetic: true } });
      await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: cell.accountId, projectId: cell.projectId,
        provider: 'platinum', status: 'active', externalId, metadata: { synthetic: true } });
    } else {
      await db.update(projectSessions).set({ agentName: agent, sandboxProvider: 'platinum', runtimeSessionId: `root-${sessionId}`, metadata: { synthetic: true } }).where(eq(projectSessions.sessionId, sessionId));
      await db.update(sessionSandboxes).set({ provider: 'platinum', externalId, metadata: { synthetic: true } }).where(eq(sessionSandboxes.sessionId, sessionId));
    }
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId, resourceType: 'agent',
      resourceId: agent, principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    peers.add(externalId);
    const rows = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    const before = await rows();
    const boxBefore = await boxes();
    const callCount = calls.length;
    const response = await cell.request(operation, { params: { sessionId } });
    const expected = { ok: true, session_id: sessionId, status: 'provisioning', reason: 'runtime_restoring_in_place' };
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(calls).toHaveLength(callCount);
      expect(await rows()).toEqual(before);
      expect(await boxes()).toEqual(boxBefore);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toEqual({ status: 202, data: expected });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(allowed ? 202 : 403);
      const output = await response.json();
      if (allowed) expect(output).toEqual(expected);
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    expect(calls.slice(callCount)).toEqual(allowed ? [{ externalId, method: 'status' }, { externalId, method: 'recover' }] : []);
    expect(create).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
    if (!allowed) {
      expect(await rows()).toEqual(before);
      expect(await boxes()).toEqual(boxBefore);
    } else {
      expect((await rows())[0]).toMatchObject({ createdBy: owner, status: 'provisioning', runtimeSessionId: `root-${sessionId}`, metadata: { synthetic: true } });
      const [box] = await boxes();
      expect(box).toMatchObject({ sandboxId: sessionId, externalId, status: 'provisioning', metadata: { synthetic: true,
        runtimeIdentityState: 'recovering', preservedExternalId: externalId, runtimeRecoveryAttempts: 1 } });
      expect(box?.metadata?.runtimeRecoveryLeaseId).toBeString();
      expect(box?.metadata?.runtimeRecoveryLeaseAt).toBeString();
      expect(box?.metadata?.runtimeRecoveryStartedAt).toBeString();
      expect(box?.metadata?.runtimeRecoveryLeaseExpiresAtMs).toBeNumber();
    }
  },
});
