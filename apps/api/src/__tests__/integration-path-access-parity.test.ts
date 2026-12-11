/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories, archives in memory): the config resolver at
 * parity (Drive-style Access Plan A2.2, PR3).
 *
 * Two workspaces hold the same config, already split (each agent in
 * `agents/<name>.yaml`, the root imports `agents/`), served from their config
 * volume, with `change_request_automerge` on: `path_access` off in one, on in
 * the other. With it on, check 2 of `applyConfigChange` asks the new resolver
 * (iam/path-access.ts). Every principal sends the same 6 changes through
 * `POST /v1/projects/:id/config/changes` to both, in the same order, each on
 * the head it read. Each answer is the same with the flag off and on: the
 * HTTP status, applied, held or refused, the held reason and detail, the
 * refusal code and action. PR4 (A3.1) changes the answers it means to
 * change with the flag on, each listed (`PR4_CHANGES`): the level decides
 * between a save and a suggestion, people included.
 *
 * Principals: the owner, a manager, a custom project role that adds only
 * `project.agent.write` (and the reads and the push the route asks), a
 * member, a viewer (reads files, writes nothing), a governed agent session
 * with and without each write action and with and without
 * `project.config.automerge`, My Kortix (a session that acts as its person),
 * a `kortix_sa_` bearer and an agent key. Changes: a new, an edited and a
 * removed agent file, a skill file, a workflows file, and a root section.
 *
 * A fresh session per change, so each held change has its own change request
 * and reason.
 *
 * No route writes a config grant yet. The second test stores some by hand
 * (`object_type = 'config'`, a tree path as the object id) to prove the
 * resolver reads them only with the flag on, for a person, a team and an
 * agent, and never reads a Files grant (`object_type = 'folder'`) of the same
 * path. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { insertIntoView } = await import('./helpers/compat-views');
