/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * a session's view release in view mode (Drive-style Access Plan A5.1,
 * PR7a, config-releases/view.ts): `path_access` on and the workspace seeded.
 *
 * One workspace served from its config volume, `path_access` on and seeded
 * (the `path_access_seed` marker PR6b writes): a seeded agent reads only its
 * config grants, stored by hand as a share would store them (the parity
 * suite's `kortix.object_policies` row for `config`), and only where IAM
 * lets it read files (`workspace.file.read`). Two agents, both with it:
 * - `alpha`: a file grant on `/Config/prompts/plan.md`; its own skill
 *   `research`.
 * - `beta`: read on `/Config`; its own skill `vault`.
 *
 * Proven: each session's release is its view (its use set plus what it
 * reads); a lowered grant moves the tree id; a file the view hides is absent
 * from the archive, the descriptor's `files` and the compiled config (the
 * release's and the box env's); the archive route serves a box only its own
 * view's tree (403 across views, 404 for a person); the descriptor route
 * refuses a person; a flag-on session gets no published head; any change
 * of a session's agent is refused (`default` both ways); a narrowed view
 * loses the clone at the next Git request; the manifest issues of a view
 * name no other agent; a session with no view keeps the workspace's runtime
 * parts and no agent's; the owner of a workspace with no agents reads by
 * `project.file.read`; a root in a folder (`config/kortix.yaml`) opens no
 * `config/skills/**` file to an agent without read on `/Skills`; a view
 * holds no config file the raw read route refuses the same agent session
 * (an agent IAM refuses the files keeps `/Agents` alone, Q3), and a clone
 * needs read on `/Project`; and with the flag off, or on but unseeded, the
 * release ids are the ones of today.
 * Every id, name and file is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const helper = await import('./helpers/config-release-volume');
