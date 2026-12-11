/**
 * Integration test (real Postgres, git from a local upstream): a My Kortix
 * session gets a new box in a workspace that declares its own agents.
 *
 * My Kortix is the platform's agent. No manifest declares it. A path that
 * compiled it as a declared agent threw `Agent "mykortix" is not declared.`,
 * and the session failed for good. The open path (`allocateRuntimeOnOpen`)
 * built the box env without saying the agent is My Kortix, so every My Kortix
 * session whose box was gone failed when it was opened again.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { projectsView } = await import('../workspaces/rows');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { seedProject, seedSession, removeSeeded } = await import('./helpers/integration-fixtures');
const { buildSessionSandboxEnvVars } = await import('../projects/lib/session-sandbox-env-build');
const { sessionGovernance } = await import('../projects/lib/session-governance');
const { buildMyKortixConfig } = await import('../projects/lib/my-kortix-agent');

const upstream = createLocalGitUpstream('mykortix-box-env', {
  'kortix.yaml': `default_agent: worker
agents:
  worker:
    run: echo synthetic
`,
});

let seeded: Awaited<ReturnType<typeof seedProject>>;
let sessionId: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-mykortix-box-env');
  seeded = await seedProject('mykortix-box-env', { metadata: { experimental: { program_agents: true } } });
  await db.update(projects).set({ repoUrl: upstream.repoUrl }).where(eq(projects.projectId, seeded.project_id));
  sessionId = await seedSession(seeded, crypto.randomUUID());
});
afterAll(async () => {
  await removeSeeded([seeded]);
  upstream.remove();
});

const rowOf = async () => (await db.select().from(projectsView).where(eq(projectsView.projectId, seeded.project_id)))[0]!;

describe('a My Kortix session in a workspace with declared agents', () => {
  test('the box env builds when the caller does not say the agent is My Kortix (the reopen path)', async () => {
    const row = await rowOf();
    const env = await buildSessionSandboxEnvVars({
      accountId: row.accountId,
      projectId: row.projectId,
      sessionId,
      userId: crypto.randomUUID(),
      repoUrl: row.repoUrl,
      baseRef: row.defaultBranch,
      agentName: 'mykortix',
      defaultBranch: row.defaultBranch,
      manifestPath: row.manifestPath,
      projectMetadata: row.metadata,
      repositoryAccess: false,
    });
    expect(env.KORTIX_META_AGENT).toBe('1');
  });

  test('the box config is the platform My Kortix config, not a compile of the manifest', async () => {
    const row = await rowOf();
    const project = { projectId: row.projectId, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, gitAuthToken: null, metadata: row.metadata };
    const compiled = await sessionGovernance(project, { sessionId, agentName: 'mykortix', repositoryAccess: false }, row.defaultBranch);
    expect(compiled).toBe(buildMyKortixConfig());
  });

  test('a declared agent still compiles from the manifest', async () => {
    const row = await rowOf();
    const project = { projectId: row.projectId, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, gitAuthToken: null, metadata: row.metadata };
    const compiled = await sessionGovernance(project, { sessionId, agentName: 'worker', repositoryAccess: false }, row.defaultBranch);
    expect(JSON.parse(compiled!).agent.worker).toBeDefined();
  });

  test('an undeclared agent that is not My Kortix still fails closed', async () => {
    const row = await rowOf();
    const project = { projectId: row.projectId, repoUrl: row.repoUrl, defaultBranch: row.defaultBranch, manifestPath: row.manifestPath, gitAuthToken: null, metadata: row.metadata };
    await expect(sessionGovernance(project, { sessionId, agentName: 'ghost', repositoryAccess: false }, row.defaultBranch)).rejects.toThrow('Agent "ghost" is not declared.');
  });
});
