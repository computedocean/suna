import { afterAll, expect, spyOn } from 'bun:test';
import { connectorPolicies, connectors, projectGitConnections, projectGitCredentials, projectSessions, serviceAccounts } from '@kortix/db';
import * as managed from '../platform/services/managed-git-backend';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
// eslint-disable-next-line kortix-api/projects-surface -- Only provider I/O is inert; the actual handlers and persistence run.
import * as github from '../projects/github';
// eslint-disable-next-line kortix-api/projects-surface -- Inspect the encrypted synthetic credential written by the route.
import { decryptProjectSecret } from '../projects/secrets';
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the external Git provider transfer, not its authorization or DB cutover.
import * as copy from '../projects/lib/git-migration-copy';
// eslint-disable-next-line kortix-api/projects-surface -- Provider lookup substitute returns a valid writable destination.
import * as hosting from '../projects/git-hosting';
// eslint-disable-next-line kortix-api/projects-surface -- Collaborator invitation is the outward provider effect under test.
import { githubBackend } from '../projects/git-backends/github';
import * as prebuild from '../snapshots/template-prebuilds';
import * as delivery from '../projects/surface';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell as Cell } from './helpers/authorization-http-matrix';
import { allowAgentsToConfigureOthers } from './helpers/agent-boundary-rule';
// eslint-disable-next-line kortix-api/projects-surface -- The publication fan-out is an external daemon effect, not part of repository authorization.
import * as convergence from '../projects/lib/config-convergence-triggers';

const oldUrl = 'https://github.com/synthetic/source.git';
const backend = spyOn(managed, 'resolveGitBackend').mockReturnValue({ source: 'env', kind: 'pat', owner: 'synthetic', token: 'synthetic-managed-token' });
const destination = 'https://github.com/synthetic/fixture.git';
const migrated = 'https://gitlab.com/synthetic/fixture.git';
const repo: github.GitHubRepo = { id: 17, name: 'fixture', full_name: 'synthetic/fixture', private: true, html_url: destination.replace(/\.git$/, ''), clone_url: destination, ssh_url: 'git@github.com:synthetic/fixture.git', default_branch: 'main', description: null };
const lookup = spyOn(github, 'getRepo').mockImplementation(async input => { expect(input.owner).toBe('synthetic'); expect(input.repo).toBe('fixture'); return repo; });
const manifest = spyOn(github, 'getFileSha').mockImplementation(async input => { expect(input.path).toBe('kortix.yaml'); return 'a'.repeat(40); });
const writable = spyOn(hosting, 'gitHostingRepository').mockResolvedValue({ id: '17', name: 'fixture', full_name: 'synthetic/fixture', clone_url: migrated, default_branch: 'main', private: true, writable: true });
const transfer = spyOn(copy, 'copyMigrationRefs').mockResolvedValue(1);
const invite = spyOn(githubBackend, 'inviteCollaborator').mockImplementation(async (ref, username, scope) => { expect(ref.managed).toBe(true); expect(username).toBe('synthetic-collaborator'); expect(scope).toBe('read'); return { username, permission: 'pull', invitationUrl: 'https://github.com/synthetic/fixture/invitations/1', alreadyCollaborator: false }; });
const builds = spyOn(prebuild, 'kickProjectTemplatePrebuilds').mockImplementation(() => {});
const publish = spyOn(convergence, 'notifyBaseBranchMoved').mockImplementation(() => {});
// Running an approved call persists its resume command. This fixture does not
// deliver it to a cloud daemon, which would restart the stopped source session.
const resume = spyOn(delivery, 'drainSessionLifecycleQueue').mockResolvedValue({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 });
afterAll(() => { for (const mock of [lookup, manifest, writable, transfer, invite, builds, publish, backend, resume]) mock.mockRestore(); });