const { V, fake, store, workspace, archiveMembers, desired } = helper;
helper.useVolumeReleaseFixture('integration-config-release-view');
const { eq, inArray, sql } = await import('drizzle-orm');
const { accountMembers, configVolumes, projectMembers, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { insertIntoView } = await import('./helpers/compat-views');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const commits = await import('../projects/git/commits');
const { buildConfigRelease, CONFIG_RELEASE_FORMAT_V3, __clearConfigReleaseCachesForTests } = await import('../config-releases/builder');
const { resolveDesiredRelease } = await import('../config-releases/desired');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { servedConfigVolumeHead } = await import('../projects/lib/config-volume-head');
const { MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { viewAgentSwitchRefusal, loadConfigView, sessionViewsKey, viewOf, viewReaderAt, viewReadsWholeConfig } = await import('../config-releases/view');
const pathAccessModule = await import('../iam/path-access');
const { authorizeGitProxy, __resetGitProxyAuthzMemoForTests } = await import('../projects/lib/git');
const { agentConfigEtag, manifestPiPackages, manifestWorkspaceSetup, resolveSelectedAgentConfigForSession } = await import('../projects/lib/compile-agent-config');
const { sessionGovernance } = await import('../projects/lib/session-governance');
const { configReleaseEnvForSession } = await import('../config-releases/publish');
const { configArchiveKey } = await import('../config-releases/store');
const rosterModule = await import('../projects/agents/parse');
const { loadProjectAgents } = rosterModule;
const { resolveAgentGrant } = await import('../projects/agents');
const { repositoryAccessDecidedByView, repositoryAccessFor } = await import('../projects/lib/session-repository-access');
const { sessionWorkspaceAllowsRepositoryAccess, SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE } = await import('../projects/lib/session-workspace-access');
const { pushSessionAgentConfigToSandbox, sessionPushGovernance } = await import('../projects/lib/sandbox-session-push');
const { buildSessionSandboxEnvVars } = await import('../projects/lib/session-sandbox-env-build');
const { latestAgentConfigEtag, reloadDetail } = await import('../projects/lib/session-reload');

/** Both agents may read files (`workspace.file.read`): their grants decide what they read (an agent without it: the parity suite below). */
const MANIFEST = `default_agent: alpha
skills:
  research: skills/research
  vault: skills/vault
agents:
  alpha:
    primary: true
    description: Alpha agent.
    prompt: You are alpha.
    kortix_permissions: [workspace.gitops.read, workspace.file.read]
    skills: [research]
  beta:
    description: Beta agent.
    prompt: You are beta, BETA-PROMPT-MARKER.
    kortix_permissions: [workspace.gitops.read, workspace.file.read]
    skills: [vault]
`;
const VERSION = {
  'kortix.yaml': MANIFEST,
  'AGENTS.md': '# Rules\n',
  'skills/research/SKILL.md': '---\nname: research\ndescription: Research.\n---\nResearch.\n',
  'skills/vault/SKILL.md': '---\nname: vault\ndescription: Vault.\n---\nVAULT-MARKER\n',
  'prompts/plan.md': 'The plan.\n',
  'prompts/private.md': 'PRIVATE-MARKER\n',
};
/** The seed marker PR6b writes once it stored each agent's live rule as grants. */
const SEEDED = { path_access_seed: { version: V(1), at: '2026-12-10T00:00:00.000Z' } };
const ON = { experimental: { config_volume: true, path_access: true }, ...SEEDED };
const UNSEEDED = { experimental: { config_volume: true, path_access: true } };
const OFF = { experimental: { config_volume: true, path_access: false } };
const ALPHA_FILES = ['AGENTS.md', 'prompts/plan.md', 'skills/research/SKILL.md'];
const BETA_FILES = ['AGENTS.md', 'kortix.yaml', 'prompts/plan.md', 'prompts/private.md', 'skills/vault/SKILL.md'];
/** Runtime parts: a default environment, an agent's own environment and pi package, required secrets; a default agent that is off. */
const RUNTIME_VERSION = {
  'kortix.yaml': `default_agent: beta
default_environment: shared
environments:
  shared:
    setup: [echo SHARED-SETUP]
  alpha-env:
    setup: [echo ALPHA-SETUP]
env:
  required: [SHARED_TOKEN]
extensions:
  alpha-pack:
    pi: npm:@example/alpha-pack@1.0.0
agents:
  alpha:
    description: Alpha agent.
    prompt: You are alpha.
    environment: alpha-env
    extensions: [alpha-pack]
    kortix_permissions: [workspace.gitops.read]
  beta:
    enabled: false
    description: Beta agent.
    prompt: You are beta.
`,
  'AGENTS.md': '# Rules\n',
};
/**
 * A roster no one can read: an agent whose name is no valid name does not parse (`extractAgents`). The runtime keeps
 * `alpha` on, with `workspace.gitops.read`: outside view mode its session may clone.
 */
const UNREADABLE_ROSTER_VERSION = {
  'kortix.yaml': `default_agent: alpha
agents:
  alpha:
    description: Alpha agent.
    prompt: You are alpha.
    kortix_permissions: [workspace.gitops.read]
  Broken_Agent:
    description: An agent with no valid name.
    prompt: You are broken.
`,
  'AGENTS.md': '# Rules\n',
};
/**
 * A readable roster whose manifest has an error of another agent. A session stored on a runtime built-in the roster
 * keeps (`compaction`) gets its view; its compile fails, and the error quotes every manifest error, that one included.
 */
const OTHER_AGENT_ERROR_VERSION = {
  'kortix.yaml': `default_agent: alpha
agents:
  alpha:
    description: Alpha agent.
    prompt: You are alpha.
  secret-billing:
    description: Billing agent.
    prompt: You are billing.
    model: 42
`,
  'AGENTS.md': '# Rules\n',
};
const NEUTRAL = "compiled governance failed: this session's view of the config did not compile; the server log names the cause";
/** A root manifest in a folder (#14151): its skills are beside it, in `config/skills/`. */
const NESTED_ROOT = 'config/kortix.yaml';
const NESTED_VERSION = {
  'config/kortix.yaml': `default_agent: alpha
skills:
  research: config/skills/research
  vault: config/skills/vault
agents:
  alpha:
    primary: true
    description: Alpha agent.
    prompt: You are alpha.
    kortix_permissions: [workspace.file.read]
    skills: [research]
  beta:
    description: Beta agent.
    prompt: You are beta.
    kortix_permissions: [workspace.file.read]
    skills: [vault]
`,
  'AGENTS.md': '# Rules\n',
  'config/skills/research/SKILL.md': '---\nname: research\ndescription: Research.\n---\nRESEARCH-MARKER\n',
  'config/skills/vault/SKILL.md': '---\nname: vault\ndescription: Vault.\n---\nVault.\n',
  'config/prompts/plan.md': 'The plan.\n',
  // Workspace content: no config grant opens it (it is in /Project).
  'memory/notes.md': 'MEMORY-MARKER\n',
};
/** A workspace that declares no agents: its sessions get their owner's view (`view:*`). */
const NO_AGENTS_VERSION = {
  'kortix.yaml': 'skills:\n  research: skills/research\n  vault: skills/vault\nenv:\n  required: [SHARED_TOKEN]\n',
  'AGENTS.md': '# Rules\n',
  'skills/research/SKILL.md': '---\nname: research\ndescription: Research.\n---\nResearch.\n',
  'skills/vault/SKILL.md': '---\nname: vault\ndescription: Vault.\n---\nVAULT-MARKER\n',
  'prompts/plan.md': 'The plan.\n',
};

const saved = { pathAccess: config.KORTIX_PATH_ACCESS };
beforeAll(async () => {
  config.KORTIX_PATH_ACCESS = '';
  // The config object type, as the migration that lets a share write config grants will add it.
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
});
afterAll(() => {
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
});

type W = Awaited<ReturnType<typeof setUp>>;

/**
 * A workspace with `metadata` as given, two agent service accounts, a person, and one running session per agent
 * (and one bound to `default`). `projectRole`: the person's role; a `manager` reads the workspace files and may run
 * every agent. `files`: the config volume's version 1.
 */
async function setUp(label: string, metadata: Record<string, unknown>, projectRole: 'member' | 'manager' = 'member', files: Record<string, string> = VERSION) {
  const w = await workspace(label, true, { [V(1)]: files });
  await db.update(projects).set({ metadata }).where(eq(projects.projectId, w.projectId));
  const project = { ...w.project, metadata };
  const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, w.projectId));
  const accountId = row!.accountId;
  const person = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${person}::uuid, ${`view-${person.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: person, accountId, accountRole: 'member' as const, isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId: w.projectId, userId: person, projectRole }]);
  const sa = {
    alpha: await ensureAgentServiceAccount({ accountId, projectId: w.projectId, agentName: 'alpha' }),
    beta: await ensureAgentServiceAccount({ accountId, projectId: w.projectId, agentName: 'beta' }),
  };
  const session = async (agent: 'alpha' | 'beta' | 'default') => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({
      sessionId,
      accountId,
      projectId: w.projectId,
      branchName: sessionId,
      agentName: agent,
      createdBy: person,
      status: 'running',
      metadata: { repository_access: true },
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId: w.projectId, externalId: `ext-${sessionId}`, status: 'active' });
    const token = (await createAccountToken({ accountId, userId: person, projectId: w.projectId, name: `view-${agent}`, agentGrant: null as never, sessionId })).secretKey;
    return { sessionId, token };
  };
  const personToken = (await createAccountToken({ accountId, userId: person, name: 'view-person', agentGrant: null as never })).secretKey;
  clearAuthorizeCaches();
  return { ...w, project, accountId, person, sa, personToken, alpha: await session('alpha'), beta: await session('beta'), byDefault: await session('default') };
}

/** Store one config grant, as a share would. */
async function grant(w: W, saId: string, path: string, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, 'service_account', ${saId}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

async function dropGrants(w: W, saId: string) {
  await db.execute(sql`delete from kortix.role_assignments where scope_id = ${w.projectId} and object_type = 'config' and principal_id = ${saId}`);
}

type DesiredInput = Parameters<typeof resolveDesiredRelease>[0];

/** The desired release as the descriptor route resolves it, with the view loader and this suite's store. */
function viewDesired(w: W, agent: string, repositoryAccess = true, extra: Partial<DesiredInput> = {}) {
  return resolveDesiredRelease(
    {
      project: w.project,
      baseRef: 'main',
      sessionAgent: agent,
      sessionOwner: w.person,
      repositoryAccess,
      format: CONFIG_RELEASE_FORMAT_V3,
      recordAssignment: false,
      ...extra,
    },
    {
      ledger: new MemoryConfigReleaseLedger(),
      build: (p, commit, variant, options) => buildConfigRelease(p, commit, variant, { ...options, store }),
      resolveBase: commits.resolveCommitSha,
      readBase: commits.readMirrorCommitSha,
      checkBase: commits.resolveCommitSha,
      loadRoster: loadAgentRosterAtCommit,
      volumeHead: servedConfigVolumeHead,
      loadView: loadConfigView,
    },
  );
}

const paths = (files: ReadonlyArray<readonly [string, string, string]> | null | undefined) => (files ?? []).map(([path]) => path);
const archiveOf = (projectId: string, treeId: string) => store.objects.get(configArchiveKey(projectId, treeId)) ?? null;
const getArchive = (w: W, treeId: string, token: string, query = '') =>
  app.request(`/v1/projects/${w.projectId}/config-archives/${treeId}?version=${V(1)}${query}`, { headers: { Authorization: `Bearer ${token}` } });
const postDescriptor = (w: W, sessionId: string, token: string) =>
  app.request(`/v1/projects/${w.projectId}/sessions/${sessionId}/config-release`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ accept: ['config-release-v3'] }),
  });

describe('path_access on, seeded: each session gets its own view', () => {
  let w: W;
  beforeAll(async () => {
    w = await setUp('crv-on', ON);
    await grant(w, w.sa.alpha, '/Config/prompts/plan.md', 'read');
    await grant(w, w.sa.beta, '/Config', 'read');
  });

  test("two agents that may read files: each release is the agent's use set plus what its grants open; a hidden file is in no archive, `files` or compiled config", async () => {
    const alpha = await viewDesired(w, 'alpha');
    const beta = await viewDesired(w, 'beta');
    expect([alpha.variant, beta.variant]).toEqual(['view:alpha', 'view:beta']);
    expect(alpha.view?.principal).toBe('agent:alpha');
    expect(paths(alpha.descriptor.files)).toEqual(ALPHA_FILES);
    expect(paths(beta.descriptor.files)).toEqual(BETA_FILES);
    expect(alpha.descriptor.config_tree_id).not.toBe(beta.descriptor.config_tree_id);
    expect(alpha.descriptor.source_version).toBe(V(1));

    const members = await archiveMembers(archiveOf(w.projectId, alpha.descriptor.config_tree_id!)!);
    expect([...members.keys()].sort()).toEqual(ALPHA_FILES);
    const governance = alpha.descriptor.compiled_governance!;
    expect(JSON.parse(governance).skills).toEqual({ research: 'skills/research' });
    for (const hidden of ['prompts/private.md', 'PRIVATE-MARKER', 'vault', 'VAULT-MARKER', 'BETA-PROMPT-MARKER']) {
      expect(JSON.stringify(alpha.descriptor)).not.toContain(hidden);
    }
    // U ships though the agent reads none of it (OQ1): `alpha` holds no grant on /Skills or on AGENTS.md.
    expect(members.has('skills/research/SKILL.md')).toBe(true);
    expect(members.has('AGENTS.md')).toBe(true);
  });

  test('a session without repository access gets the same view (trap T30: no longer its exact agent files)', async () => {
    const withRepo = await viewDesired(w, 'alpha', true);
    const without = await viewDesired(w, 'alpha', false);
    expect(without.variant).toBe('view:alpha');
    expect(paths(without.descriptor.files)).toEqual(ALPHA_FILES);
    expect(without.descriptor.release_id).toBe(withRepo.descriptor.release_id);
  });

  test('a lowered grant gives a different tree id at the same version, and the release caches do not serve the old view', async () => {
    const before = await viewDesired(w, 'beta');
    await dropGrants(w, w.sa.beta);
    await grant(w, w.sa.beta, '/Config/prompts', 'read');
    const after = await viewDesired(w, 'beta');
    expect(after.view!.key).not.toBe(before.view!.key);
    expect(paths(after.descriptor.files)).toEqual(['AGENTS.md', 'prompts/plan.md', 'prompts/private.md', 'skills/vault/SKILL.md']);
    expect(after.descriptor.config_tree_id).not.toBe(before.descriptor.config_tree_id);
    expect(after.descriptor.release_id).not.toBe(before.descriptor.release_id);
    expect(after.descriptor.source_version).toBe(before.descriptor.source_version);
    // Back to read on /Config: the first view, the first tree.
    await dropGrants(w, w.sa.beta);
    await grant(w, w.sa.beta, '/Config', 'read');
    expect((await viewDesired(w, 'beta')).descriptor.config_tree_id).toBe(before.descriptor.config_tree_id);
  });

  test("the box env carries the release's compiled config: one helper, equal bytes and etag (gap G1)", async () => {
    const alpha = await viewDesired(w, 'alpha');
    const env = await sessionGovernance(w.project, { sessionId: w.alpha.sessionId, agentName: 'alpha', repositoryAccess: true }, V(1));
    expect(agentConfigEtag(env)).toBe(alpha.descriptor.compiled_governance_etag);
    expect(env).not.toContain('BETA-PROMPT-MARKER');
    expect(env).not.toContain('vault');
  });

  test('a flag-on session gets no published head: the box asks the descriptor route (gap G2)', async () => {
    let scheduled = 0;
    const env = await configReleaseEnvForSession(
      { projectId: w.projectId, ref: 'main', agentName: 'alpha', tip: V(1), projectMetadata: ON },
      { store: () => store, ledger: new MemoryConfigReleaseLedger(), now: () => new Date(), schedule: () => void scheduled++ },
    );
    expect([env, scheduled]).toEqual([null, 0]);
  });

  test("the archive route: a box gets its own view's tree, 403 for another view's, 404 for a person", async () => {
    const alpha = (await viewDesired(w, 'alpha')).descriptor.config_tree_id!;
    const beta = (await viewDesired(w, 'beta')).descriptor.config_tree_id!;
    const own = await getArchive(w, alpha, w.alpha.token);
    expect(own.status).toBe(200);
    expect([...(await archiveMembers(Buffer.from(await own.arrayBuffer()))).keys()].sort()).toEqual(ALPHA_FILES);
    for (const [tree, query] of [
      [beta, ''],
      [alpha, '&agent=alpha'],
      [beta, '&agent=beta'],
    ] as const) {
      const res = await getArchive(w, tree, w.alpha.token, query);
      expect([res.status, await res.json()]).toEqual([403, { error: "not this session's view" }]);
    }
    expect((await getArchive(w, beta, w.beta.token)).status).toBe(200);
    const asPerson = await getArchive(w, alpha, w.personToken);
    expect([asPerson.status, await asPerson.json()]).toEqual([404, { error: 'Not found' }]);
  });

  test("the descriptor route answers the session's own sandbox its view, and refuses a person", async () => {
    const res = await postDescriptor(w, w.alpha.sessionId, w.alpha.token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: Array<[string, string, string]>; source_version: string };
    expect(paths(body.files)).toEqual(ALPHA_FILES);
    expect(JSON.stringify(body)).not.toContain('PRIVATE-MARKER');
    expect(JSON.stringify(body)).not.toContain('BETA-PROMPT-MARKER');
    const asPerson = await postDescriptor(w, w.alpha.sessionId, w.personToken);
    expect(asPerson.status).toBe(403);
    expect(((await asPerson.json()) as { error: string }).error).toContain('GET /config');
  });

  test('a prompt that switches agent is refused (OQ2); a clone needs the whole config tree (OQ3)', async () => {
    expect(await viewAgentSwitchRefusal(w.project, 'alpha', 'beta', 'turn')).toMatchObject({ code: 'agent_switch_needs_new_session' });
    // A `default`-bound session that names a concrete agent changes agent; `default` asks for its own.
    expect(await viewAgentSwitchRefusal(w.project, 'default', 'alpha', 'turn')).toMatchObject({ code: 'agent_switch_needs_new_session' });
    expect(await viewAgentSwitchRefusal(w.project, 'alpha', 'default', 'turn')).toBeNull();
    expect(await viewAgentSwitchRefusal(w.project, 'alpha', 'alpha', 'turn')).toBeNull();
    const alpha = (await loadConfigView(w.project, 'view:alpha', w.person))!;
    expect(viewReadsWholeConfig(alpha, 'kortix.yaml')).toBe(false);
    await grant(w, w.sa.alpha, '/Agents', 'read');
    await grant(w, w.sa.alpha, '/Skills', 'read');
    await grant(w, w.sa.alpha, '/Config', 'read');
    expect(viewReadsWholeConfig((await loadConfigView(w.project, 'view:alpha', w.person))!, 'kortix.yaml')).toBe(true);
  });
});

const jsonRequest = (method: string, path: string, token: string, body: unknown) =>
  app.request(path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const storedAgent = async (sessionId: string) =>
  (await db.select({ agentName: projectSessions.agentName }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.agentName;

describe("path_access on: a session keeps its agent (OQ2); the clone (OQ3); the push and the reload carry the release's config (G1)", () => {
  let w: W;
  /** Re-point and owner-check spies: a call is a session moved onto another agent. */
  const spies = () => {
    const calls = { persisted: 0, asked: 0 };
    return {
      calls,
      extra: {
        ownerMayUseAgent: async () => (calls.asked++, true),
        persistRepoint: async () => (calls.persisted++, true),
      } satisfies Partial<DesiredInput>,
    };
  };
  beforeAll(async () => {
    // A manager: the person may read the files (the launcher half of repository access) and run both agents.
    w = await setUp('crv-sites', ON, 'manager');
    for (const root of ['/Agents', '/Skills', '/Config']) await grant(w, w.sa.alpha, root, 'read');
    await grant(w, w.sa.beta, '/Config', 'read');
  });

  test('PUT …/sessions/:id/agent → 409 agent_switch_needs_new_session for any change, `default` both ways; the stored agent stays', async () => {
    const put = (sessionId: string, agentName: string) =>
      jsonRequest('PUT', `/v1/workspaces/${w.projectId}/sessions/${sessionId}/agent`, w.personToken, { agent_name: agentName });
    for (const [session, to, stays] of [
      [w.alpha.sessionId, 'beta', 'alpha'],
      [w.alpha.sessionId, 'default', 'alpha'],
      [w.byDefault.sessionId, 'alpha', 'default'],
    ] as const) {
      const res = await put(session, to);
      expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([409, 'agent_switch_needs_new_session']);
      expect(await storedAgent(session)).toBe(stays);
    }
  });

  test('a turn start through the sandbox proxy that names another agent → 409 (every prompt delivery passes it)', async () => {
    const prompt = (agent: string) =>
      jsonRequest('POST', `/v1/p/ext-${w.alpha.sessionId}/8000/kortix/runtime/sessions/rt-view/prompt`, w.alpha.token, { agent, parts: [{ type: 'text', text: 'Hello.' }] });
    const res = await prompt('beta');
    expect(res.status).toBe(409);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ code: 'agent_switch_needs_new_session', requested_agent: 'beta' });
    expect(await storedAgent(w.alpha.sessionId)).toBe('alpha');
  });

  test('the descriptor re-points no session whose agent the manifest dropped, and a `default` binding follows no default', async () => {
    const dropped = spies();
    const gone = await viewDesired(w, 'gamma', true, dropped.extra);
    // The view may not read the default agent's file: the re-point names no target.
    expect([gone.variant, gone.descriptor.agent_repoint?.applied, gone.descriptor.agent_repoint?.to]).toEqual(['none', false, null]);
    expect(gone.descriptor.agent_repoint?.reason).toContain('Start a new session');
    expect(gone.descriptor.agent_repoint?.reason).toContain('"gamma"');
    expect(gone.descriptor.agent_repoint?.reason).not.toContain('alpha');
    expect(dropped.calls).toEqual({ persisted: 0, asked: 0 });
    // `default` resolves to the project default (`alpha`) with the flag off; with it on, to no agent's view.
    const bound = await viewDesired(w, 'default');
    expect([bound.variant, bound.view]).toEqual(['none', null]);
  });

  test('session create: repository access (the clone) only for an agent that reads the whole config tree (OQ3)', async () => {
    const loadedAgents = await loadProjectAgents(w.project, { rethrowReadErrors: true });
    const decide = (agentName: string, flagRule = true) =>
      repositoryAccessFor({
        agentName,
        loadedAgents,
        launcher: { kind: 'person', userId: w.person },
        accountId: w.accountId,
        projectId: w.projectId,
        ...(flagRule ? { project: { projectId: w.projectId, manifestPath: w.project.manifestPath, metadata: ON } } : {}),
      });
    // `alpha` reads /Agents, /Skills and /Config; `beta` reads /Config alone.
    expect(await decide('alpha')).toBe(true);
    expect(await decide('beta')).toBe(false);
    // A session bound to `default` gets no view (`none`, `viewSessionAgent`), though the default (`alpha`) reads it
    // all: no clone. With the flag off it follows the default's rule.
    expect([(await viewDesired(w, 'default')).variant, await decide('default'), await decide('default', false)]).toEqual(['none', false, true]);
    // The rule as with the flag off: the agent's `workspace.gitops.read` and the person's file read.
    expect(await decide('beta', false)).toBe(true);
    // The clone gate (the git proxy and the repository routes) decides a stored `false` again by the same rule.
    const sessions = [w.alpha.sessionId, w.beta.sessionId];
    await db.update(projectSessions).set({ metadata: { repository_access: false } }).where(inArray(projectSessions.sessionId, sessions));
    const gate = (sessionId: string) => sessionWorkspaceAllowsRepositoryAccess({ sessionId, accountId: w.accountId, projectId: w.projectId });
    expect([await gate(w.alpha.sessionId), await gate(w.beta.sessionId)]).toEqual([true, false]);
    const stored = await db.select({ sessionId: projectSessions.sessionId, metadata: projectSessions.metadata }).from(projectSessions).where(inArray(projectSessions.sessionId, sessions));
    const access = Object.fromEntries(stored.map((row) => [row.sessionId, (row.metadata as { repository_access?: unknown }).repository_access]));
    expect([access[w.alpha.sessionId], access[w.beta.sessionId]]).toEqual([true, false]);
  });

  test("the push and the reload carry the release's compiled config: one etag per view (gap G1)", async () => {
    for (const [agent, session] of [['alpha', w.alpha], ['beta', w.beta]] as const) {
      const release = (await viewDesired(w, agent)).descriptor.compiled_governance_etag;
      const pushed = await sessionPushGovernance({
        projectId: w.projectId,
        sessionId: session.sessionId,
        repoUrl: w.project.repoUrl,
        defaultBranch: w.project.defaultBranch,
        manifestPath: w.project.manifestPath,
        baseRef: 'main',
        projectMetadata: ON,
      });
      const reloaded = await latestAgentConfigEtag({ projectId: w.projectId, accountId: w.accountId, sessionId: session.sessionId, baseRef: 'main' });
      expect([agentConfigEtag(pushed), reloaded]).toEqual([release, release]);
    }
    const [alpha, beta] = await Promise.all([viewDesired(w, 'alpha'), viewDesired(w, 'beta')]);
    expect(alpha.descriptor.compiled_governance_etag).not.toBe(beta.descriptor.compiled_governance_etag);
  });

  test('a re-decision that fails in view mode fails closed for that request: 403, nothing stored; the next good read restores access (OQ3)', async () => {
    const metadataOf = async (sessionId: string) =>
      (await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.metadata;
    const fresh = () => (__resetGitProxyAuthzMemoForTests(), clearAuthorizeCaches());
    const git = () => authorizeGitProxy(w.alpha.token, w.projectId, 'read');
    const gate = () => sessionWorkspaceAllowsRepositoryAccess({ sessionId: w.alpha.sessionId, accountId: w.accountId, projectId: w.projectId });
    const STORED = { repository_access: true, repository_access_view: true };
    await db.update(projectSessions).set({ metadata: STORED }).where(eq(projectSessions.sessionId, w.alpha.sessionId));
    fresh();
    expect([(await git()).ok, await gate()]).toEqual([true, true]);
    // The roster read throws (a synthetic fault): the Git proxy and a repository route refuse; the stored value stays.
    const roster = spyOn(rosterModule, 'loadProjectAgents').mockImplementation(async () => {
      throw new Error('synthetic roster read fault');
    });
    try {
      fresh();
      const refused = await git();
      expect([refused.ok, refused.ok ? null : refused.status, refused.ok ? null : refused.message.startsWith(SESSION_REPOSITORY_ACCESS_DENIED_MESSAGE)]).toEqual([false, 403, true]);
      expect(await gate()).toBe(false);
      expect(roster).toHaveBeenCalled();
    } finally {
      roster.mockRestore();
    }
    expect(await metadataOf(w.alpha.sessionId)).toEqual(STORED);
    // The fault clears: the next request is let through again.
    fresh();
    expect([(await git()).ok, await gate()]).toEqual([true, true]);
    expect(await metadataOf(w.alpha.sessionId)).toEqual(STORED);
  });

  test('a narrowed view loses the clone: the next Git request is refused, and a repository route refuses a session view mode decided (OQ3)', async () => {
    const access = async (sessionId: string) =>
      ((await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.metadata ?? {}) as Record<string, unknown>;
    const fresh = () => (__resetGitProxyAuthzMemoForTests(), clearAuthorizeCaches());
    await db.update(projectSessions).set({ metadata: { repository_access: true } }).where(eq(projectSessions.sessionId, w.alpha.sessionId));
    fresh();
    expect((await authorizeGitProxy(w.alpha.token, w.projectId, 'read')).ok).toBe(true);
    // A share narrows `alpha`: no read on /Skills. No manifest moved.
    await db.execute(sql`
      delete from kortix.role_assignments
       where scope_id = ${w.projectId} and object_type = 'config' and principal_id = ${w.sa.alpha} and object_id = '/Skills'`);
    fresh();
    const refused = await authorizeGitProxy(w.alpha.token, w.projectId, 'read');
    expect([refused.ok, refused.ok ? null : refused.status]).toEqual([false, 403]);
    expect(await access(w.alpha.sessionId)).toMatchObject({ repository_access: false, repository_access_view: true });
    // A repository route reads no project row: the session's marker makes its gate decide a stored `true` again.
    await db.update(projectSessions).set({ metadata: { repository_access: true, repository_access_view: true } }).where(eq(projectSessions.sessionId, w.beta.sessionId));
    const gate = (sessionId: string) => sessionWorkspaceAllowsRepositoryAccess({ sessionId, accountId: w.accountId, projectId: w.projectId });
    expect(await gate(w.beta.sessionId)).toBe(false);
    expect(await access(w.beta.sessionId)).toMatchObject({ repository_access: false, repository_access_view: true });
  });
});

describe('view mode: the runtime parts of a session with no view; the manifest issues of a view (F5, F6b)', () => {
  let w: W;
  beforeAll(async () => {
    w = await setUp('crv-runtime', ON, 'manager', RUNTIME_VERSION);
    await grant(w, w.sa.alpha, '/Config', 'read');
  });

  /** The compiled config the box env gets, and what the env build reads off the manifest (`onManifest`). */
  const envOf = async (agentName: string, sessionId: string) => {
    let raw: Record<string, unknown> = {};
    const compiled = await sessionGovernance(w.project, { sessionId, agentName, repositoryAccess: true }, V(1), { onManifest: (seen) => void (raw = seen) });
    const required = (raw.env as { required?: unknown } | undefined)?.required;
    return { compiled, setup: manifestWorkspaceSetup(raw, agentName), packages: manifestPiPackages(raw, agentName), required, agents: 'agents' in raw || 'default_agent' in raw };
  };

  test("a session of no agent (`none`): the empty config, the default environment's setup and the required secret names; no agent's environment or pi package", async () => {
    const none = await envOf('default', w.byDefault.sessionId);
    expect(none).toEqual({ compiled: '{}', setup: { repos: [], setup: [{ run: 'echo SHARED-SETUP' }] }, packages: [], required: ['SHARED_TOKEN'], agents: false });
    // The agent's own session keeps its own environment and package.
    const alpha = await envOf('alpha', w.alpha.sessionId);
    expect([alpha.setup, alpha.packages, alpha.required]).toEqual([{ repos: [], setup: [{ run: 'echo ALPHA-SETUP' }] }, ['npm:@example/alpha-pack@1.0.0'], ['SHARED_TOKEN']]);
  });

  test("an issue whose message names another agent is not in a view's compiled config; the agent's compile of today holds it", async () => {
    const today = await resolveSelectedAgentConfigForSession(w.project, 'alpha', V(1));
    expect(JSON.stringify(JSON.parse(today).manifest_issues)).toContain('beta');
    const view = (await viewDesired(w, 'alpha')).descriptor.compiled_governance!;
    expect(view).not.toContain('beta');
    expect(view).not.toContain('manifest_issues');
  });
});

describe('view mode, a root in a folder (`config/kortix.yaml`, #14151): the folder widens no view', () => {
  let w: W;
  beforeAll(async () => {
    const set = await setUp('crv-nested', ON, 'member', NESTED_VERSION);
    await db.update(projects).set({ manifestPath: NESTED_ROOT }).where(eq(projects.projectId, set.projectId));
    w = { ...set, project: { ...set.project, manifestPath: NESTED_ROOT } };
    // Read on /Config, none on /Skills: in the tree, `config/skills/**` is under /Config/config/skills.
    await grant(w, w.sa.beta, '/Config', 'read');
  });

  test('an agent without read on /Skills gets no `config/skills/**` file but its own skill, and no workspace content: not in the archive, `files` or compiled config', async () => {
    const beta = await viewDesired(w, 'beta');
    expect(beta.variant).toBe('view:beta');
    expect(paths(beta.descriptor.files)).toEqual(['AGENTS.md', 'config/kortix.yaml', 'config/prompts/plan.md', 'config/skills/vault/SKILL.md']);
    const members = await archiveMembers(archiveOf(w.projectId, beta.descriptor.config_tree_id!)!);
    expect([...members.keys()].sort()).toEqual(paths(beta.descriptor.files));
    expect(JSON.parse(beta.descriptor.compiled_governance!).skills).toEqual({ vault: 'config/skills/vault' });
    expect(JSON.stringify(beta.descriptor)).not.toContain('RESEARCH-MARKER');
    expect(JSON.stringify(beta.descriptor)).not.toContain('config/skills/research');
    // A /Config grant opens config paths only: the volume's `memory/notes.md` is no file of the view.
    expect(JSON.stringify(beta.descriptor)).not.toContain('memory/');
  });

  test('read on /Skills too opens the other skill: a new tree id at the same version', async () => {
    const before = await viewDesired(w, 'beta');
    await grant(w, w.sa.beta, '/Skills', 'read');
    try {
      const after = await viewDesired(w, 'beta');
      expect(paths(after.descriptor.files)).toEqual([
        'AGENTS.md',
        'config/kortix.yaml',
        'config/prompts/plan.md',
        'config/skills/research/SKILL.md',
        'config/skills/vault/SKILL.md',
      ]);
      expect(after.descriptor.config_tree_id).not.toBe(before.descriptor.config_tree_id);
    } finally {
      await dropGrants(w, w.sa.beta);
      await grant(w, w.sa.beta, '/Config', 'read');
    }
  });
});

/**
 * Parity with the raw read routes: `alpha`'s list leaves `project.file.read` out (IAM refuses it the files), `beta`'s
 * holds it. Each prompt is a file under `agents/`, which takes its agent file's level.
 */
const PARITY_MANIFEST = `default_agent: alpha
skills:
  research: skills/research
  vault: skills/vault
agents:
  alpha:
    primary: true
    description: Alpha agent.
    prompt_file: agents/alpha.md
    kortix_permissions: [workspace.gitops.read]
    skills: [research]
  beta:
    description: Beta agent.
    prompt_file: agents/beta.md
    kortix_permissions: [workspace.gitops.read, workspace.file.read]
    skills: [vault]
`;
const PARITY_VERSION = {
  'kortix.yaml': PARITY_MANIFEST,
  'AGENTS.md': '# Rules\n',
  'agents/alpha.md': 'You are alpha.\n',
  'agents/beta.md': 'You are beta.\n',
  'skills/research/SKILL.md': '---\nname: research\ndescription: Research.\n---\nResearch.\n',
  'skills/research/notes.md': 'Research notes.\n',
  'skills/vault/SKILL.md': '---\nname: vault\ndescription: Vault.\n---\nVAULT-MARKER\n',
  'prompts/plan.md': 'The plan.\n',
  'prompts/private.md': 'PRIVATE-MARKER\n',
  // Workspace content (/Project): no config path, so outside the comparison; never in a view.
  'memory/notes.md': 'MEMORY-MARKER\n',
};

describe('view mode: a view holds no config file the raw read routes refuse the same agent session (parity)', () => {
  let w: W;
  /** Each agent's session token as `mintSessionToken` mints it: the agent's grant from the manifest, its service account. */
  const tokens: Record<'alpha' | 'beta', string> = { alpha: '', beta: '' };
  const raw = async (agent: 'alpha' | 'beta', path: string) =>
    (await app.request(`/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${tokens[agent]}` } })).status;
  const CONFIG_PATHS = Object.keys(PARITY_VERSION).filter((path) => !path.startsWith('memory/')).sort();
  beforeAll(async () => {
    w = await setUp('crv-parity', ON, 'member', PARITY_VERSION);
    // `alpha`: a /Config and a /Skills grant, though IAM refuses it the files; `beta`: its own file, a folder, a skill.
    for (const root of ['/Agents', '/Skills', '/Config']) await grant(w, w.sa.alpha, root, 'read');
    for (const path of ['/Agents/beta.yaml', '/Config/prompts', '/Skills/research']) await grant(w, w.sa.beta, path, 'read');
    for (const agent of ['alpha', 'beta'] as const) {
      const agentGrant = await resolveAgentGrant(agent, w.project);
      tokens[agent] = (
        await createAccountToken({ accountId: w.accountId, userId: w.person, projectId: w.projectId, name: `parity-${agent}`, sessionId: w[agent].sessionId, agentGrant, serviceAccountId: w.sa[agent] })
      ).secretKey;
    }
    clearAuthorizeCaches();
  });

  test('over every config path, the view reads a path exactly when the raw route answers 200; the one exception is /Agents for an agent IAM refuses the files (Q3)', async () => {
    const answers: Record<string, { view: string[]; ok: string[]; statuses: number[] }> = {};
    for (const agent of ['alpha', 'beta'] as const) {
      const view = (await loadConfigView(w.project, `view:${agent}`, w.person))!;
      const statuses = await Promise.all(CONFIG_PATHS.map((path) => raw(agent, path)));
      answers[agent] = { view: CONFIG_PATHS.filter((path) => view.readable(path)), ok: CONFIG_PATHS.filter((_, i) => statuses[i] === 200), statuses: [...new Set(statuses)].sort() };
    }
    // `alpha`: the raw routes' gate refuses every file (403); its /Config and /Skills grants open nothing in the view.
    expect(answers.alpha!.statuses).toEqual([403]);
    expect(answers.alpha!.ok).toEqual([]);
    expect(answers.alpha!.view).toEqual(['agents/alpha.md', 'agents/beta.md']);
    // `beta`: the same set both ways, and 404 (never 403) for the rest.
    expect(answers.beta!.view).toEqual(answers.beta!.ok);
    expect(answers.beta!.ok).toEqual(['agents/beta.md', 'prompts/plan.md', 'prompts/private.md', 'skills/research/SKILL.md', 'skills/research/notes.md']);
    expect(answers.beta!.statuses).toEqual([200, 404]);
  });

  test("the box holds the view: alpha's is its use set and the agent files, no file its /Config or /Skills grant names; no workspace content", async () => {
    const alpha = await viewDesired(w, 'alpha');
    expect(paths(alpha.descriptor.files)).toEqual(['AGENTS.md', 'agents/alpha.md', 'agents/beta.md', 'skills/research/SKILL.md', 'skills/research/notes.md']);
    for (const agent of ['alpha', 'beta'] as const) {
      const text = JSON.stringify((await viewDesired(w, agent)).descriptor);
      for (const hidden of ['memory/', 'MEMORY-MARKER', 'PRIVATE-MARKER'].slice(0, agent === 'alpha' ? 3 : 2)) expect(text).not.toContain(hidden);
    }
  });

  test('a clone needs read on /Project too: alpha reads the whole config tree by its grants but IAM refuses it the files, so no clone; beta with the same grants clones', async () => {
    const loadedAgents = await loadProjectAgents(w.project, { rethrowReadErrors: true });
    // A service account launches: the launcher half of the rule asks nothing, so the view alone decides.
    const decide = (agentName: 'alpha' | 'beta') =>
      repositoryAccessFor({ agentName, loadedAgents, launcher: { kind: 'service_account' }, accountId: w.accountId, projectId: w.projectId, project: { projectId: w.projectId, manifestPath: w.project.manifestPath, metadata: ON } });
    for (const root of ['/Agents', '/Skills', '/Config']) await grant(w, w.sa.beta, root, 'read');
    try {
      expect([await decide('alpha'), await decide('beta')]).toEqual([false, true]);
    } finally {
      await dropGrants(w, w.sa.beta);
      for (const path of ['/Agents/beta.yaml', '/Config/prompts', '/Skills/research']) await grant(w, w.sa.beta, path, 'read');
    }
  });
});