const { and, eq, sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, changeRequests, iamPolicies, iamRoleActions, iamRoles, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { MemoryConfigArchiveStore } = await import('../config-releases/__tests__/fakes');
const archiveStore = await import('../config-releases/store');
const { resolveFeatureFlag } = await import('../feature-flags/registry');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { agentFile, allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
type PersonRole = import('./helpers/path-access-fixtures').PersonRole;

const fake = fakePlatinum();
const cache = createLocalGitUpstream('path-access-parity');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-path-parity-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
// Keep background release publication off AWS while the real route saves config.
const store = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-parity');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  store.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const AGENT = 'project.agent.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';
const AUTOMERGE = 'project.config.automerge';
/** What every agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
const AGENT_READS = ['project.file.read', 'project.gitops.read'];

/** The agent sessions: the write actions of each grant. `-m` adds `project.config.automerge`. */
const AGENT_GRANTS: Record<string, string[]> = {
  'agent-f': [FILE],
  'agent-fa': [FILE, AGENT],
  'agent-fs': [FILE, SKILL],
  'agent-as': [AGENT, SKILL],
};
for (const [key, writes] of Object.entries({ ...AGENT_GRANTS })) AGENT_GRANTS[`${key}-m`] = [...writes, AUTOMERGE];

const PRINCIPALS = ['owner', 'manager', 'agentw', 'member', 'viewer', ...Object.keys(AGENT_GRANTS), 'borrowed', 'sa', 'agentkey'];

const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');

/** The config of both workspaces: split, one agent to edit and one to remove per principal. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.').replace('kortix_permissions: []', `kortix_permissions: [${AGENT}, ${FILE}]`),
  'skills/triage/SKILL.md': SKILL_MD,
};
for (const p of PRINCIPALS) {
  CONFIG[`agents/${p}-edit.yaml`] = agentFile(`${p}-edit`, 'Before.');
  CONFIG[`agents/${p}-rm.yaml`] = agentFile(`${p}-rm`, 'Removed next.');
}

/** A change one principal sends, built on the workspace's head. */
type Change = (w: Workspace, p: string) => { files: Array<{ path: string; content: string }>; removes: string[] };

const CHANGES: Record<string, Change> = {
  'new-agent': (_w, p) => ({ files: [{ path: `agents/${p}-new.yaml`, content: agentFile(`${p}-new`, 'New.') }], removes: [] }),
  'edit-agent': (_w, p) => ({ files: [{ path: `agents/${p}-edit.yaml`, content: agentFile(`${p}-edit`, `Edited by ${p}.`) }], removes: [] }),
  'remove-agent': (_w, p) => ({ files: [], removes: [`agents/${p}-rm.yaml`] }),
  skill: (_w, p) => ({ files: [{ path: 'skills/triage/SKILL.md', content: `${SKILL_MD}\nA note by ${p}.\n` }], removes: [] }),
  workflow: (_w, p) => ({ files: [{ path: `workflows/${p}.md`, content: `# ${p}\n\nA synthetic workflow.\n` }], removes: [] }),
  'root-section': (w, p) => {
    const root = fx.fileAtHead(w, 'kortix.yaml')!.replace(/project:\n {2}name: .*\n/, '');
    return { files: [{ path: 'kortix.yaml', content: `${root}project:\n  name: Synthetic ${p}\n` }], removes: [] };
  },
};

/** A new account member of `w`, its system project role (`manager`) or custom project role of `actions`, and its bearer. */
async function person(w: Workspace, role: PersonRole): Promise<string> {
  return (await personWithId(w, role)).bearer;
}

/** A `kortix_sa_` bearer whose project role reads files, pushes, and writes files and skills, not agents. */
async function serviceAccountBearer(w: Workspace): Promise<string> {
  const sa = await createServiceAccount({ accountId: w.accountId, name: `parity-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `parity-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
  await db.insert(iamRoleActions).values(['project.read', 'project.file.read', 'project.gitops.push', FILE, SKILL].map((action) => ({ roleId, action })));
  await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
  clearAuthorizeCaches();
  return sa.secret;
}

/** An agent key of `worker` (a workspace key that acts as its service account, no session): it may write files and agents, and automerge. */
async function agentKey(w: Workspace): Promise<string> {
  const token = await createAccountToken({
    accountId: w.accountId,
    userId: w.owner,
    projectId: w.projectId,
    name: 'synthetic-agent-key',
    agentGrant: { agent: 'worker', permissions: [...AGENT_READS, FILE, AGENT, AUTOMERGE], connectors: [], env: [], apps: [] },
    serviceAccountId: await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' }),
  });
  return token.secretKey;
}

/** How a principal gets its bearer for one change: a fixed one, or a fresh session per change (its own held change). */
type Bearer = () => Promise<{ token: string; sessionId: string | null }>;

async function principalsOf(w: Workspace): Promise<Record<string, Bearer>> {
  const fixed = (token: string): Bearer => async () => ({ token, sessionId: null });
  const out: Record<string, Bearer> = {
    owner: fixed(w.token),
    manager: fixed(await person(w, { projectRole: 'manager' })),
    agentw: fixed(await person(w, { actions: ['project.read', 'project.file.read', 'project.gitops.push', AGENT] })),
    member: fixed(await person(w, null)),
    viewer: fixed(await person(w, { actions: ['project.read', 'project.file.read'] })),
    borrowed: async () => {
      const { sessionId, bearer } = await fx.myKortixSession(w, w.owner);
      return { token: bearer.token, sessionId };
    },
    sa: fixed(await serviceAccountBearer(w)),
    agentkey: fixed(await agentKey(w)),
  };
  for (const [key, writes] of Object.entries(AGENT_GRANTS)) {
    out[key] = async () => {
      const { sessionId, bearer } = await fx.agentSession(w, w.owner, [...AGENT_READS, ...writes]);
      return { token: bearer.token, sessionId };
    };
  }
  return out;
}

/** A workspace with `CONFIG` on git and on its volume, automerge on, `path_access` as given. */
async function parityWorkspace(pathAccess: boolean) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: pathAccess } } })
    .where(eq(projects.projectId, w.projectId));
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
  expect(resolveFeatureFlag(row!.metadata, 'path_access')).toBe(pathAccess);
  return { w, principals: await principalsOf(w) };
}

/** What a write answered, as the parity compares it. */
interface Answer {
  principal: string;
  change: string;
  status: number;
  outcome: unknown;
  code: unknown;
  action: unknown;
  /** A held change's reason and detail (its change request's record). */
  held: { reason: string; detail: string | null } | null;
}

