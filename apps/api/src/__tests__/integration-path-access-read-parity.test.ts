/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): config reads at parity through the
 * Drive-style level (Drive-style Access Plan A4.1, PR5).
 *
 * Two workspaces hold the same split config, served from their config
 * volume: `path_access` off in one, on in the other. With it on, the read
 * scope (projects/lib/project-resources.ts) asks the path level
 * (iam/path-access.ts): a path is none, and answers 404 naming no path, where
 * the agent and skill scope hides it and no config grant opens it. The agent
 * `closed` and the skill `notes` are granted to the owner only, so every
 * other account member is scoped out of them.
 *
 * Every principal reads the same 22 surfaces of both workspaces: file
 * content, raw, history and commits, the folder listing, the file search and
 * the archive, the project detail, an agent's config and capabilities, the
 * config versions. Each answer is the same with the flag off and on (the
 * status and the paths and names the body lists) but two rules: with the flag
 * on, an agent file `agents/<name>.yaml` reads as none for a principal IAM
 * closes that agent to, as the Files tree reads it (`configTreeLevels`), and
 * a person whose role lacks `project.file.read` (the member) passes the read
 * gate where the role rule reads (`/Agents`, A2.11): the scope then answers
 * by level. Today the scope leaves a split agent's own file readable. Principals: the owner, a
 * manager, a viewer (reads files), a member (no file read), a service
 * account, a governed agent session, My Kortix (a session that acts as its
 * person). The held diff and merge (`hiddenInHeldChange`) run in the suites
 * `integration-config-held-scope` and `integration-config-held-scope-fail-closed`
 * with `KORTIX_PATH_ACCESS=on`.
 *
 * No route writes a config grant yet. The second test stores some by hand
 * (`object_type = 'config'`): with the flag on, a grant to a person or a team
 * opens a path the scope hides; with it off, it opens nothing; a Files grant
 * (`object_type = 'folder'`) of the same path never opens it.
 *
 * With the flag on, the later tests prove:
 * - A read grant opens no write; a write grant opens the file save.
 * - A session never reaches its person's config grants, per credential kind.
 * - A restore that names a closed agent's file answers as for a missing file.
 * - A revert's conflict names no closed agent file.
 * - An archive that holds the agent folder is refused while an undeclared
 *   file there can be a closed agent's.
 * - A plain member pulls the config as `kortix config pull` reads it (the
 *   config versions, then each file raw): `/Agents` only, the agents IAM lets
 *   them use; a member with read grants on every top folder pulls it all
 *   (A2.11). With the flag off the pull stops at the versions' 403.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { Workspace } from './helpers/config-volume-write-refusal';
import type { AgentGrant } from '@kortix/db';
import type { Credential } from '../iam/actor';

const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, iamPolicies, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { app } = await import('../index');
const { config } = await import('../config');
const { resolveFeatureFlag } = await import('../feature-flags/registry');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { upsertResourceGrant } = await import('../iam');
const { createAccountToken } = await import('../repositories/account-tokens');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { tokenCredential } = await import('../iam/actor');
const { loadConfigPrincipal } = await import('../iam/path-access');
const { resetConfigSourceWarnings } = await import('../projects/config-source');

const fake = fakePlatinum();
const fx = heldChangeFixtures(fake, { prefix: 'kortix-read-parity-' });
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-read-parity');
  fake.install();
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
});
afterAll(() => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  fake.uninstall();
  fx.remove();
});

const agentFile = (name: string) => `agents:\n  ${name}:\n    description: Synthetic ${name}.\n    prompt: You are ${name}.\n    tools: "*"\n`;
const SKILL_MD = (name: string) => `---\nname: ${name}\ndescription: Synthetic ${name}.\n---\n\n# ${name}\n`;

/** The config of both workspaces, split: each agent in its own file, the root imports `agents/`. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ['default_agent: open', 'imports:', '  - agents/', 'skills:', '  notes: skills/notes', '  triage: skills/triage', ''].join('\n'),
  'agents/open.yaml': agentFile('open'),
  'agents/closed.yaml': agentFile('closed'),
  'agents/worker.yaml': agentFile('worker'),
  'skills/notes/SKILL.md': SKILL_MD('notes'),
  'skills/notes/references/a.md': 'Synthetic reference.\n',
  'skills/triage/SKILL.md': SKILL_MD('triage'),
  'workflows/daily.md': '# daily\n',
};

/** The surfaces every principal reads, relative to `/v1/projects/:id/`. */
const READS = [
  'files/content?path=skills/notes/SKILL.md',
  'files/content?path=skills/notes/references/a.md',
  'files/raw?path=skills/notes/SKILL.md',
  'files/history?path=skills/notes/SKILL.md',
  'commits?path=skills/notes/SKILL.md',
  'files?path=skills',
  'files?path=skills/notes',
  'files/archive?path=skills',
  'files/content?path=agents/closed.yaml',
  'files/content?path=agents/open.yaml',
  'files/raw?path=agents/closed.yaml',
  'files/history?path=agents/closed.yaml',
  'files?path=agents',
  'files/search?q=closed',
  'files/archive?path=agents',
  'files/content?path=workflows/daily.md',
  'detail',
  'agents/closed/config',
  'agents/open/config',
  'agents/closed/capabilities',
  'config/versions',
];

