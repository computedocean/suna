import { afterAll, expect, mock, spyOn } from 'bun:test';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import * as archiveStore from '../config-releases/store';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
// eslint-disable-next-line kortix-api/projects-surface -- The descriptor never starts a runtime; approval resumes remain local.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const upstream = createLocalGitUpstream('matrix-session-config-release', { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
agents:
  fixture-agent:
    prompt: Maintain local release.
    tools: "*"
` });
const store = new MemoryConfigArchiveStore();
const archive = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(store);
afterAll(() => { archive.mockRestore(); upstream.remove(); });

registerAuthorizationMatrix('sessions-config-release', {
  'sessions.config_release.get': async cell => {
    const operation = 'sessions.config_release.get';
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
    // Internal descriptor RPC uses its handler's real read authority, not the
    // agent tool-policy gate; no Ask execution is claimed for this operation.
    const daemon = cell.sessionCaller && cell.caller !== 'my-kortix';
    const allowed = daemon || cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      const filesAllowed = cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager');
      expect(structuredClone(output)).toMatchObject({ format: 'config-release-v2', mode: 'follow-base', source_commit: upstream.tip(),
        reason: filesAllowed ? null : 'repository access withheld', agent_repoint: null, release_id: expect.stringMatching(/^[0-9a-f]{64}$/),
        compiled_governance_etag: expect.any(String), compiled_governance: expect.any(String) });
      if (!filesAllowed) expect(output).toMatchObject({ archive: null, files: null, config_tree_id: null });
      expect(JSON.parse(output.compiled_governance).agent).toHaveProperty(cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent');
    } else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    expect(await row()).toEqual(allowed && cell.sessionCaller
      ? before.map(saved => ({ ...saved, metadata: { ...saved.metadata, repository_access: false, workspace_mode: 'runtime' } }))
      : before);
  },
}, { repoUrl: upstream.repoUrl });