/** One answer as the flag-off/on comparison reads it. */
const cell = (status: number, outcome: string, code: string | null, action: string | null, reason: string | null) => ({ status, outcome, code, action, reason });
/** The flag-on answer of a change below the writer's level: held, reason `config_level_insufficient` (the level and the first path). */
const HELD_BY_LEVEL = cell(202, 'held', null, null, 'config_level_insufficient');
/** A person's root section edit without its section right (AD29: the root takes section rights only): held with that refusal. */
const HELD_BY_SECTION = cell(202, 'held', null, null, 'project_role_insufficient');
const ALL_CHANGES = ['new-agent', 'edit-agent', 'remove-agent', 'skill', 'workflow', 'root-section'];

/**
 * The answers PR4 changes with the flag on (Drive-style Access Plan A3.1);
 * every other answer equals the flag-off one:
 * - a person below write: a suggestion (202, held by the person) instead of
 *   403 (T1); the viewer too, as `project.gitops.push` no longer gates
 *   `POST /config/changes` (the level decides, design §4);
 * - an agent's held change: the reason is the level's (`config_level_insufficient`),
 *   automerge being part of the agent's level (T3);
 * - My Kortix: capped at read, always a suggestion (AD26);
 * - a service account below write: still 403, with the level's code;
 * - a member (no `project.file.read`): an agent file is a suggestion (202)
 *   instead of the read gate's 403, as the role rule reads `/Agents` (A2.11:
 *   the gate takes the level, the rule and the config grants). `/Skills` and
 *   `/Config` keep the 403: the rule gives the member none there.
 */
const PR4_CHANGES = [
  ...['skill', 'workflow', 'root-section'].map((change) => ({
    principal: 'agentw',
    change,
    off: cell(403, 'refused', 'project_role_insufficient', { skill: SKILL, workflow: FILE, 'root-section': 'project.settings.write' }[change]!, null),
    on: change === 'root-section' ? HELD_BY_SECTION : HELD_BY_LEVEL,
  })),
  ...['new-agent', 'edit-agent', 'remove-agent'].map((change) => ({
    principal: 'member',
    change,
    // The read gate's 403 is the API's own body: its `status` is the number.
    off: { status: 403, outcome: 403, code: 'project_role_insufficient', action: 'project.file.read', reason: null },
    on: HELD_BY_LEVEL,
  })),
  ...ALL_CHANGES.map((change) => ({
    principal: 'viewer',
    change,
    off: cell(403, 'refused', 'project_role_insufficient', 'project.gitops.push', null),
    on: change === 'root-section' ? HELD_BY_SECTION : HELD_BY_LEVEL,
  })),
  ...(
    [
      ['agent-f', ['agent_scope_insufficient', 'agent_scope_insufficient', 'agent_scope_insufficient', 'agent_scope_insufficient', 'automerge', 'agent_scope_insufficient']],
      ['agent-fa', ['automerge', 'automerge', 'automerge', 'agent_scope_insufficient', 'automerge', 'agent_scope_insufficient']],
      ['agent-fs', ['agent_scope_insufficient', 'agent_scope_insufficient', 'agent_scope_insufficient', 'automerge', 'automerge', 'agent_scope_insufficient']],
    ] as const
  ).flatMap(([principal, reasons]) => ALL_CHANGES.map((change, i) => ({ principal, change, off: cell(202, 'held', null, null, reasons[i]!), on: HELD_BY_LEVEL }))),
  ...['new-agent', 'edit-agent', 'remove-agent', 'skill'].map((change) => ({ principal: 'agent-f-m', change, off: cell(202, 'held', null, null, 'agent_scope_insufficient'), on: HELD_BY_LEVEL })),
  { principal: 'agent-fa-m', change: 'skill', off: cell(202, 'held', null, null, 'agent_scope_insufficient'), on: HELD_BY_LEVEL },
  ...['new-agent', 'edit-agent', 'remove-agent'].map((change) => ({ principal: 'agent-fs-m', change, off: cell(202, 'held', null, null, 'agent_scope_insufficient'), on: HELD_BY_LEVEL })),
  ...ALL_CHANGES.map((change) => ({ principal: 'borrowed', change, off: cell(200, 'applied', null, null, null), on: HELD_BY_LEVEL })),
  ...['new-agent', 'edit-agent', 'remove-agent'].map((change) => ({
    principal: 'sa',
    change,
    off: cell(403, 'refused', 'service_account_scope_insufficient', AGENT, null),
    on: cell(403, 'refused', 'config_level_insufficient', AGENT, null),
  })),
];

