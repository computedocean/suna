import { afterAll, expect, mock } from 'bun:test';
import { projectSessions, sessionSandboxes, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
// eslint-disable-next-line kortix-api/projects-surface -- Approved resize persists its size without starting a runtime.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const upstream = createLocalGitUpstream('matrix-session-resize', { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
project:
  name: local-resize
agents:
  fixture-agent:
    prompt: Maintain synthetic resize.
    tools: "*"
` });
afterAll(() => upstream.remove());

registerAuthorizationMatrix('sessions-resize', {
  'sessions.resize': async cell => {
    const operation = 'sessions.resize';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'fixture-agent', status: 'stopped', visibility: 'project', metadata: { local_preserved: true } });
    else await db.update(projectSessions).set({ agentName: 'fixture-agent', metadata: { local_preserved: true } }).where(eq(projectSessions.sessionId, sessionId));
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId,
      resourceType: 'agent', resourceId: 'fixture-agent', principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    const row = async () => (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0];
    const boxes = () => db.select().from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, sessionId));
    const before = await row();
    const boxesBefore = await boxes();
    const input = { params: { sessionId }, body: { cpu: 3, memory: 5, disk: 24 } };
    const expected = { size: { cpu: 3, memoryGb: 5, diskGb: 24 }, restarted: false };
    const response = await cell.request(operation, input);
    let allowed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await row()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        allowed = cell.decision === 'approve';
        const held = await cell.held(id);
        expect(held).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) expect(output).toEqual(expected);
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    if (allowed) {
      expect(await row()).toMatchObject({ metadata: { local_preserved: true, size: expected.size } });
      if (cell.sessionCaller) expect(await boxes()).toEqual([expect.objectContaining({ sandboxId: boxesBefore[0]?.sandboxId,
        externalId: null, status: 'active', metadata: expect.objectContaining({ size: expected.size }) })]);
      else expect(await boxes()).toEqual([]);
    } else {
      expect(await row()).toEqual(before);
      expect(await boxes()).toEqual(boxesBefore);
    }
  },
}, { repoUrl: upstream.repoUrl });