const PRINCIPALS = ['owner', 'manager', 'viewer', 'member', 'sa', 'agent', 'borrowed'] as const;
type Principal = (typeof PRINCIPALS)[number];

/** A new account member of `w` with `role`: a system project role, or a custom project role of `actions`. */
async function person(w: Workspace, role: { projectRole: 'manager' | 'member' } | { actions: string[] }): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`read-parity-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if ('projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  else {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `read-parity-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-read-parity' })).secretKey };
}

/** A `kortix_sa_` bearer whose project role reads the project and its files. */
async function serviceAccount(w: Workspace): Promise<string> {
  const sa = await createServiceAccount({ accountId: w.accountId, name: `read-parity-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `read-parity-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
  await db.insert(iamRoleActions).values(['project.read', 'project.file.read', 'project.gitops.read'].map((action) => ({ roleId, action })));
  await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
  clearAuthorizeCaches();
  return sa.secret;
}

/** A workspace with `CONFIG` on git and on its volume, `path_access` as given; `closed` and `notes` granted to the owner only. */
async function readWorkspace(pathAccess: boolean) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: pathAccess } } }).where(eq(projects.projectId, w.projectId));
  resetConfigSourceWarnings();
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
  expect(resolveFeatureFlag(row!.metadata, 'path_access')).toBe(pathAccess);
  for (const [resourceType, resourceId] of [['agent', 'closed'], ['skill', 'notes']] as const) {
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType, resourceId, principalType: 'member', principalId: w.owner, grantedBy: w.owner });
  }
  const manager = await person(w, { projectRole: 'manager' });
  const tokens: Record<Principal, () => Promise<string>> = {
    owner: async () => w.token,
    manager: async () => manager.token,
    viewer: async () => (await person(w, { actions: ['project.read', 'project.file.read'] })).token,
    member: async () => (await person(w, { projectRole: 'member' })).token,
    sa: async () => serviceAccount(w),
    agent: async () => (await fx.agentSession(w, w.owner, ['project.file.read', 'project.gitops.read'])).bearer.token,
    // My Kortix acts as its person: the manager, scoped out of `closed` and `notes`.
    borrowed: async () => (await fx.myKortixSession(w, manager.userId)).bearer.token,
  };
  return { w, tokens, manager };
}

/**
 * The paths and names a JSON body lists, sorted: what the scope can add or
 * take away. Ids and times differ between workspaces and are left out, so is
 * the workspace's own name, and so are the feature flags (`path_access` is
 * the one difference the two workspaces are made with).
 */
function listed(body: unknown, w: Workspace): string[] {
  const out = new Set<string>();
  const walk = (value: unknown, key: string | null) => {
    if (key && /feature|flag/i.test(key)) return;
    if (Array.isArray(value)) value.forEach((v) => walk(v, key));
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k);
    else if (typeof value === 'string' && (key === 'path' || key === 'name' || key === 'agent' || key === 'slug')) out.add(`${key}=${value.replaceAll(w.label, '<workspace>')}`);
  };
  walk(body, null);
  return [...out].sort();
}

/** One read as the parity compares it: the status, and what the body lists (JSON) or its text. */
async function readAs(w: Workspace, token: string, read: string): Promise<[string, number, unknown]> {
  const res = await app.request(`/v1/projects/${w.projectId}/${read}`, { headers: { Authorization: `Bearer ${token}` } });
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('json')) return [read, res.status, listed(await res.json(), w)];
  if (read.startsWith('files/archive')) {
    await res.arrayBuffer();
    return [read, res.status, null];
  }
  return [read, res.status, await res.text()];
}

/**
 * The agents IAM closes to each principal: `closed` is granted to the owner
 * only; an agent no grant row names is open to the manager tier only (the
 * `agent` object policy). The owner, a service account and a governed agent
 * session are not scoped.
 */
