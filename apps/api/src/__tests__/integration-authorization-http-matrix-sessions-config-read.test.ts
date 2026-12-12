import { afterAll, expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
// eslint-disable-next-line kortix-api/projects-surface -- Only approval wake-up is inert; freshness reads have no remote box.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const upstream = createLocalGitUpstream('matrix-session-config-read', { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
agents:
  fixture-agent:
    prompt: Maintain local freshness.
    tools: "*"
` });
afterAll(() => upstream.remove());

registerAuthorizationMatrix('sessions-config-read', {
  'sessions.config.get': async cell => {
    const operation = 'sessions.config.get';
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    let actor = cell.userId;
    if (cell.caller === 'service-account') {
      const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      if (!service) throw new Error('Missing local service account');
      actor = service.serviceAccountId;
    }
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, agentName: 'fixture-agent', status: 'stopped', visibility: 'project', metadata: { local_preserved: true } });
    else await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent',
      metadata: { local_preserved: true } }).where(eq(projectSessions.sessionId, sessionId));
    const row = () => db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const before = await row();
    const response = await cell.request(operation, { params: { sessionId } });
    const expected = { base_ref: 'main', running_etag: null, commit_sha: null, stale: null, sandbox_reachable: false,
      latest_etag: expect.stringMatching(/^[0-9a-f]{16}$/), managed_catalog: { ids: null, fallback_reason: null } };
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const held = await cell.held(id);
        expect(structuredClone(held)).toMatchObject(cell.decision === 'approve' ? { state: 'ok' } : { state: 'cancelled' });
        if (cell.decision === 'approve') expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200,
          data: { base_ref: 'main', running_etag: null, latest_etag: expected.latest_etag, sandbox_reachable: false, stale: null } });
      }
    } else {
      const allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) expect(output).toMatchObject(expected);
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    }
    expect(await row()).toEqual(before);
  },
}, { repoUrl: upstream.repoUrl });