/**
 * Skill texts that link out of their skill (#14190): `research` links to the other agent's skill and to two prompts;
 * `vault` links to workspace content and to a prompt. The agents and their grants are the main suite's.
 */
const LINK_VERSION = {
  'kortix.yaml': MANIFEST,
  'AGENTS.md': '# Rules\n',
  'skills/research/SKILL.md':
    '---\nname: research\ndescription: Research.\n---\nSee [vault](../vault), [private](../../prompts/private.md) and [plan](../../prompts/plan.md).\n',
  'skills/vault/SKILL.md':
    '---\nname: vault\ndescription: Vault.\n---\nVAULT-MARKER. See [memory](../../memory/notes.md), [app](../../apps/site/index.html) and [private](../../prompts/private.md).\n',
  'prompts/plan.md': 'The plan.\n',
  'prompts/private.md': 'PRIVATE-MARKER\n',
  'memory/notes.md': 'MEMORY-MARKER\n',
  'apps/site/index.html': 'APP-MARKER\n',
};

describe('a link in a skill text reaches only what the view reads (#14190)', () => {
  const ALPHA_LINKED = ['AGENTS.md', 'prompts/plan.md', 'skills/research/SKILL.md'];
  const BETA_LINKED = ['AGENTS.md', 'kortix.yaml', 'prompts/plan.md', 'prompts/private.md', 'skills/vault/SKILL.md'];

  test("a link to another agent's skill or a prompt the view does not read ships nowhere; a link to a file the view reads ships; a link into `memory/` or `apps/<slug>/` never ships", async () => {
    const w = await setUp('crv-links', ON, 'member', LINK_VERSION);
    await grant(w, w.sa.alpha, '/Config/prompts/plan.md', 'read');
    await grant(w, w.sa.beta, '/Config', 'read');
    const alpha = await viewDesired(w, 'alpha');
    const beta = await viewDesired(w, 'beta');
    expect([alpha.variant, beta.variant]).toEqual(['view:alpha', 'view:beta']);
    // (a) and (b): `alpha` reads the plan alone.
    expect(paths(alpha.descriptor.files)).toEqual(ALPHA_LINKED);
    // (b) and (c): `beta` reads /Config, so its link to the private prompt ships; workspace content never does.
    expect(paths(beta.descriptor.files)).toEqual(BETA_LINKED);
    for (const [release, expected] of [[alpha, ALPHA_LINKED], [beta, BETA_LINKED]] as const) {
      const members = await archiveMembers(archiveOf(w.projectId, release.descriptor.config_tree_id!)!);
      expect([...members.keys()].sort()).toEqual(expected);
    }
    for (const hidden of ['skills/vault', 'VAULT-MARKER', 'prompts/private.md', 'PRIVATE-MARKER', 'memory/', 'apps/site']) expect(JSON.stringify(alpha.descriptor)).not.toContain(hidden);
    for (const hidden of ['memory/', 'MEMORY-MARKER', 'apps/site', 'APP-MARKER']) expect(JSON.stringify(beta.descriptor)).not.toContain(hidden);
    // The box: the descriptor route serves the session's own sandbox the same files.
    const served = await postDescriptor(w, w.alpha.sessionId, w.alpha.token);
    expect(served.status).toBe(200);
    expect(paths(((await served.json()) as { files: Parameters<typeof paths>[0] }).files)).toEqual(ALPHA_LINKED);
  });

  test("(d) the flag off: the same skill keeps today's selection, every link target included", async () => {
    const w = await setUp('crv-links-off', OFF, 'member', LINK_VERSION);
    const alpha = await viewDesired(w, 'alpha', false);
    expect(alpha.variant).toBe('agent:alpha');
    expect(paths(alpha.descriptor.files)).toEqual(['AGENTS.md', 'prompts/plan.md', 'prompts/private.md', 'skills/research/SKILL.md', 'skills/vault/SKILL.md']);
  });
});