async function send(w: Workspace, bearer: Bearer, principal: string, change: string): Promise<Answer> {
  const { token, sessionId } = await bearer();
  const body = { base: fx.headOf(w), message: `synthetic: ${change} by ${principal}`, ...CHANGES[change]!(w, principal) };
  const r = await call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, body);
  let held: Answer['held'] = null;
  // The held change the answer names: a session's (`held:<session_id>`), or with `path_access` on a person's suggestion.
  const crId = (r.body.change_request as { cr_id?: string } | undefined)?.cr_id;
  if (r.status === 202 && crId) {
    const [cr] = await db
      .select({ metadata: changeRequests.metadata, headRef: changeRequests.headRef })
      .from(changeRequests)
      .where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.crId, crId)));
    expect(cr?.headRef).toBe(sessionId ? `held:${sessionId}` : 'held:person');
    const record = (cr?.metadata as { held_change?: { reason: string; detail: string | null } } | undefined)?.held_change;
    held = record ? { reason: record.reason, detail: record.detail ?? null } : null;
  }
  return { principal, change, status: r.status, outcome: r.body.status ?? null, code: r.body.code ?? null, action: r.body.action ?? null, held };
}

describe('path_access on: the level decides (PR4); every other answer as today', () => {
  let off: Awaited<ReturnType<typeof parityWorkspace>>;
  let on: Awaited<ReturnType<typeof parityWorkspace>>;
  const answers = { off: [] as Answer[], on: [] as Answer[] };
  beforeAll(async () => {
    off = await parityWorkspace(false);
    on = await parityWorkspace(true);
  });

  // Keep the original write order on each head, with a separate deadline per principal.
  for (const principal of PRINCIPALS) {
    test(`${principal}: every change answers with the flag off and on`, async () => {
      for (const change of Object.keys(CHANGES)) {
        answers.off.push(await send(off.w, off.principals[principal]!, principal, change));
        answers.on.push(await send(on.w, on.principals[principal]!, principal, change));
      }
    });
  }

  test('every principal × every change: the same status, outcome, held reason and refusal, flag off and on, but the answers PR4 changes', () => {
    // PR4 (Drive-style Access Plan A3.1): with the flag on the level decides; each answer that differs is listed.
    const changed = answers.on.flatMap((on, i) => {
      const off = answers.off[i]!;
      const pick = (a: Answer) => ({ status: a.status, outcome: a.outcome, code: a.code, action: a.action, reason: a.held?.reason ?? null });
      return JSON.stringify(pick(on)) === JSON.stringify(pick(off)) ? [] : [{ principal: on.principal, change: on.change, off: pick(off), on: pick(on) }];
    });
    expect(changed).toEqual(PR4_CHANGES);

    // The table is not vacuous: check 2 decided for people, service accounts and agents, with the flag off.
    const at = (principal: string, change: string) => {
      const a = answers.off.find((x) => x.principal === principal && x.change === change)!;
      return { status: a.status, outcome: a.outcome, code: a.code, action: a.action, held: a.held };
    };
    // Saved: the owner and the manager everywhere; My Kortix as its owner, automerge on.
    for (const change of Object.keys(CHANGES)) {
      expect([change, at('owner', change).status, at('manager', change).status, at('borrowed', change).status]).toEqual([change, 200, 200, 200]);
    }
    // A person who writes agents only: agent files save; check 2 refuses the skill and the workflow; check 3 the root section.
    expect(at('agentw', 'new-agent')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agentw', 'remove-agent')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agentw', 'skill')).toMatchObject({ status: 403, outcome: 'refused', action: SKILL });
    expect(at('agentw', 'workflow')).toMatchObject({ status: 403, outcome: 'refused', action: FILE });
    expect(at('agentw', 'root-section')).toMatchObject({ status: 403, action: 'project.settings.write' });
    // A service account without project.agent.write: check 2 refuses a new and a removed agent file.
    expect(at('sa', 'new-agent')).toMatchObject({ status: 403, outcome: 'refused', action: AGENT });
    expect(at('sa', 'remove-agent')).toMatchObject({ status: 403, outcome: 'refused', action: AGENT });
    expect(at('sa', 'skill')).toMatchObject({ status: 200, outcome: 'applied' });
    // An agent that may automerge: check 2 holds what its list lacks and saves what it holds.
    expect(at('agent-f-m', 'skill')).toMatchObject({ status: 202, outcome: 'held', held: { reason: 'agent_scope_insufficient', detail: expect.stringContaining('skill') } });
    expect(at('agent-f-m', 'new-agent')).toMatchObject({ status: 202, held: { reason: 'agent_scope_insufficient', detail: expect.stringContaining('agent') } });
    expect(at('agent-f-m', 'workflow')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agent-fs-m', 'skill')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agent-fa-m', 'remove-agent')).toMatchObject({ status: 200, outcome: 'applied' });
    // An agent that may not automerge: held, the reason is the first check that refused (else automerge).
    expect(at('agent-f', 'skill')).toMatchObject({ status: 202, held: { reason: 'agent_scope_insufficient' } });
    expect(at('agent-fs', 'skill')).toMatchObject({ status: 202, held: { reason: 'automerge' } });
    // The route's own gates answer first, the same either way.
    expect(at('member', 'workflow').status).toBe(403);
    expect(at('viewer', 'workflow')).toMatchObject({ status: 403, action: 'project.gitops.push' });
    expect(at('agent-as', 'workflow').status).toBe(403);
    // An agent key names no session: a change it may not save cannot be held.
    expect(at('agentkey', 'workflow')).toMatchObject({ status: 200, outcome: 'applied' });
    expect(at('agentkey', 'skill')).toMatchObject({ status: 403, code: 'config_hold_needs_session' });
  });
});

