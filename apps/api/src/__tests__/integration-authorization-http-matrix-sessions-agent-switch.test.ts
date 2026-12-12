import { afterAll, expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
// eslint-disable-next-line kortix-api/projects-surface -- The stopped session has no remote box; approval wake-up never delivers.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const upstream = createLocalGitUpstream('matrix-session-agent-switch', { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
agents:
  fixture-agent:
    prompt: Maintain local switch.
    tools: "*"
` });
afterAll(() => upstream.remove());

registerAuthorizationMatrix('sessions-agent-switch', {
  'sessions.agent.set': async cell => {
    const operation = 'sessions.agent.set';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'previous-agent', status: 'stopped', visibility: 'project', metadata: { local_preserved: true } });
    else {
      await db.update(projectSessions).set({ agentName: 'previous-agent', metadata: { local_preserved: true } }).where(eq(projectSessions.sessionId, sessionId));
      // eslint-disable-next-line kortix-api/projects-surface -- Fixture uses the lifecycle owner's guarded stop transition, without provider IO.
      const { transitionSession } = await import('../projects/session-lifecycle/status-transitions');
      expect(await transitionSession('stop', sessionId)).toBe(true);
    }
    if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId,
      resourceType: 'agent', resourceId: 'fixture-agent', principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
    const row = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const before = await row();
    const response = await cell.request(operation, { params: { sessionId }, body: { agent_name: 'fixture-agent' } });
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
        expect(structuredClone(held)).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
        if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200,
          data: { agent_name: 'fixture-agent', previous_agent: 'previous-agent', applied_live: false } });
      }
    } else {
      allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) expect(output).toEqual({ agent_name: 'fixture-agent', previous_agent: 'previous-agent', applied_live: false,
        detail: 'The session starts with this agent next time.' });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    expect(await row()).toEqual(allowed
      ? before.map(saved => ({ ...saved, agentName: 'fixture-agent' }))
      : before);
  },
}, { repoUrl: upstream.repoUrl });