describe("view mode, a workspace with no agents: the owner's view reads by `project.file.read` (F2)", () => {
  test('an owner without `project.file.read` gets no /Config or /Skills file and no compiled config; one with it reads them', async () => {
    const member = await setUp('crv-owner-member', ON, 'member', NO_AGENTS_VERSION);
    const denied = await viewDesired(member, 'default');
    expect([denied.variant, denied.view?.principal]).toEqual(['view:*', `owner:${member.person}`]);
    expect(paths(denied.descriptor.files)).toEqual([]);
    expect(denied.descriptor.compiled_governance).toBe('{}');
    // The box env: the empty config, and the workspace's required secret names.
    let required: unknown = null;
    const env = await sessionGovernance(member.project, { sessionId: member.byDefault.sessionId, agentName: 'default', repositoryAccess: true }, V(1), {
      onManifest: (raw) => void (required = (raw.env as { required?: unknown }).required),
    });
    expect([env, required]).toEqual(['{}', ['SHARED_TOKEN']]);

    const manager = await setUp('crv-owner-manager', ON, 'manager', NO_AGENTS_VERSION);
    const read = await viewDesired(manager, 'default');
    expect(paths(read.descriptor.files)).toEqual(['AGENTS.md', 'kortix.yaml', 'prompts/plan.md', 'skills/research/SKILL.md', 'skills/vault/SKILL.md']);
    expect(JSON.parse(read.descriptor.compiled_governance!).skills).toEqual({ research: 'skills/research', vault: 'skills/vault' });
  });

  test('a skill IAM closes to the owner: its folder is hidden at the version (`viewReaderAt`, PR5 read scope)', async () => {
    const w = await setUp('crv-owner-closed', ON, 'manager', NO_AGENTS_VERSION);
    const every = { usable: () => true, everyUsable: true };
    const view = viewOf({
      root: 'kortix.yaml',
      principal: { kind: 'owner', userId: w.person },
      grants: [],
      person: { fileRead: true, agent: every, skill: { usable: (id: string) => id !== 'vault', everyUsable: false }, objects: '*|-,vault-' },
      agentFileRead: null,
    });
    const readable = await viewReaderAt(w.project, view, V(1));
    expect(['skills/vault/SKILL.md', 'skills/research/SKILL.md', 'prompts/plan.md', 'agents/vault.yaml'].map(readable)).toEqual([false, true, true, true]);
  });
});