describe('config grants: read only with path_access on, never a Files grant', () => {
  test('a person, a team and an agent with a config grant save where their rule reads, flag on only; a folder grant of the same path opens nothing', async () => {
    // The config object type, as the migration that lets a share write config grants will add it (role_assignments
    // names its object type in kortix.object_policies). This suite's database is its own.
    await allowConfigGrants();
    const WRITES_AGENTS = ['project.read', 'project.file.read', 'project.gitops.push', AGENT];
    const answers: Record<'off' | 'on', Array<[string, number, unknown]>> = { off: [], on: [] };
    for (const flag of ['off', 'on'] as const) {
      const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
      await db
        .update(projects)
        .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: flag === 'on' } } })
        .where(eq(projects.projectId, w.projectId));
      const granted = await personWithId(w, { actions: WRITES_AGENTS });
      const inTeam = await personWithId(w, { actions: WRITES_AGENTS });
      const filesOnly = await personWithId(w, { actions: WRITES_AGENTS });
      const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
      await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: inTeam.userId });
      const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
      await storeGrant(w, 'config', '/Config/workflows', { type: 'user', id: granted.userId }, 'write');
      await storeGrant(w, 'config', '/Config/workflows', { type: 'group', id: team!.groupId }, 'write');
      await storeGrant(w, 'folder', '/Config/workflows', { type: 'user', id: filesOnly.userId }, 'write');
      await storeGrant(w, 'config', '/Skills/triage', { type: 'service_account', id: worker }, 'write');
      // A read grant does not raise a rule that reads.
      await storeGrant(w, 'config', '/Skills', { type: 'user', id: granted.userId }, 'read');
      clearAuthorizeCaches();
      const write = async (label: string, token: string, path: string) => {
        const r = await call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
          base: fx.headOf(w),
          message: `synthetic: ${label}`,
          files: [{ path, content: `# ${label}\n` }],
          removes: [],
        });
        answers[flag].push([label, r.status, r.body.action ?? r.body.status ?? null]);
      };
      await write('user grant', granted.bearer, 'workflows/user.md');
      await write('user grant, other folder', granted.bearer, 'tools/user.ts');
      await write('read grant', granted.bearer, 'skills/triage/user.md');
      await write('team grant', inTeam.bearer, 'workflows/team.md');
      await write('folder grant', filesOnly.bearer, 'workflows/files.md');
      const { bearer } = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE, AUTOMERGE]);
      await write('agent grant', bearer.token, 'skills/triage/agent.md');
    }
    expect(answers.off).toEqual([
      ['user grant', 403, FILE],
      ['user grant, other folder', 403, FILE],
      ['read grant', 403, SKILL],
      ['team grant', 403, FILE],
      ['folder grant', 403, FILE],
      ['agent grant', 202, 'held'],
    ]);
    // PR4: a person below write suggests (202, their held change) instead of 403; a grant still saves.
    expect(answers.on).toEqual([
      ['user grant', 200, 'applied'],
      ['user grant, other folder', 202, 'held'],
      ['read grant', 202, 'held'],
      ['team grant', 200, 'applied'],
      ['folder grant', 202, 'held'],
      ['agent grant', 200, 'applied'],
    ]);
  });
});