const CLOSED_AGENTS: Record<Principal, string[]> = {
  owner: [],
  sa: [],
  agent: [],
  manager: ['closed'],
  borrowed: ['closed'],
  viewer: ['closed', 'open', 'worker'],
  member: ['closed', 'open', 'worker'],
};

/** A read of one agent file: the file's content, raw bytes or history. */
const AGENT_FILE_READ = /^files\/(content|raw|history)\?path=agents\/([^/]+)\.yaml$/;

/**
 * What a flag-off answer becomes with the flag on, for `principal`: a read of
 * the file of an agent IAM closes to it answers as for a missing file (`missing`,
 * by read); an archive that holds one is refused (403); a listing leaves it
 * out. Every other answer is the flag-off answer.
 */
function withAgentFileRule(principal: Principal, answer: [string, number, unknown], missing: Record<string, [number, unknown]>): [string, number, unknown] {
  const [read, status, body] = answer;
  const closed = CLOSED_AGENTS[principal];
  if (status !== 200 || closed.length === 0) return answer;
  const single = AGENT_FILE_READ.exec(read);
  if (single) return closed.includes(single[2]!) ? [read, ...missing[single[1]!]!] : answer;
  if (read === 'files/archive?path=agents') return [read, 403, []];
  const closedFiles = new Set(closed.map((name) => `path=agents/${name}.yaml`));
  return Array.isArray(body) ? [read, status, body.filter((entry) => !closedFiles.has(entry))] : answer;
}

/**
 * A2.11: with the flag on, a person whose role lacks `project.file.read` (the
 * member) passes the read gate where the role rule reads: an agent file, a
 * listing or a search of `/Agents`, the config versions. The scope then
 * answers by level. This member is closed to every agent, so an agent file
 * reads as missing and the listing, the search and the versions list no path.
 * `/Skills` and `/Config` stay 403: the rule gives the member none there.
 */
const LEVEL_OPENED: Record<string, [number, unknown]> = {
  'files/content?path=agents/closed.yaml': [404, []],
  'files/content?path=agents/open.yaml': [404, []],
  'files/raw?path=agents/closed.yaml': [404, []],
  'files/history?path=agents/closed.yaml': [404, []],
  'files?path=agents': [200, []],
  'files/search?q=closed': [200, []],
  'config/versions': [200, []],
};

/** What a flag-off answer becomes with the flag on for the member ({@link LEVEL_OPENED}); every other answer as {@link withAgentFileRule}. */
function withLevelRule(principal: Principal, answer: [string, number, unknown], missing: Record<string, [number, unknown]>): [string, number, unknown] {
  const [read, status] = answer;
  const opened = LEVEL_OPENED[read];
  if (principal === 'member' && status === 403 && opened) return [read, ...opened];
  return withAgentFileRule(principal, answer, missing);
}