describe("view mode: a view's compile failure names no cause, in the release, the box env and the push", () => {
  let w: W;
  beforeAll(async () => {
    w = await setUp('crv-compile-fail', ON, 'manager', OTHER_AGENT_ERROR_VERSION);
    // `beta`'s session row is stored on the runtime built-in `compaction`: the push reads the stored agent.
    await db.update(projectSessions).set({ agentName: 'compaction' }).where(eq(projectSessions.sessionId, w.beta.sessionId));
  });
  const leaks = (text: string) => ['secret-billing', 'model', 'must be a string'].filter((word) => text.includes(word));

  test('the release: a neutral reason; outside a view it names the cause, as today', async () => {
    const result = await viewDesired(w, 'compaction');
    expect([result.variant, result.descriptor.release_id]).toEqual(['view:compaction', null]);
    expect(JSON.stringify(result)).toContain(NEUTRAL);
    expect(leaks(JSON.stringify(result))).toEqual([]);
    const today = await buildConfigRelease(w.project, V(1), 'agent:compaction', { store });
    expect(today.reason).toContain('compiled governance failed: Agent "compaction" is not declared.');
    expect(today.reason).toContain('secret-billing');
  });

  test("the box env build fails with the neutral text (the session's stored error); the push and the reload return it as their reason", async () => {
    const env = await buildSessionSandboxEnvVars({
      accountId: w.accountId,
      projectId: w.projectId,
      sessionId: w.beta.sessionId,
      userId: w.person,
      repoUrl: w.project.repoUrl,
      baseRef: 'main',
      agentName: 'compaction',
      defaultBranch: w.project.defaultBranch,
      manifestPath: w.project.manifestPath,
      projectMetadata: ON,
      configPin: V(1),
      repositoryAccess: true,
    }).then(
      () => 'built',
      (error: Error) => error.message,
    );
    expect(env).toBe(NEUTRAL);
    const pushed = await pushSessionAgentConfigToSandbox({
      projectId: w.projectId,
      sessionId: w.beta.sessionId,
      repoUrl: w.project.repoUrl,
      defaultBranch: w.project.defaultBranch,
      manifestPath: w.project.manifestPath,
      baseRef: V(1),
      projectMetadata: ON,
    });
    expect(pushed).toEqual({ applied: false, reason: NEUTRAL });
    expect(leaks(reloadDetail({ applied: false, reason: pushed.reason } as never))).toEqual([]);
  });
});

