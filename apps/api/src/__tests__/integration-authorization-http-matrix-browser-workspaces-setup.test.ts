import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { accountMembers, configVersionPaths, configVolumes, creditAccounts, projectGitConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import * as archiveStore from '../config-releases/store';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import { config } from '../config';
// eslint-disable-next-line kortix-api/projects-surface -- Test-only guard: fail before setup if local Git provisioning is configured.
import { defaultManagedProviderId, getBackend } from '../projects/git-backends/registry';
import { db } from '../shared/db';
import { accountsView, deleteAccountRows, deleteProjectRows, projectsView } from '../workspaces/rows';
import { getWorkspace } from '../workspaces/store';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { insertIntoView } from './helpers/compat-views';
import { fakePlatinum } from './helpers/fake-config-volume';
import { seedAccount } from './helpers/integration-fixtures';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const volumes = fakePlatinum();
const archives = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
const original = { KORTIX_CONFIG_VOLUMES: config.KORTIX_CONFIG_VOLUMES, POSTHOG_PROJECT_KEY: config.POSTHOG_PROJECT_KEY };
const upstream = createLocalGitUpstream('matrix-workspace-setup', { 'kortix.yaml': 'kortix_version: 3\nagents: {}\n' });
const targetName = 'matrix-workspace-setup';
const targets: string[] = [];

beforeAll(async () => {
  // Use the real no-managed-Git provision branch. A configured Git backend is
  // a fixture error, never a reason to provision a remote repository.
  expect(await getBackend(defaultManagedProviderId()).isConfigured()).toBe(false);
  volumes.opensByName = true;
  volumes.install();
  config.KORTIX_CONFIG_VOLUMES = 'on';
  config.POSTHOG_PROJECT_KEY = '';
  const localAuth = new URL(config.SUPABASE_URL);
  expect(localAuth.protocol).toBe('http:');
  expect(['localhost', '127.0.0.1', '[::1]']).toContain(localAuth.hostname);
  const fixtureVolumes = new URL(config.PLATINUM_API_URL).origin;
  const fetchFixture = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const origin = new URL(input instanceof Request ? input.url : input).origin;
    if (origin !== localAuth.origin && origin !== fixtureVolumes) throw new Error('Workspace setup fixture refused an external request');
    return fetchFixture(input, init);
  }) as typeof fetch;
});

registerAuthorizationMatrix('workspaces-setup', {
  'workspaces.setup': async cell => {
    // Keep the source workspace live so its normal session credentials can
    // still authenticate. The separate target starts dormant and paid only
    // in the isolated database, with no external billing operation.
    const workspaceId = await seedAccount(targetName);
    targets.push(workspaceId);
    await db.insert(creditAccounts).values({ accountId: workspaceId, lifetimePurchased: '1' });
    // The target has no project-level role. Exercise its account admin in
    // the matrix's manager row rather than granting an extra project role.
    if (cell.role !== 'none') await insertIntoView(db, accountMembers, {
      accountId: workspaceId, userId: cell.userId,
      accountRole: cell.role === 'manager' ? 'admin' : cell.role,
    });
    expect(await getWorkspace(workspaceId)).toMatchObject({ lifecycle: 'dormant', projectId: null, accountId: workspaceId });
    const existing = volumes.volumes.size;
    const request = () => cell.request('workspaces.setup', { params: { workspaceId }, credential: cell.browserSession?.token });
    const response = await request();
    const allowed = cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager');
    expect(response.status, await response.clone().text()).toBe(allowed ? 201 : 403);
    if (allowed) {
      expect(await response.json()).toMatchObject({ workspace_id: workspaceId, project_id: workspaceId, seeded: true, repo_id: null });
    } else if (cell.sessionCaller) {
      expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'cross-workspace' });
      const sameWorkspace = await cell.request('workspaces.setup');
      expect(sameWorkspace.status).toBe(403);
      expect(await sameWorkspace.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'workspaces.setup' });
    } else if (cell.caller === 'person' && cell.role === 'member') {
      expect(await response.json()).toMatchObject({ error: 'Owner or admin role required' });
    }

    const [project] = await db.select({ accountId: projectsView.accountId, repoUrl: projectsView.repoUrl, status: projectsView.status })
      .from(projectsView).where(eq(projectsView.projectId, workspaceId));
    const [volume] = await db.select().from(configVolumes).where(eq(configVolumes.projectId, workspaceId));
    const paths = await db.select().from(configVersionPaths).where(eq(configVersionPaths.projectId, workspaceId));
    expect(await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, workspaceId))).toEqual([]);
    if (!allowed) {
      expect(project).toBeUndefined();
      expect(volume).toBeUndefined();
      expect(paths).toEqual([]);
      expect(volumes.volumes.size).toBe(existing);
      return;
    }
    expect(project).toEqual({ accountId: workspaceId, repoUrl: '', status: 'active' });
    expect(await getWorkspace(workspaceId)).toMatchObject({ lifecycle: 'active', projectId: workspaceId, accountId: workspaceId });
    if (!volume?.headVersionId) throw new Error('No persisted starter version');
    const versions = volumes.volumes.get(volume.volumeId);
    if (!versions) throw new Error('Stored volume does not exist in the fixture');
    const manifest = versions.get(volume.headVersionId)?.get('kortix.yaml');
    expect(typeof manifest === 'string' ? manifest : manifest && new TextDecoder().decode(manifest)).toEqual(expect.stringContaining(`name: "${targetName}-account"`));
    expect(paths).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'kortix.yaml', versionId: volume.headVersionId, authorKind: 'system', authorId: 'starter' })]));
    expect(volumes.volumes.size).toBe(existing + 1);
    const retry = await request();
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ code: 'workspace_setup_not_required' });
    expect(volumes.volumes.size).toBe(existing + 1);
    expect([...versions.keys()].at(-1)).toBe(volume.headVersionId);
  },
}, { browserAuth: true, repoUrl: upstream.repoUrl, metadata: { experimental: { config_volume: false } } });

afterAll(async () => {
  try {
    for (const id of targets) {
      await deleteProjectRows(eq(projectsView.projectId, id));
      await deleteAccountRows(eq(accountsView.accountId, id));
    }
  } finally {
    Object.assign(config, original);
    volumes.uninstall();
    archives.mockRestore();
    upstream.remove();
  }
});