describe('path_access on: config reads answer through the level, exactly as today but for the agent files of closed agents and the member\'s /Agents', () => {
  test('every principal × every read surface: the same status and the same listed paths, flag off and on, but the agent file rule', async () => {
    const off = await readWorkspace(false);
    const on = await readWorkspace(true);
    const answers: Record<'off' | 'on', Array<[Principal, ...[string, number, unknown]]>> = { off: [], on: [] };
    for (const principal of PRINCIPALS) {
      const tokens = { off: await off.tokens[principal](), on: await on.tokens[principal]() };
      for (const read of READS) {
        answers.off.push([principal, ...(await readAs(off.w, tokens.off, read))]);
        answers.on.push([principal, ...(await readAs(on.w, tokens.on, read))]);
      }
    }
    // A hidden agent file answers as a missing one: 404, and the same body.
    const manager = await on.tokens.manager();
    const missing: Record<string, [number, unknown]> = {};
    for (const kind of ['content', 'raw']) {
      const [, status, body] = await readAs(on.w, manager, `files/${kind}?path=agents/none.yaml`);
      missing[kind] = [status, body];
    }
    // History has no "missing" answer (an unknown path has no commits): a hidden path is 404 there, as for a hidden skill.
    missing.history = [404, []];
    expect(missing).toEqual({ content: [404, []], raw: [404, []], history: [404, []] });
    const expected = answers.off.map(([principal, ...answer]): [Principal, string, number, unknown] => [principal, ...withLevelRule(principal, answer, missing)]);
    expect(answers.on).toEqual(expected);

    // The table is not vacuous: the scope hid paths from some principals and not from others, with the flag on.
    const status = (principal: Principal, read: string) => answers.on.find(([p, r]) => p === principal && r === read)![2];
    const statusOff = (principal: Principal, read: string) => answers.off.find(([p, r]) => p === principal && r === read)![2];
    const body = (principal: Principal, read: string) => answers.on.find(([p, r]) => p === principal && r === read)![3];
    // The owner, a service account and an agent session are not scoped.
    for (const principal of ['owner', 'sa', 'agent'] as const) {
      expect([principal, status(principal, READS[0]!), status(principal, 'files/archive?path=skills'), status(principal, 'agents/closed/config')]).toEqual([principal, 200, 200, 200]);
    }
    // An account member is: 404 on every read of the hidden skill, 403 on the archive that holds it, 404 on the hidden agent by name.
    for (const principal of ['manager', 'viewer', 'borrowed'] as const) {
      expect([principal, ...READS.slice(0, 5).map((read) => status(principal, read)), status(principal, 'files/archive?path=skills')]).toEqual([principal, 404, 404, 404, 404, 404, 403]);
      expect([principal, status(principal, 'agents/closed/config'), status(principal, 'files/content?path=workflows/daily.md')]).toEqual([principal, 404, 200]);
      // Today the scope hides no file of a split agent: its own file holds its block, as the shared manifest
      // did, and stays readable. With the flag on, the file of an agent IAM closes is none: 404 by content,
      // raw and history, 403 on the archive that holds it, left out of the listing and the search.
      const agentFile = ['files/content?path=agents/closed.yaml', 'files/raw?path=agents/closed.yaml', 'files/history?path=agents/closed.yaml', 'files/archive?path=agents'];
      expect([principal, ...agentFile.map((read) => statusOff(principal, read))]).toEqual([principal, 200, 200, 200, 200]);
      expect([principal, ...agentFile.map((read) => status(principal, read))]).toEqual([principal, 404, 404, 404, 403]);
      expect([principal, body(principal, 'files?path=agents'), body(principal, 'files/search?q=closed')]).toEqual([
        principal,
        CLOSED_AGENTS[principal].includes('open') ? [] : ['path=agents/open.yaml', 'path=agents/worker.yaml'],
        [],
      ]);
    }
    // The manager tier reads an agent no grant row names; a viewer, a member-tier role, does not.
    expect([status('manager', 'files/content?path=agents/open.yaml'), status('viewer', 'files/content?path=agents/open.yaml')]).toEqual([200, 404]);
    // A member reads no file in `/Config` or `/Skills`: the route's own gate answers first, the same either way. In
    // `/Agents` the role rule reads: off 403, on the level's answer (A2.11).
    expect(status('member', 'files/content?path=workflows/daily.md')).toBe(403);
    expect(status('member', 'files?path=skills')).toBe(403);
    expect([statusOff('member', 'config/versions'), status('member', 'config/versions')]).toEqual([403, 200]);
    expect([statusOff('member', 'files?path=agents'), status('member', 'files?path=agents')]).toEqual([403, 200]);
    // A 404 names no path: the body of a hidden file is the body of a missing one.
    const hidden = await readAs(on.w, manager, READS[0]!);
    const none = await readAs(on.w, manager, 'files/content?path=skills/notes/none.md');
    expect([hidden[1], hidden[2]]).toEqual([none[1], none[2]]);
    // Every principal reads every surface twice (flag off and on). The 30 s default
    // passed on dev and timed out on a loaded release runner (lane 2x slower, 2026-12-11).
  }, 90_000);
});