describe("view mode, a roster read that fails (an outage): today's answer, never an empty config", () => {
  test('the descriptor answers as with the flag off (503, the box retries) and builds no `{}` release; the fault cleared, the view serves', async () => {
    const on = await setUp('crv-outage-on', ON);
    const off = await setUp('crv-outage-off', OFF);
    await grant(on, on.sa.alpha, '/Config/prompts/plan.md', 'read');
    const ask = async (w: W) => {
      __clearConfigReleaseCachesForTests();
      // Every config volume call fails, the roster's read first (Platinum faked at `fetch`); the client's waits between retries are skipped.
      const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);
      fake.inject(/./, 503, 'unavailable', Number.MAX_SAFE_INTEGER);
      try {
        const res = await postDescriptor(w, w.alpha.sessionId, w.alpha.token);
        const body = await res.text();
        return { status: res.status, code: (JSON.parse(body) as { code?: string }).code, body };
      } finally {
        fake.clearFaults();
        sleep.mockRestore();
      }
    };
    const [seeded, today] = [await ask(on), await ask(off)];
    expect([seeded.status, seeded.code]).toEqual([today.status, today.code]);
    expect([seeded.status, seeded.code]).toEqual([503, 'config_volume_unavailable']);
    expect(seeded.body).not.toContain('compiled_governance');
    expect(await viewDesired(on, 'alpha').then((d) => d.variant)).toBe('view:alpha');
  });
});