// replica-local: each synthetic workspace is prepared once in this process.
const prepared = new Set<string>();
const writer = (cell: Cell) => cell.caller !== 'service-account' && ['owner', 'manager'].includes(cell.role);
async function prepare(cell: Cell) {
  if (prepared.has(cell.projectId)) return;
  prepared.add(cell.projectId);
  await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: oldUrl, defaultBranch: 'main' });
  await db.insert(projectGitConnections).values({ projectId: cell.projectId, accountId: cell.accountId, provider: 'github', repoUrl: oldUrl, upstreamUrl: oldUrl, repoOwner: 'synthetic', repoName: 'fixture', managed: true, defaultBranch: 'main', authMethod: 'none', status: 'connected' });
  if (['named-agent', 'child', 'cron'].includes(cell.caller)) {
    const [agent] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!agent) throw new Error('No governed identity');
    const rows = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${agent.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = ${writer(cell) ? 'manager' : 'member'} and scope_type = 'project' returning assignment_id`);
    expect(rows).toHaveLength(1);
    invalidateIamCacheForUser(agent.id);
  }
  await allowAgentsToConfigureOthers(cell.projectId, cell.accountId);
  const [connector] = await db.select({ id: connectors.connectorId }).from(connectors).where(eq(connectors.projectId, cell.projectId));
  if (!connector) throw new Error('No Kortix connector');
  await db.insert(connectorPolicies).values(['git.collaborators.add', 'git.repository.replace'].map(id => ({ connectorId: connector.id, match: id, action: 'always_run' as const })));
}
const state = async (cell: Cell) => ({
  projects: await db.select().from(projectsView).where(eq(projectsView.projectId, cell.projectId)),
  connections: await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, cell.projectId)),
  credentials: await db.select().from(projectGitCredentials).where(eq(projectGitCredentials.projectId, cell.projectId)),
});
async function call(cell: Cell, id: string, input: NonNullable<Parameters<Cell['request']>[1]>, permitted: boolean, positive: () => Promise<void>) {
  const before = await state(cell);
  const effects = [lookup.mock.calls.length, transfer.mock.calls.length, invite.mock.calls.length];
  const unchanged = async () => { expect(await state(cell)).toEqual(before); expect([lookup.mock.calls.length, transfer.mock.calls.length, invite.mock.calls.length]).toEqual(effects); };
  const response = await cell.request(id, input);
  if (cell.sessionCaller && id === 'git.migrate') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: id });
    await unchanged();
  } else if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403); expect(await response.json()).toMatchObject({ code: 'policy_block', operation: id }); await unchanged();
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const execution = await cell.approvalId(response, id);
    await unchanged();
    expect((await cell.resolve(execution, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') return;
    await cell.runHeldCall(execution);
    const final = await cell.held(execution);
    if (cell.decision === 'deny') { expect(final).toMatchObject({ state: 'cancelled' }); await unchanged(); }
    else if (!permitted) { expect(final).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } }); await unchanged(); }
    else { expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } }); await positive(); }
  } else {
    expect(response.status, await response.clone().text()).toBe(permitted ? 200 : 403);
    if (permitted) { expect(await response.json()).toBeObject(); await positive(); } else await unchanged();
  }
}
registerAuthorizationMatrix('git-provider-writes', {
  'git.collaborators.add': async cell => {
    await prepare(cell);
    const before = invite.mock.calls.length;
    await call(cell, 'git.collaborators.add', { body: { github_username: 'synthetic-collaborator', permission: 'read' } }, writer(cell), async () => { expect(invite.mock.calls.length).toBe(before + 1); });
  },
  'git.repository.replace': async cell => {
    await prepare(cell);
    // Repository replacement requires quiescent sessions. Keep the token and
    // sandbox live; set the synthetic session lifecycle to stopped.
    // eslint-disable-next-line kortix-api/guarded-status -- Prepare the synthetic lifecycle prerequisite; this test does not execute stop orchestration.
    await db.update(projectSessions).set({ status: 'stopped' }).where(eq(projectSessions.projectId, cell.projectId));
    await call(cell, 'git.repository.replace', { body: { repo_url: destination, expected_repo_url: oldUrl, github_token: 'synthetic-repository-token' } }, writer(cell), async () => {
      const saved = await state(cell);
      expect(saved.projects[0]?.repoUrl).toBe(destination);
      expect(saved.connections[0]).toMatchObject({ repoUrl: destination, managed: false, authMethod: 'project_credential' });
      expect(saved.credentials).toHaveLength(1);
      const credential = saved.credentials[0];
      if (!credential) throw new Error('No persisted repository credential');
      expect(decryptProjectSecret(cell.projectId, credential.valueEnc)).toBe('synthetic-repository-token');
    });
  },
  'git.migrate': async cell => {
    await prepare(cell);
    // Reset the source after the replacement contract in the same cell.
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: oldUrl });
    await db.update(projectGitConnections).set({ repoUrl: oldUrl, upstreamUrl: oldUrl, managed: true, authMethod: 'none', credentialRef: null }).where(eq(projectGitConnections.projectId, cell.projectId));
    await db.delete(projectGitCredentials).where(eq(projectGitCredentials.projectId, cell.projectId));
    await call(cell, 'git.migrate', { body: { provider: 'gitlab', repo_url: migrated, expected_repo_url: oldUrl, token: 'synthetic-migration-token' } }, cell.caller === 'person' && cell.role === 'owner', async () => {
      const saved = await state(cell);
      expect(saved.projects[0]?.repoUrl).toBe(migrated);
      expect(saved.connections[0]).toMatchObject({ repoUrl: migrated, provider: 'gitlab', managed: false, authMethod: 'project_credential' });
      expect(saved.credentials).toHaveLength(1);
      const credential = saved.credentials[0];
      if (!credential) throw new Error('No persisted migration credential');
      expect(decryptProjectSecret(cell.projectId, credential.valueEnc)).toBe('synthetic-migration-token');
    });
  },
}, { repoUrl: oldUrl });