/** Store one grant of `level` on `path` of `w`, as a share would: `config` (the config tree) or `folder` (Files). */
async function storeGrant(w: Workspace, objectType: 'config' | 'folder', path: string, principal: { type: 'user' | 'group'; id: string }, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, ${principal.type}, ${principal.id}, r.role_id, 'project', ${w.projectId}, ${objectType}, ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

describe('config grants open a path the scope hides: with path_access on only, never a Files grant', () => {
  test('a person and a team with a read grant read the hidden skill and agent; off they get 404; a folder grant of the same path opens nothing', async () => {
    // The config object type, as the migration that lets a share write config grants will add it
    // (role_assignments names its object type in kortix.object_policies). This suite's database is its own.
    await db.execute(sql`
      insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
      values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
    const reads = ['files/content?path=skills/notes/SKILL.md', 'files/content?path=skills/notes/references/a.md', 'files/history?path=skills/notes/SKILL.md', 'files/archive?path=skills', 'files/content?path=agents/closed.yaml', 'files/raw?path=agents/closed.yaml', 'agents/closed/config'];
    const answers: Record<'off' | 'on', Record<string, number[]>> = { off: {}, on: {} };
    for (const flag of ['off', 'on'] as const) {
      const { w } = await readWorkspace(flag === 'on');
      const viewer = ['project.read', 'project.file.read'];
      const granted = await person(w, { actions: viewer });
      const inTeam = await person(w, { actions: viewer });
      const filesOnly = await person(w, { actions: viewer });
      const oneFile = await person(w, { actions: viewer });
      const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
      await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: inTeam.userId });
      for (const path of ['/Skills/notes', '/Agents/closed.yaml']) {
        await storeGrant(w, 'config', path, { type: 'user', id: granted.userId }, 'read');
        await storeGrant(w, 'config', path, { type: 'group', id: team!.groupId }, 'read');
        await storeGrant(w, 'folder', path, { type: 'user', id: filesOnly.userId }, 'read');
      }
      // One file of the skill: that file opens; the folder, its other files and its archive stay closed.
      await storeGrant(w, 'config', '/Skills/notes/SKILL.md', { type: 'user', id: oneFile.userId }, 'read');
      clearAuthorizeCaches();
      for (const [label, who] of [['user grant', granted], ['team grant', inTeam], ['folder grant', filesOnly], ['one file', oneFile]] as const) {
        const statuses: number[] = [];
        for (const read of reads) statuses.push((await readAs(w, who.token, read))[1]);
        answers[flag][label] = statuses;
      }
    }
    // Today the agent's own file reads (200, see the parity test); its config by name does not.
    expect(answers.off).toEqual({ 'user grant': [404, 404, 404, 403, 200, 200, 404], 'team grant': [404, 404, 404, 403, 200, 200, 404], 'folder grant': [404, 404, 404, 403, 200, 200, 404], 'one file': [404, 404, 404, 403, 200, 200, 404] });
    // With the flag on, the agent file is none too, but where a config grant opens it.
    const closed = [404, 404, 404, 403, 404, 404, 404];
    expect(answers.on).toEqual({
      'user grant': [200, 200, 200, 200, 200, 200, 200],
      'team grant': [200, 200, 200, 200, 200, 200, 200],
      'folder grant': closed,
      'one file': [200, 404, 200, 403, 404, 404, 404],
    });
  });
});

/** The `config` object type, as the migration that lets a share write config grants will add it. This suite's database is its own. */
async function configObjectType() {
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
}

describe('a read config grant never opens a write: only a grant at write or above does (path_access on)', () => {
  // An agent file (`agents/<name>.yaml`) is hidden from reads only: its write keeps the rule of the flag off (A2.2
  // parity, integration-path-access-parity.test.ts), so no grant decides it here.
  test('a manager scoped out of `closed` and `notes` with read grants gets the answer of no grant on every write by path and by name; with a write grant the file save passes', async () => {
    await configObjectType();
    const { w } = await readWorkspace(true);
    // `agent-directory/:name/pause` needs `channels`.
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: true, channels: true } } }).where(eq(projects.projectId, w.projectId));
    const [row] = await db.select({ defaultBranch: projects.defaultBranch }).from(projects).where(eq(projects.projectId, w.projectId));
    const none = await person(w, { projectRole: 'manager' });
    const reader = await person(w, { projectRole: 'manager' });
    const writer = await person(w, { projectRole: 'manager' });
    for (const path of ['/Skills/notes', '/Agents/closed.yaml']) {
      await storeGrant(w, 'config', path, { type: 'user', id: reader.userId }, 'read');
      await storeGrant(w, 'config', path, { type: 'user', id: writer.userId }, 'write');
    }
    clearAuthorizeCaches();
    const send = async (token: string, method: string, route: string, body: unknown) => {
      const res = await app.request(`/v1/projects/${w.projectId}/${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return [res.status, await res.json()] as const;
    };
    // The head's text of one file, as the owner reads it.
    const text = async (path: string) => {
      const res = await app.request(`/v1/projects/${w.projectId}/files/content?path=${path}`, { headers: { Authorization: `Bearer ${w.token}` } });
      return ((await res.json()) as { content: string }).content;
    };
    // A save names the revision it replaces (git's blob id of the head's text).
    const save = async (path: string, content: string) => {
      const was = await text(path);
      const bytes = Buffer.from(was, 'utf8');
      const expected = createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
      return { path, content, ref: row!.defaultBranch, expected_revision: expected };
    };
    const WRITES: Array<[string, string, unknown]> = [
      ['PUT', 'files/content', await save('skills/notes/SKILL.md', 'Synthetic edit.\n')],
      ['POST', 'config/changes', { base: fx.headOf(w), message: 'synthetic: edit', files: [{ path: 'skills/notes/references/a.md', content: 'Synthetic edit.\n' }], removes: [] }],
      ['PUT', 'agents/closed/config', { behavior: { prompt: 'Synthetic edit.' } }],
      ['PUT', 'default-agent', { agent: 'closed' }],
      ['PUT', 'agents/closed/scope', { env: 'all' }],
      ['PUT', 'model-defaults', { scope: 'agent', agentName: 'closed', model: 'synthetic/model' }],
      ['POST', 'agent-directory/closed/pause', { paused: true }],
    ];
    const head = () => text('skills/notes/SKILL.md');
    const before = await head();
    const answers: Array<[string, string, number]> = [];
    for (const [method, route, body] of WRITES) {
      const unopened = await send(none.token, method, route, body);
      answers.push([method, route, unopened[0]]);
      const readGranted = await send(reader.token, method, route, body);
      // The read grant changes no write answer: the answer of a caller the scope hides the object from
      // (404, or the route's answer for an undeclared name: 400 for a skill folder and the default agent, 409 for a pin).
      expect([method, route, readGranted]).toEqual([method, route, unopened]);
      expect([method, route, [400, 404, 409].includes(unopened[0])]).toEqual([method, route, true]);
      // Not a refused body: the request reached the scope.
      expect([method, route, JSON.stringify(unopened[1]).includes('expected_revision')]).toEqual([method, route, false]);
    }
    expect(answers).toEqual([
      ['PUT', 'files/content', 404],
      ['POST', 'config/changes', 404],
      ['PUT', 'agents/closed/config', 404],
      ['PUT', 'default-agent', 400],
      ['PUT', 'agents/closed/scope', 404],
      ['PUT', 'model-defaults', 409],
      ['POST', 'agent-directory/closed/pause', 404],
    ]);
    // Nothing was written, and the read grant still reads.
    expect(await head()).toEqual(before);
    expect((await readAs(w, reader.token, 'files/content?path=skills/notes/SKILL.md'))[1]).toBe(200);
    // A write grant opens the save (and IAM's skill write, which a manager holds, decides the rest).
    const saved = await send(writer.token, 'PUT', 'files/content', await save('skills/notes/SKILL.md', 'Synthetic edit.\n'));
    expect(saved[0]).toBe(200);
    expect(await head()).toBe('Synthetic edit.\n');
  });
});

describe("a session never reaches its person's config grants (AD12): per credential kind", () => {
  test('a person and their PAT reach their user and team grants; a session-bound PAT, My Kortix and an ungoverned agent session reach none; an activated or governed agent session, an agent key and a service account reach their service account grants only', async () => {
    await configObjectType();
    const { w } = await readWorkspace(true);
    const ana = await person(w, { projectRole: 'manager' });
    const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: ana.userId });
    const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    await storeGrant(w, 'config', '/Skills/notes', { type: 'user', id: ana.userId }, 'read');
    await storeGrant(w, 'config', '/Agents/closed.yaml', { type: 'group', id: team!.groupId }, 'read');
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${w.accountId}, 'service_account', ${worker}, r.role_id, 'project', ${w.projectId}, 'config', '/Config/workflows', 'manual'
        from kortix.roles r where r.account_id is null and r.key = 'folder-reader'`);
    clearAuthorizeCaches();
    const actor = (credential: Credential) => ({ userId: ana.userId, accountId: w.accountId, credential, ctx: {} });
    const sessionId = crypto.randomUUID();
    const agentSession = (fields: Partial<Extract<Credential, { kind: 'agent_session' }>>): Credential => ({
      kind: 'agent_session',
      tokenId: crypto.randomUUID(),
      projectId: w.projectId,
      sessionId,
      agentGrant: null,
      serviceAccountId: worker,
      activated: false,
      ...fields,
    });
    const pat = async (opts: { sessionId?: string; agentGrant?: AgentGrant }) => {
      const token = await createAccountToken({ accountId: w.accountId, userId: ana.userId, projectId: w.projectId, name: 'synthetic-kinds', ...opts });
      return tokenCredential(token.tokenId, w.accountId, opts.sessionId ?? null);
    };
    const myKortix = await fx.myKortixSession(w, ana.userId);
    const kinds: Array<[string, Credential]> = [
      ['person (browser)', { kind: 'jwt' }],
      ['person PAT', await pat({})],
      ['session-bound PAT', await pat({ sessionId: myKortix.sessionId })],
      ['My Kortix', await tokenCredential(myKortix.tokenId, w.accountId, myKortix.sessionId)],
      ['ungoverned agent session', agentSession({})],
      ['activated agent session', agentSession({ activated: true })],
      ['governed agent session', agentSession({ agentPrincipal: true })],
      ['agent key', agentSession({ serviceAccountKey: true, sessionId: null })],
      ['service account', { kind: 'service_account', serviceAccountId: worker }],
    ];
    const reached: Record<string, [string, string[]]> = {};
    for (const [label, credential] of kinds) {
      const principal = await loadConfigPrincipal(actor(credential), w.projectId);
      reached[label] = [principal.kind, principal.grants.map((g) => g.path).sort()];
    }
    expect(reached).toEqual({
      'person (browser)': ['person', ['/Agents/closed.yaml', '/Skills/notes']],
      'person PAT': ['person', ['/Agents/closed.yaml', '/Skills/notes']],
      'session-bound PAT': ['borrowed', []],
      'My Kortix': ['borrowed', []],
      'ungoverned agent session': ['borrowed', []],
      // Activated: IAM authorizes it as its service account, so it acts as its agent (PR4 decision on AD26).
      'activated agent session': ['agent', ['/Config/workflows']],
      'governed agent session': ['agent', ['/Config/workflows']],
      'agent key': ['service_account', ['/Config/workflows']],
      'service account': ['service_account', ['/Config/workflows']],
    });
    // Over HTTP: Ana reads the skill her grant opens; her My Kortix session and her session-bound PAT get 404.
    const sessionPat = await createAccountToken({ accountId: w.accountId, userId: ana.userId, projectId: w.projectId, sessionId: myKortix.sessionId, name: 'synthetic-session-pat' });
    const read = 'files/content?path=skills/notes/SKILL.md';
    expect([(await readAs(w, ana.token, read))[1], (await readAs(w, myKortix.bearer.token, read))[1], (await readAs(w, sessionPat.secretKey, read))[1]]).toEqual([200, 404, 404]);
  });
});

describe('path_access on: a write answer never tells a closed agent file apart from a missing one', () => {
  /** One request as `token`, relative to `/v1/projects/:id/`: the status and the JSON body. */
  const send = async (w: Workspace, token: string, method: string, route: string, body?: unknown) => {
    const res = await app.request(`/v1/projects/${w.projectId}/${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return [res.status, (await res.json()) as Record<string, unknown>] as const;
  };

  test('a member scoped out of `closed` restoring agents/closed.yaml gets the answer for a file no version holds; the owner restores it', async () => {
    const { w } = await readWorkspace(true);
    const member = await person(w, { actions: ['project.read', 'project.file.read', 'project.gitops.push'] });
    const version = fx.headOf(w);
    const restore = (token: string, path: string) => send(w, token, 'POST', 'config/restore', { version, paths: [path] });
    const closed = await restore(member.token, 'agents/closed.yaml');
    const missing = await restore(member.token, 'agents/nobody.yaml');
    expect(closed[0]).toBe(400);
    expect([closed[0], JSON.stringify(closed[1]).replaceAll('agents/closed.yaml', 'agents/nobody.yaml')]).toEqual([missing[0], JSON.stringify(missing[1])]);
    expect(missing[1]).toMatchObject({ code: 'config_path_not_found', paths: ['agents/nobody.yaml'] });
    // The owner reads the file: the restore of the head's own bytes saves nothing.
    expect(await restore(w.token, 'agents/closed.yaml')).toEqual([200, expect.objectContaining({ status: 'applied', noop: true })]);
  });

  test("a revert whose conflict holds agents/closed.yaml: the member's 409 names only the file it reads; the owner's names both", async () => {
    const { w } = await readWorkspace(true);
    const member = await person(w, { actions: ['project.read', 'project.file.read', 'project.gitops.push'] });
    const save = async (tag: string) => {
      const [status, body] = await send(w, w.token, 'POST', 'config/changes', {
        base: fx.headOf(w),
        message: `synthetic: ${tag}`,
        files: [
          { path: 'agents/closed.yaml', content: agentFile('closed').replace('Synthetic closed.', `Synthetic closed ${tag}.`) },
          { path: 'workflows/daily.md', content: `# daily ${tag}\n` },
        ],
        removes: [],
      });
      expect(status).toBe(200);
      return (body.version as { id: string }).id;
    };
    const first = await save('v1');
    await save('v2');
    const revert = (token: string) => send(w, token, 'POST', `config/versions/${first}/revert`, {});
    const [status, body] = await revert(member.token);
    expect([status, body.code, body.files]).toEqual([409, 'config_conflict', ['workflows/daily.md']]);
    expect(JSON.stringify(body)).not.toContain('closed');
    const [ownerStatus, ownerBody] = await revert(w.token);
    expect([ownerStatus, ownerBody.files]).toEqual([409, ['agents/closed.yaml', 'workflows/daily.md']]);
  });

  test('an archive of agents/ that holds an undeclared file of a closed agent: 403 with the flag on; 200 with it off, as today', async () => {
    // `agents/closed.yaml` declares no agent: the denier never lists it, and IAM closes the name `closed` to the manager.
    const undeclared = { ...CONFIG, 'agents/closed.yaml': 'agents: {}\n' };
    const answers: Record<'off' | 'on', Array<[string, number]>> = { off: [], on: [] };
    for (const flag of ['off', 'on'] as const) {
      const w = await fx.workspace('on', { main: undeclared, volume: undeclared });
      await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: flag === 'on' } } }).where(eq(projects.projectId, w.projectId));
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'closed', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
      const manager = await person(w, { projectRole: 'manager' });
      for (const read of ['files/archive?path=agents', 'files/archive?path=workflows', 'files/content?path=agents/closed.yaml', 'files/content?path=agents/open.yaml']) {
        answers[flag].push([read, (await readAs(w, manager.token, read))[1]]);
      }
    }
    expect(answers).toEqual({
      off: [
        ['files/archive?path=agents', 200],
        ['files/archive?path=workflows', 200],
        ['files/content?path=agents/closed.yaml', 200],
        ['files/content?path=agents/open.yaml', 200],
      ],
      on: [
        ['files/archive?path=agents', 403],
        ['files/archive?path=workflows', 200],
        ['files/content?path=agents/closed.yaml', 404],
        ['files/content?path=agents/open.yaml', 200],
      ],
    });
  });
});