describe('view mode, a roster no one can read: no view, no clone (fails closed)', () => {
  test("the stored agent gets no view and no clone, though its grants read the whole tree; My Kortix keeps its own release", async () => {
    const w = await setUp('crv-unreadable', ON, 'manager', UNREADABLE_ROSTER_VERSION);
    for (const root of ['/Agents', '/Skills', '/Config']) await grant(w, w.sa.alpha, root, 'read');
    const gone = await viewDesired(w, 'alpha');
    expect([gone.variant, gone.view]).toEqual(['none', null]);
    expect(await sessionGovernance(w.project, { sessionId: w.alpha.sessionId, agentName: 'alpha', repositoryAccess: true }, V(1))).toBe('{}');
    const loadedAgents = await loadProjectAgents(w.project, { rethrowReadErrors: true });
    expect(loadedAgents.errors.length).toBeGreaterThan(0);
    const decide = (metadata: Record<string, unknown>) =>
      repositoryAccessFor({
        agentName: 'alpha',
        loadedAgents,
        launcher: { kind: 'person', userId: w.person },
        accountId: w.accountId,
        projectId: w.projectId,
        project: { projectId: w.projectId, manifestPath: w.project.manifestPath, metadata },
      });
    // Outside view mode the agent's own grant decides, as today: it may clone.
    expect([await decide(ON), await decide(OFF)]).toEqual([false, true]);
    expect((await viewDesired(w, 'mykortix')).variant).toBe('mykortix');
  });
});