describe('path_access on: a person without project.file.read pulls the config their level reads (A2.11)', () => {
  /** A pull as `kortix config pull` reads it: the head (`config/versions?limit=1`), its files, then each file raw at the head. */
  async function pull(w: Workspace, token: string) {
    const get = (route: string) => app.request(`/v1/projects/${w.projectId}/${route}`, { headers: { Authorization: `Bearer ${token}` } });
    const list = await get('config/versions?limit=1');
    if (list.status !== 200) return { status: list.status, code: ((await list.json()) as { code?: string }).code };
    const { head } = (await list.json()) as { head: string };
    const detail = await get(`config/versions/${encodeURIComponent(head)}`);
    expect(detail.status).toBe(200);
    const { files } = (await detail.json()) as { files: Array<{ path: string }> };
    const raw: Record<string, number> = {};
    for (const { path } of files) raw[path] = (await get(`files/raw?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(head)}`)).status;
    // What the pull never lists stays closed by path too.
    const unlisted: Record<string, number> = {};
    for (const path of Object.keys(CONFIG).filter((p) => !(p in raw))) {
      unlisted[path] = (await get(`files/raw?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(head)}`)).status;
    }
    return { status: 200, files: files.map((f) => f.path).sort(), raw, unlisted };
  }

  test('a plain member pulls /Agents only, the agents IAM lets them use; with read grants on every top folder, everything; flag off: 403', async () => {
    await configObjectType();
    const answers: Record<'off' | 'on', Record<string, unknown>> = { off: {}, on: {} };
    for (const flag of ['off', 'on'] as const) {
      const { w } = await readWorkspace(flag === 'on');
      const plain = await person(w, { projectRole: 'member' });
      const reader = await person(w, { projectRole: 'member' });
      // The plain member may use the agent `open`: IAM closes every other agent and the `notes` skill to the member tier.
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'open', principalType: 'member', principalId: plain.userId, grantedBy: w.owner });
      for (const top of ['/Agents', '/Skills', '/Config']) await storeGrant(w, 'config', top, { type: 'user', id: reader.userId }, 'read');
      clearAuthorizeCaches();
      answers[flag] = { plain: await pull(w, plain.token), reader: await pull(w, reader.token) };
    }
    // Flag off: a member reads no file, as today.
    expect(answers.off).toEqual({ plain: { status: 403, code: 'project_role_insufficient' }, reader: { status: 403, code: 'project_role_insufficient' } });
    const every = Object.keys(CONFIG).sort();
    expect(answers.on).toEqual({
      plain: {
        status: 200,
        files: ['agents/open.yaml'],
        raw: { 'agents/open.yaml': 200 },
        // A closed agent's file answers as a missing one; `/Skills` and `/Config` refuse at the gate.
        unlisted: {
          'kortix.yaml': 403,
          'agents/closed.yaml': 404,
          'agents/worker.yaml': 404,
          'skills/notes/SKILL.md': 403,
          'skills/notes/references/a.md': 403,
          'skills/triage/SKILL.md': 403,
          'workflows/daily.md': 403,
        },
      },
      reader: { status: 200, files: every, raw: Object.fromEntries(every.map((path) => [path, 200])), unlisted: {} },
    });
  });
});