describe('seeded, but its config volume no longer serves it: today (item 2)', () => {
  test('a stored `true` stands at the Git proxy and a repository route, marker or not; no roster or view read; the turn gate keys no view', async () => {
    const served = await setUp('crv-served', ON, 'manager');
    const ns = await setUp('crv-not-served', ON, 'manager');
    await db.update(configVolumes).set({ headVersionId: null }).where(eq(configVolumes.projectId, ns.projectId));
    expect([await repositoryAccessDecidedByView(served.project), await repositoryAccessDecidedByView(ns.project)]).toEqual([true, false]);
    const fresh = () => (__resetGitProxyAuthzMemoForTests(), clearAuthorizeCaches());
    const metadataOf = async (sessionId: string) =>
      (await db.select({ metadata: projectSessions.metadata }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0]?.metadata;
    // `alpha` holds no config grant: in view mode it would lose the clone.
    const STORED = { repository_access: true, repository_access_view: true };
    await db.update(projectSessions).set({ metadata: STORED }).where(inArray(projectSessions.sessionId, [ns.alpha.sessionId, served.alpha.sessionId]));
    const roster = spyOn(rosterModule, 'loadProjectAgents');
    const grants = spyOn(pathAccessModule, 'listConfigGrants');
    try {
      fresh();
      expect((await authorizeGitProxy(ns.alpha.token, ns.projectId, 'read')).ok).toBe(true);
      expect(await sessionWorkspaceAllowsRepositoryAccess({ sessionId: ns.alpha.sessionId, accountId: ns.accountId, projectId: ns.projectId })).toBe(true);
      expect(await sessionViewsKey(ns.project, 'alpha', ns.person)).toBeNull();
      // The workspace unseeded, the marker still stored: the same.
      const unseeded = { ...ns.project, metadata: UNSEEDED };
      await db.update(projects).set({ metadata: UNSEEDED }).where(eq(projects.projectId, ns.projectId));
      fresh();
      expect((await authorizeGitProxy(ns.alpha.token, ns.projectId, 'read')).ok).toBe(true);
      expect(await sessionWorkspaceAllowsRepositoryAccess({ sessionId: ns.alpha.sessionId, accountId: ns.accountId, projectId: ns.projectId })).toBe(true);
      expect(await sessionViewsKey(unseeded, 'alpha', ns.person)).toBeNull();
      expect([roster.mock.calls.length, grants.mock.calls.length]).toEqual([0, 0]);
      // The control: a served workspace re-decides the same session and reads the views.
      fresh();
      expect((await authorizeGitProxy(served.alpha.token, served.projectId, 'read')).ok).toBe(false);
      expect(await sessionViewsKey(served.project, 'alpha', served.person)).not.toBeNull();
      expect([roster.mock.calls.length > 0, grants.mock.calls.length > 0]).toEqual([true, true]);
    } finally {
      roster.mockRestore();
      grants.mockRestore();
    }
    expect(await metadataOf(ns.alpha.sessionId)).toEqual(STORED);
  });
});

for (const [name, metadata] of [['path_access off', OFF], ['path_access on, workspace not seeded', UNSEEDED]] as const) describe(`${name}: today, byte for byte`, () => {
  test('the same release ids as before, for a session with and without repository access; no view, no refusal', async () => {
    const w = await setUp(`crv-${metadata === OFF ? 'off' : 'unseeded'}`, metadata);
    await grant(w, w.sa.alpha, '/Config/prompts/plan.md', 'read');
    for (const repositoryAccess of [true, false]) {
      __clearConfigReleaseCachesForTests();
      const withLoader = await viewDesired(w, 'alpha', repositoryAccess);
      __clearConfigReleaseCachesForTests();
      const today = await resolveDesiredRelease(
        { project: w.project, baseRef: 'main', sessionAgent: 'alpha', repositoryAccess, format: CONFIG_RELEASE_FORMAT_V3, recordAssignment: false },
        {
          ledger: new MemoryConfigReleaseLedger(),
          build: (p, commit, variant) => buildConfigRelease(p, commit, variant, { store }),
          resolveBase: commits.resolveCommitSha,
          readBase: commits.readMirrorCommitSha,
          checkBase: commits.resolveCommitSha,
          loadRoster: loadAgentRosterAtCommit,
          volumeHead: servedConfigVolumeHead,
        },
      );
      expect(withLoader.view).toBeNull();
      expect(withLoader.variant).toBe(repositoryAccess ? 'project' : 'agent:alpha');
      expect(withLoader.descriptor.release_id).toBe(today.descriptor.release_id);
      expect(withLoader.descriptor.config_tree_id).toBe(today.descriptor.config_tree_id);
    }
    const project = (await desired(w.project)).descriptor;
    expect(paths(project.files)).toContain('prompts/private.md');
    for (const change of ['store', 'turn'] as const) expect(await viewAgentSwitchRefusal(w.project, 'alpha', 'beta', change)).toBeNull();
    // The descriptor re-points a session whose agent the manifest dropped, after its owner's check, as before.
    const calls = { persisted: 0, asked: 0 };
    const repointed = await viewDesired(w, 'gamma', true, { ownerMayUseAgent: async () => (calls.asked++, true), persistRepoint: async () => (calls.persisted++, true) });
    expect([repointed.variant, repointed.descriptor.agent_repoint?.applied, calls]).toEqual(['project', true, { persisted: 1, asked: 1 }]);
    expect(repointed.descriptor.agent_repoint?.to).toBe('alpha');
    // The env compile is today's: the whole project for a session with repository access.
    const env = await sessionGovernance(w.project, { sessionId: w.alpha.sessionId, agentName: 'alpha', repositoryAccess: true }, V(1));
    expect(env).toContain('BETA-PROMPT-MARKER');
    // A person still reads the descriptor.
    expect((await postDescriptor(w, w.alpha.sessionId, w.personToken)).status).toBe(200);
  });
});
