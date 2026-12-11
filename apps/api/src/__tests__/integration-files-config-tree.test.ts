/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the workspace config in its Files tree
 * (Drive-style Access Plan A2.1, PR6a).
 *
 * With `path_access` on and the config volume serving the workspace, the
 * Files routes (`/v1/drives/:driveId/…`) show three top folders over the
 * config volume's head: `/Agents` (one `<name>.yaml` per agent), `/Skills`
 * and `/Config` (every other config file, `kortix.yaml` included). Each path
 * answers at the caller's level: the one read rule of the raw config file
 * routes (projects/lib/project-resources.ts `configTreeLevels`), so a path
 * is none in the tree exactly where `GET /projects/:id/files/content`
 * answers 404. A path at level none is absent from a listing and answers
 * 404. Reads serve the head's bytes.
 * A write goes through the config write path as the caller: a person with
 * write saves a new config version (200), an agent session's change is held
 * for a person (202, the write path's body unchanged), a person below write
 * gets the write path's refusal. The write path asks the caller's write
 * scope: a path of a skill IAM closes opens to a write only with a config
 * grant at write. Nothing moves between the config tree and the Drive (409
 * `files_move_crosses_config`).
 *
 * Reserved names (decision AD30): turning `path_access` on refuses with 409
 * `files_reserved_name_taken`, naming the folders, while the Drive holds a
 * top-level `Agents`, `Skills` or `Config` in any case, and the flag stays
 * off. While it is on, the Drive routes refuse to create, rename, move or
 * share into those names. With the flag off, Files is the Drive's, as
 * before.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { browserSession } = await import('./helpers/browser-session');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, drives, iamRoleActions, iamRoles, platformUserRoles, projectSessions, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');
const { bustVolumeListCache } = await import('../drives/volumes');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('files-config-tree');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-files-config-' });
const OPERATOR = crypto.randomUUID();
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-files-config-tree');
  fake.install();
  // As Platinum: a listing names the folders too (the Files root lists the Drive's top folders).
  fake.pagesListings = true;
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
  // The config object type, as the migration that lets a share write config grants will add it. This suite's database is its own.
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
});
afterAll(async () => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  await operator?.dispose();
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const FILE_WRITE = 'project.file.write';
/** What every agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
const AGENT_READS = ['project.file.read', 'project.gitops.read'];

const agentFile = (name: string, description: string) =>
  `agents:\n  ${name}:\n    description: ${description}\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');
const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';
const DAILY = '# daily\n\nA synthetic workflow.\n';

/** A split config: the root imports `agents/`, one agent file, one skill, one workflow. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.').replace('kortix_permissions: []', `kortix_permissions: [project.agent.write, ${FILE_WRITE}]`),
  'skills/triage/SKILL.md': SKILL_MD,
  'workflows/daily.md': DAILY,
};

/** A workspace with `CONFIG` on git and its volume, `config_volume` on, `path_access` as given, automerge off (an agent's change is held). */
async function treeWorkspace(pathAccess: boolean, files: Record<string, string> = CONFIG) {
  const w = await fx.workspace('on', { main: files, volume: files });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, path_access: pathAccess } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

/** The project's drive, its volume in the fake holding `files` (path → content, no leading `/`) at one version. */
async function driveOf(w: Workspace, files: Record<string, string>) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: volume, platinumVolumeId: volume }).where(eq(drives.driveId, drive.driveId));
  // The Drive reads its head with no `at`: the fake keys that version as ''.
  fake.volumes.set(volume, new Map([['', new Map(Object.entries(files))]]));
  return { driveId: drive.driveId, volume };
}

/** A new account member of `w` with no project role (a member), or a custom project role of `actions`, and their bearer. */
async function member(w: Workspace, actions?: string[]): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`files-tree-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (actions) {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `files-tree-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-files-member' })).secretKey };
}

/** Store a config grant of `level` on tree path `path` for a person, as a share will. */
async function storeConfigGrant(w: Workspace, path: string, userId: string, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, 'user', ${userId}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

/** One Files request: status, headers and the body (JSON, else text). */
async function files(token: string, method: string, path: string, init: { body?: string | Uint8Array; json?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...init.headers };
  let body: BodyInit | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  } else if (init.body !== undefined) {
    body = init.body as BodyInit;
  }
  const res = await app.request(`/v1/drives/${path}`, { method, headers, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json: json ?? {} };
}

const q = encodeURIComponent;
type Entry = { path: string; name: string; type: string; size: number; access: string };
const entriesOf = (r: { json: Record<string, unknown> }) => (r.json.entries as Entry[]).map((e) => ({ path: e.path, type: e.type, access: e.access }));
const configTops = (r: { json: Record<string, unknown> }) => entriesOf(r).filter((e) => ['/Agents', '/Skills', '/Config'].includes(e.path));

/** One read of the raw project routes (`/v1/projects/:id/<read>`): its status, its body, and the paths a JSON body lists. */
async function rawRead(w: Workspace, token: string, read: string): Promise<{ status: number; body: Record<string, unknown>; paths: string[] }> {
  const res = await app.request(`/v1/projects/${w.projectId}/${read}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = (res.headers.get('content-type') ?? '').includes('json') ? ((await res.json()) as Record<string, unknown>) : { text: await res.text() };
  const paths = new Set<string>();
  const walk = (value: unknown, key: string | null) => {
    if (Array.isArray(value)) value.forEach((v) => walk(v, key));
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, k);
    else if (key === 'path' && typeof value === 'string') paths.add(value);
  };
  walk(body, null);
  return { status: res.status, body, paths: [...paths].sort() };
}

/** One save through the raw config route (`POST /v1/projects/:id/config/changes`) on the head: its status and JSON body. */
async function rawWrite(w: Workspace, token: string, path: string, content: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request(`/v1/projects/${w.projectId}/config/changes`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ files: [{ path, content }], removes: [], base: fx.headOf(w), message: 'Synthetic save.' }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/**
 * `CONFIG` with a second agent (its prompt the one file of `prompts/`) and a second skill: `closed` and `notes` are the
 * owner's only (IAM closes them to every other member).
 */
const SCOPED: Record<string, string> = {
  ...CONFIG,
  'kortix.yaml': ROOT.replace('  triage: skills/triage\n', '  triage: skills/triage\n  notes: skills/notes\n'),
  'agents/closed.yaml': agentFile('closed', 'Synthetic closed.').replace('    tools:', '    prompt_file: prompts/closed.md\n    tools:'),
  'prompts/closed.md': 'You are a synthetic closed agent.\n',
  'skills/notes/SKILL.md': SKILL_MD.replaceAll('triage', 'notes'),
  'skills/notes/references/a.md': 'Synthetic reference.\n',
};

/** The Files path of config path `path` in the tree, for the root manifest `kortix.yaml` (iam/path-access.ts `treePath`). */
const treeOf = (path: string) => (path.startsWith('agents/') ? `/Agents/${path.slice(7)}` : path.startsWith('skills/') ? `/Skills/${path.slice(7)}` : `/Config/${path}`);

async function storedOverrides(projectId: string) {
  const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, projectId));
  return (row?.metadata as { experimental?: Record<string, unknown> } | null)?.experimental;
}

async function operatorPut(projectId: string, feature: string, enabled: boolean | null) {
  const res = await app.request(`/v1/admin/api/projects/${projectId}/features`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ feature, enabled }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('path_access on: the config in the Files tree, at the caller\'s level', () => {
  test('the owner sees /Agents, /Skills and /Config over the volume head, and reads its bytes', async () => {
    const w = await treeWorkspace(true);
    const { driveId } = await driveOf(w, { 'team/a.md': 'team notes\n' });

    const root = await files(w.token, 'GET', `${driveId}/files?path=/`);
    expect(root.status).toBe(200);
    expect(configTops(root)).toEqual([
      { path: '/Agents', type: 'dir', access: 'manage' },
      { path: '/Skills', type: 'dir', access: 'write' },
      { path: '/Config', type: 'dir', access: 'write' },
    ]);
    // The Drive's own folders stay beside them.
    expect(entriesOf(root).map((e) => e.path)).toContain('/team');

    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([{ path: '/Agents/worker.yaml', type: 'file', access: 'manage' }]);
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Skills`))).toEqual([{ path: '/Skills/triage', type: 'dir', access: 'write' }]);
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Config`))).toEqual([
      { path: '/Config/kortix.yaml', type: 'file', access: 'write' },
      { path: '/Config/workflows', type: 'dir', access: 'write' },
    ]);

    const head = fx.headOf(w);
    for (const [tree, path] of [
      ['/Agents/worker.yaml', 'agents/worker.yaml'],
      ['/Skills/triage/SKILL.md', 'skills/triage/SKILL.md'],
      ['/Config/kortix.yaml', 'kortix.yaml'],
    ] as const) {
      const read = await files(w.token, 'GET', `${driveId}/files/content?path=${q(tree)}`);
      expect(read.status).toBe(200);
      expect(read.text).toBe(fx.fileAtHead(w, path)!);
      expect(read.headers.get('etag')).toBe(`"${head}"`);
    }
    // A path no config file maps to: 404.
    expect((await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/missing.yaml')}`)).status).toBe(404);
  });

  test('a member sees only what their level allows; a hand-stored config grant opens a path', async () => {
    const w = await treeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    const m = await member(w);

    // A member reads `/Agents` (`project.read`), and in it the agents IAM opens to them; `/Skills` and `/Config` need `project.file.read`.
    const root = await files(m.token, 'GET', `${driveId}/files?path=/`);
    expect(root.status).toBe(200);
    expect(configTops(root)).toEqual([{ path: '/Agents', type: 'dir', access: 'read' }]);
    expect(entriesOf(await files(m.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([]);
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Agents/worker.yaml')}`)).status).toBe(404);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: m.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect(entriesOf(await files(m.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([{ path: '/Agents/worker.yaml', type: 'file', access: 'read' }]);
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Agents/worker.yaml')}`)).text).toBe(CONFIG['agents/worker.yaml']!);
    expect((await files(m.token, 'GET', `${driveId}/files?path=/Skills`)).status).toBe(404);
    expect((await files(m.token, 'GET', `${driveId}/files?path=/Config`)).status).toBe(404);
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`)).status).toBe(404);
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/kortix.yaml')}`)).status).toBe(404);

    await storeConfigGrant(w, '/Config/workflows', m.userId, 'read');
    const granted = await files(m.token, 'GET', `${driveId}/files?path=/`);
    expect(configTops(granted)).toEqual([
      { path: '/Agents', type: 'dir', access: 'read' },
      { path: '/Config', type: 'dir', access: 'none' },
    ]);
    // `/Config` lists only the way to the grant; the root manifest stays hidden.
    expect(entriesOf(await files(m.token, 'GET', `${driveId}/files?path=/Config`))).toEqual([{ path: '/Config/workflows', type: 'dir', access: 'read' }]);
    expect(entriesOf(await files(m.token, 'GET', `${driveId}/files?path=/Config/workflows`))).toEqual([{ path: '/Config/workflows/daily.md', type: 'file', access: 'read' }]);
    const read = await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`);
    expect(read).toMatchObject({ status: 200, text: DAILY });
    expect((await files(m.token, 'GET', `${driveId}/files/content?path=${q('/Config/kortix.yaml')}`)).status).toBe(404);

    // A read grant saves nothing directly. It stands for project.file.read on the paths it opens (S4, as POST
    // /config/changes takes it), and the write decision holds a reader's change for a person (PR4: read suggests).
    const head = fx.headOf(w);
    const write = await files(m.token, 'PUT', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`, { body: `${DAILY}\nBy a member.\n` });
    expect(write.status).toBe(202);
    expect(write.json).toMatchObject({ held: true, status: 'held', reason: { code: 'config_level_insufficient' } });
    expect(fx.headOf(w)).toBe(head);
    // A path no grant opens: the member has no project.file.read, which every config write asks first.
    const outside = await files(m.token, 'PUT', `${driveId}/files/content?path=${q('/Config/kortix.yaml')}`, { body: ROOT });
    expect(outside.status).toBe(403);
    expect(outside.json).toMatchObject({ code: 'project_role_insufficient', action: 'project.file.read' });

    // Another member with a write grant there saves directly (S4 passes the gate; PR4 asks a person no
    // project.gitops.push). Not `m`: a person's later write of a path of their open suggestion joins it (held whole).
    const writer = await member(w);
    await storeConfigGrant(w, '/Config/workflows', writer.userId, 'write');
    const edited = `${DAILY}\nBy a writer.\n`;
    expect((await files(writer.token, 'PUT', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`, { body: edited })).status).toBe(200);
    expect(fx.fileAtHead(w, 'workflows/daily.md')).toBe(edited);
    // A move asks the gate on both paths: inside the grant it saves; out of it, 403 and nothing moves.
    expect((await files(writer.token, 'POST', `${driveId}/files/move`, { json: { from: '/Config/workflows/daily.md', to: '/Config/workflows/weekly.md' } })).status).toBe(200);
    const out = await files(writer.token, 'POST', `${driveId}/files/move`, { json: { from: '/Config/workflows/weekly.md', to: '/Config/weekly.md' } });
    expect(out.status).toBe(403);
    expect(out.json).toMatchObject({ code: 'project_role_insufficient', action: 'project.file.read' });
    expect([fx.fileAtHead(w, 'workflows/weekly.md'), fx.fileAtHead(w, 'weekly.md')]).toEqual([edited, null]);
  });

  test('a seeded workspace (Q5): an agent session takes its config grants only, never its list', async () => {
    const w = await treeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    const session = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE_WRITE]);
    const tops = async () => configTops(await files(session.bearer.token, 'GET', `${driveId}/files?path=/`));
    const daily = async () => (await files(session.bearer.token, 'GET', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`)).status;
    // Not seeded: the live agent rule, its list: /Config at write.
    expect((await tops()).find((t) => t.path === '/Config')).toEqual({ path: '/Config', type: 'dir', access: 'write' });
    expect(await daily()).toBe(200);

    // Seeded (the switch's marker), and no config grant of its own: no config folder, no config file.
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, path_access: true }, path_access_seed: { version: 'synthetic', at: new Date(0).toISOString() } } })
      .where(eq(projects.projectId, w.projectId));
    expect(await tops()).toEqual([]);
    expect(await daily()).toBe(404);

    // A read grant on /Config: /Config at read, and only it.
    const serviceAccount = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${w.accountId}, 'service_account', ${serviceAccount}, r.role_id, 'project', ${w.projectId}, 'config', '/Config', 'manual'
        from kortix.roles r where r.account_id is null and r.key = 'folder-reader'`);
    expect(await tops()).toEqual([{ path: '/Config', type: 'dir', access: 'read' }]);
    expect(await daily()).toBe(200);
  });

  test('a seeded workspace (Q5): the raw file routes read an agent session by its config grants only, as the tree does', async () => {
    const w = await treeWorkspace(true);
    // Its list holds project.file.read: the live rule reads /Skills and /Config.
    const session = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE_WRITE]);
    const read = async (path: string) => (await rawRead(w, session.bearer.token, `files/content?path=${q(path)}`)).status;
    const archive = async (path: string) => (await rawRead(w, session.bearer.token, `files/archive?path=${q(path)}`)).status;
    const reads = async () => ({ skill: await read('skills/triage/SKILL.md'), daily: await read('workflows/daily.md'), agent: await read('agents/worker.yaml'), root: await read('kortix.yaml') });
    // Not seeded: the live rule reads every path.
    expect(await reads()).toEqual({ skill: 200, daily: 200, agent: 200, root: 200 });
    expect((await rawRead(w, session.bearer.token, 'files?path=skills/triage')).paths).toEqual(['skills/triage/SKILL.md']);

    // Seeded, with grants on /Agents and /Config but none on /Skills: its list's project.file.read opens no skill.
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, path_access: true }, path_access_seed: { version: 'synthetic', at: new Date(0).toISOString() } } })
      .where(eq(projects.projectId, w.projectId));
    const serviceAccount = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    const grant = (path: string) => db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${w.accountId}, 'service_account', ${serviceAccount}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
        from kortix.roles r where r.account_id is null and r.key = 'folder-reader'`);
    await grant('/Agents');
    await grant('/Config');
    expect(await reads()).toEqual({ skill: 404, daily: 200, agent: 200, root: 200 });
    // A listing leaves the skill out; an archive that holds it is refused, one inside the grants is not.
    expect((await rawRead(w, session.bearer.token, 'files?path=skills/triage')).paths).toEqual([]);
    expect(await archive('skills')).toBe(403);
    expect(await archive('')).toBe(403);
    expect(await archive('workflows')).toBe(200);
    // The Files tree agrees: no /Skills.
    const { driveId } = await driveOf(w, {});
    expect(configTops(await files(session.bearer.token, 'GET', `${driveId}/files?path=/`)).map((t) => t.path)).toEqual(['/Agents', '/Config']);

    // A grant on /Skills: every top folder reads, and the skill reads again.
    await grant('/Skills');
    expect(await reads()).toEqual({ skill: 200, daily: 200, agent: 200, root: 200 });
    expect(await archive('')).toBe(200);
  });

  test('writes go through the config write path: a writer saves a version, an agent session\'s change is held (202, unchanged)', async () => {
    const w = await treeWorkspace(true);
    const { driveId } = await driveOf(w, { 'team/a.md': 'team notes\n' });

    // The owner saves a file on the version they read: 200 and a new config version.
    const read = await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`);
    const edited = `${DAILY}\nEdited in Files.\n`;
    const save = await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`, { body: edited, headers: { 'if-match': read.headers.get('etag')! } });
    expect(save.status).toBe(200);
    const head = fx.headOf(w);
    expect(head).not.toBe(read.headers.get('etag')!.replace(/"/g, ''));
    expect(save.json).toEqual({ path: '/Config/workflows/daily.md', size: Buffer.byteLength(edited), version: `"${head}"` });
    expect(save.headers.get('etag')).toBe(`"${head}"`);
    expect(fx.fileAtHead(w, 'workflows/daily.md')).toBe(edited);

    // A new agent file in /Agents lands at agents/<name>.yaml.
    const scout = agentFile('scout', 'Synthetic.');
    expect((await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/scout.yaml')}`, { body: scout })).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/scout.yaml')).toBe(scout);
    // A path no config path maps to: 400, nothing saved.
    const before = fx.headOf(w);
    expect((await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/notes.md')}`, { body: 'x' })).json).toMatchObject({ code: 'config_tree_path_invalid' });
    expect(fx.headOf(w)).toBe(before);

    // A rename inside the config tree is one version: the new path written, the old one removed.
    const moved = await files(w.token, 'POST', `${driveId}/files/move`, { json: { from: '/Config/workflows/daily.md', to: '/Config/workflows/weekly.md' } });
    expect(moved).toMatchObject({ status: 200, json: { from: '/Config/workflows/daily.md', to: '/Config/workflows/weekly.md' } });
    expect(fx.fileAtHead(w, 'workflows/weekly.md')).toBe(edited);
    expect(fx.fileAtHead(w, 'workflows/daily.md')).toBeNull();

    // A delete is a version that removes the file.
    expect((await files(w.token, 'DELETE', `${driveId}/files?path=${q('/Agents/scout.yaml')}`)).status).toBe(204);
    expect(fx.fileAtHead(w, 'agents/scout.yaml')).toBeNull();

    // An agent session: the write path holds its change for a person, and the 202 reaches the client unchanged.
    const session = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE_WRITE]);
    const heldHead = fx.headOf(w);
    const held = await files(session.bearer.token, 'PUT', `${driveId}/files/content?path=${q('/Config/workflows/weekly.md')}`, { body: `${edited}\nBy an agent.\n` });
    expect(held.status).toBe(202);
    expect(held.json).toMatchObject({ status: 'held', held: true, change_request: { number: expect.any(Number) } });
    // The write path's own body: Files adds and drops nothing.
    expect(Object.keys(held.json).sort()).toEqual(['change_request', 'held', 'message', 'reason', 'status']);
    expect(fx.headOf(w)).toBe(heldHead);
    const [request] = (await fx.requestsOf(w)).slice(-1);
    expect(await fx.heldFiles(request!.crId)).toEqual([{ path: 'workflows/weekly.md', content: `${edited}\nBy an agent.\n`, mode: 0o644 }]);
  });

  test("act-as never writes the config through Files: content, move and delete in the config tree → 403 impersonation_invalid, nothing saved; a Drive path keeps today's answer (Strix 4)", async () => {
    const w = await treeWorkspace(true);
    const { driveId, volume } = await driveOf(w, { 'team/a.md': 'team notes\n' });
    const minted = await app.request('/v1/admin/api/impersonate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ account_id: w.accountId, reason: 'synthetic: Strix 4' }),
    });
    expect(minted.status).toBe(200);
    const { grant_id: grantId } = (await minted.json()) as { grant_id: string };
    const actAs = { 'x-kortix-impersonate': grantId };
    const head = fx.headOf(w);
    const refusals = [
      await files(operator.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/worker.yaml')}`, { body: agentFile('worker', 'Rewritten by act-as.'), headers: actAs }),
      await files(operator.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/intruder.yaml')}`, { body: agentFile('intruder', 'Synthetic.'), headers: actAs }),
      await files(operator.token, 'POST', `${driveId}/files/move`, { json: { from: '/Agents/worker.yaml', to: '/Agents/renamed.yaml' }, headers: actAs }),
      await files(operator.token, 'DELETE', `${driveId}/files?path=${q('/Agents/worker.yaml')}`, { headers: actAs }),
      await files(operator.token, 'DELETE', `${driveId}/files?path=${q('/Config/workflows/daily.md')}`, { headers: actAs }),
    ];
    for (const r of refusals) expect([r.status, r.json]).toEqual([403, { error: 'Impersonation grant is not valid', code: 'impersonation_invalid' }]);
    expect(fx.headOf(w)).toBe(head);
    expect(fx.fileAtHead(w, 'agents/worker.yaml')).toBe(CONFIG['agents/worker.yaml']!);
    // Reads stay open under act-as, in the config tree and the Drive.
    expect(await files(operator.token, 'GET', `${driveId}/files/content?path=${q('/Agents/worker.yaml')}`, { headers: actAs })).toMatchObject({ status: 200, text: CONFIG['agents/worker.yaml'] });
    expect(await files(operator.token, 'GET', `${driveId}/files/content?path=${q('/team/a.md')}`, { headers: actAs })).toMatchObject({ status: 200, text: 'team notes\n' });
    // A Drive write under act-as: the answer the owner gets, as before (this fake stores no Drive upload).
    const asOwner = await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/team/b.md')}`, { body: 'notes\n' });
    const asActAs = await files(operator.token, 'PUT', `${driveId}/files/content?path=${q('/team/b.md')}`, { body: 'notes\n', headers: actAs });
    expect([asActAs.status, asActAs.json.code]).toEqual([asOwner.status, asOwner.json.code]);
    expect(asActAs.json.code).not.toBe('impersonation_invalid');
    expect([...fake.volumes.get(volume)!.get('')!.keys()]).toEqual(['team/a.md']);
  });

  test('nothing moves between the config tree and the Drive: 409 files_move_crosses_config', async () => {
    const w = await treeWorkspace(true);
    const { driveId, volume } = await driveOf(w, { 'team/a.md': 'team notes\n' });
    const head = fx.headOf(w);
    for (const [from, to] of [
      ['/Config/workflows/daily.md', '/team/daily.md'],
      ['/team/a.md', '/Config/a.md'],
      ['/team', '/Skills/team'],
    ] as const) {
      const r = await files(w.token, 'POST', `${driveId}/files/move`, { json: { from, to } });
      expect(r).toMatchObject({ status: 409, json: { code: 'files_move_crosses_config' } });
    }
    expect(fx.headOf(w)).toBe(head);
    expect([...fake.volumes.get(volume)!.get('')!.keys()]).toEqual(['team/a.md']);
  });

  test('while on, the Drive routes refuse a reserved top-level name, in any case: 409 files_reserved_name_taken', async () => {
    const w = await treeWorkspace(true);
    const { driveId, volume } = await driveOf(w, { 'team/a.md': 'team notes\n' });
    const refusals = [
      await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Agents' } }),
      await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/skills' } }),
      await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/config/notes.md')}`, { body: 'x' }),
      await files(w.token, 'POST', `${driveId}/files/move`, { json: { from: '/team', to: '/AGENTS' } }),
      await files(w.token, 'POST', `${driveId}/files/upload`, { json: { path: '/skills/x.md', size: 1, blocks: ['0'.repeat(64)] } }),
      await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/agents', principalType: 'agent', principalId: 'worker', level: 'read' } }),
    ];
    expect(refusals.map((r) => [r.status, r.json.code, r.json.folders])).toEqual([
      [409, 'files_reserved_name_taken', ['/Agents']],
      [409, 'files_reserved_name_taken', ['/skills']],
      [409, 'files_reserved_name_taken', ['/config']],
      [409, 'files_reserved_name_taken', ['/AGENTS']],
      [409, 'files_reserved_name_taken', ['/skills']],
      [409, 'files_reserved_name_taken', ['/agents']],
    ]);
    // A config file is saved whole, never by the block upload: 400.
    expect(await files(w.token, 'POST', `${driveId}/files/upload`, { json: { path: '/Skills/triage/x.md', size: 1, blocks: ['0'.repeat(64)] } })).toMatchObject({
      status: 400,
      json: { code: 'config_tree_block_upload' },
    });
    // An empty config folder is no config: 400.
    expect(await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Config/new' } })).toMatchObject({ status: 400, json: { code: 'config_tree_folder_needs_file' } });
    expect([...fake.volumes.get(volume)!.get('')!.keys()]).toEqual(['team/a.md']);
  });

  test('the switch to on refuses while the Drive holds a reserved top-level name: 409, the folders named, the flag stays off', async () => {
    const w = await treeWorkspace(false);
    const { volume } = await driveOf(w, { 'agents/notes.md': 'a Drive folder\n', 'Config/x.md': 'another\n', 'team/a.md': 'team notes\n' });
    const head = fx.headOf(w);

    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 409, body: { code: 'files_reserved_name_taken', folders: ['/Config', '/agents'] } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: false });
    expect(fx.headOf(w)).toBe(head);

    // The project route, as the operator acting in the workspace: the same refusal.
    await insertIntoView(db, accountMembers, { userId: OPERATOR, accountId: w.accountId, accountRole: 'owner' });
    const res = await app.request(`/v1/projects/${w.projectId}/features`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${operator.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ feature: 'path_access', enabled: true }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'files_reserved_name_taken', folders: ['/Config', '/agents'] });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: false });

    // Once the Drive holds none of those names, the switch goes through.
    fake.volumes.set(volume, new Map([['', new Map([['team/a.md', 'team notes\n']])]]));
    bustVolumeListCache(volume);
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200 });
    expect(await storedOverrides(w.projectId)).toMatchObject({ path_access: true });
  });
});

describe('path_access on: one read rule, the Files tree and the raw file routes', () => {
  test('the same level at every path for a member scoped out of an agent, a member with project.file.read, the owner and an agent session', async () => {
    const w = await treeWorkspace(true, SCOPED);
    const { driveId } = await driveOf(w, {});
    for (const [resourceType, resourceId] of [['agent', 'closed'], ['skill', 'notes']] as const) {
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType, resourceId, principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    }
    const m = await member(w);
    const reader = await member(w, ['project.read', 'project.file.read']);
    // Each member may use the agent `worker` and is scoped out of `closed`.
    for (const who of [m, reader]) {
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: who.userId, grantedBy: w.owner });
    }
    const session = await fx.agentSession(w, w.owner, AGENT_READS);
    clearAuthorizeCaches();
    const principals = { member: m.token, reader: reader.token, owner: w.token, agent: session.bearer.token } as const;
    const paths = Object.keys(SCOPED).sort();

    /** Per principal and config file: the tree's read, the level its folder lists it at, the raw content read. */
    const rows: Array<{ who: string; path: string; tree: number; level: string; raw: number }> = [];
    for (const [who, token] of Object.entries(principals)) {
      for (const path of paths) {
        const tree = treeOf(path);
        const listing = await files(token, 'GET', `${driveId}/files?path=${q(tree.slice(0, tree.lastIndexOf('/')))}`);
        const listed = listing.status === 200 ? entriesOf(listing).find((e) => e.path === tree) : undefined;
        rows.push({
          who,
          path,
          tree: (await files(token, 'GET', `${driveId}/files/content?path=${q(tree)}`)).status,
          level: listed?.access ?? 'none',
          raw: (await rawRead(w, token, `files/content?path=${q(path)}`)).status,
        });
      }
    }
    const of = (who: string) => rows.filter((r) => r.who === who);

    // A principal that reads files: the tree reads a file exactly where the raw route does, and lists it where it reads it.
    for (const who of ['reader', 'owner', 'agent']) {
      for (const r of of(who)) {
        expect([who, r.path, r.tree]).toEqual([who, r.path, r.raw]);
        expect([who, r.path, r.level === 'none']).toEqual([who, r.path, r.tree === 404]);
      }
    }
    // A member (no project.file.read): in the tree, `/Agents` reads with `project.read`, as `GET /agents/<name>/config`
    // does; `/Skills` and `/Config` stay none. The raw route's gate takes the same level (A2.11): an agent file reads
    // exactly where the tree reads it; in `/Skills` and `/Config` the gate answers 403 first.
    for (const r of of('member')) {
      const agent = /^agents\/([^/]+)\.yaml$/.exec(r.path);
      const byName = agent ? (await rawRead(w, m.token, `agents/${agent[1]}/config`)).status : 404;
      expect([r.path, r.tree, r.level === 'none']).toEqual([r.path, byName, byName === 404]);
      expect([r.path, r.raw]).toEqual([r.path, agent ? r.tree : 403]);
    }

    // The table is not vacuous: what each principal reads, at which level.
    const readable = (who: string) => of(who).filter((r) => r.tree === 200).map((r) => `${r.path}=${r.level}`);
    expect(readable('owner')).toEqual(paths.map((path) => `${path}=${path.startsWith('agents/') ? 'manage' : 'write'}`));
    expect(readable('agent')).toEqual(paths.map((path) => `${path}=read`));
    expect(readable('reader')).toEqual(['agents/worker.yaml=read', 'kortix.yaml=read', 'skills/triage/SKILL.md=read', 'workflows/daily.md=read']);
    expect(readable('member')).toEqual(['agents/worker.yaml=read']);

    // The raw listings name the files the tree reads: `agents` and `skills` (listed with every file below) for the reader.
    const treeReads = (prefix: string) => of('reader').filter((r) => r.tree === 200 && r.path.startsWith(prefix)).map((r) => r.path);
    expect((await rawRead(w, reader.token, 'files?path=agents')).paths).toEqual(treeReads('agents/'));
    expect((await rawRead(w, reader.token, 'files?path=skills')).paths).toEqual(treeReads('skills/'));
    expect(entriesOf(await files(reader.token, 'GET', `${driveId}/files?path=/Agents`)).map((e) => e.path)).toEqual(treeReads('agents/').map(treeOf));
  });

  test('the write scope: a skill IAM closes opens to a read with a read grant, to a write only with a write grant, for a role that writes skills too', async () => {
    const w = await treeWorkspace(true, SCOPED);
    const { driveId } = await driveOf(w, {});
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'notes', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    // `project.skill.write` writes every skill it may use (with push, a person's direct save); IAM closes `notes` to it.
    const reader = await member(w, ['project.read', 'project.file.read', 'project.skill.write', 'project.gitops.push']);
    expect(entriesOf(await files(reader.token, 'GET', `${driveId}/files?path=/Skills`))).toEqual([{ path: '/Skills/triage', type: 'dir', access: 'write' }]);
    const tree = '/Skills/notes/SKILL.md';
    const edited = `${SCOPED['skills/notes/SKILL.md']}\nEdited in Files.\n`;
    expect((await files(reader.token, 'GET', `${driveId}/files/content?path=${q(tree)}`)).status).toBe(404);

    // A read grant: the tree and the raw route read it; the write scope still hides it from a write (404, nothing saved),
    // though the role's own action would write a skill it may use.
    await storeConfigGrant(w, '/Skills/notes', reader.userId, 'read');
    expect((await files(reader.token, 'GET', `${driveId}/files/content?path=${q(tree)}`)).text).toBe(SCOPED['skills/notes/SKILL.md']!);
    expect((await rawRead(w, reader.token, `files/content?path=${q('skills/notes/SKILL.md')}`)).status).toBe(200);
    expect(entriesOf(await files(reader.token, 'GET', `${driveId}/files?path=${q('/Skills/notes')}`))).toEqual([
      { path: '/Skills/notes/SKILL.md', type: 'file', access: 'read' },
      { path: '/Skills/notes/references', type: 'dir', access: 'read' },
    ]);
    const head = fx.headOf(w);
    const refused = await files(reader.token, 'PUT', `${driveId}/files/content?path=${q(tree)}`, { body: edited });
    expect([refused.status, refused.json.code]).toEqual([404, 'config_file_not_found']);
    expect(fx.headOf(w)).toBe(head);

    // A write grant: the tree lists it at write, and the save lands as a new version.
    await storeConfigGrant(w, '/Skills/notes', reader.userId, 'write');
    expect(entriesOf(await files(reader.token, 'GET', `${driveId}/files?path=${q('/Skills/notes')}`))[0]).toEqual({ path: tree, type: 'file', access: 'write' });
    const saved = await files(reader.token, 'PUT', `${driveId}/files/content?path=${q(tree)}`, { body: edited });
    expect(saved.status).toBe(200);
    expect(fx.headOf(w)).not.toBe(head);
    expect(fx.fileAtHead(w, 'skills/notes/SKILL.md')).toBe(edited);
  });
});

describe('path_access on: the tree asks the raw config routes\' gates first', () => {
  test('an agent session without repository access gets the raw routes\' answer on a read and a write, and sees no config folder', async () => {
    const w = await treeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    // Its grant holds project.file.write; its workspace has no repository access (its agent's grant lacks project.gitops.read).
    const session = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE_WRITE]);
    await db.update(projectSessions).set({ metadata: { repository_access: false } }).where(eq(projectSessions.sessionId, session.sessionId));
    clearAuthorizeCaches();
    const token = session.bearer.token;

    const raw = await rawRead(w, token, `files/content?path=${q('kortix.yaml')}`);
    expect([raw.status, raw.body.code]).toEqual([403, 'session_repository_access_denied']);
    for (const read of [`files/content?path=${q('/Config/kortix.yaml')}`, `files?path=${q('/Config')}`, `files/content?path=${q('/Agents/worker.yaml')}`]) {
      const tree = await files(token, 'GET', `${driveId}/${read}`);
      expect([read, tree.status, tree.json]).toEqual([read, raw.status, raw.body]);
    }
    expect(configTops(await files(token, 'GET', `${driveId}/files?path=/`))).toEqual([]);

    const head = fx.headOf(w);
    const rawSave = await rawWrite(w, token, 'workflows/daily.md', `${DAILY}\nBy a sealed session.\n`);
    expect([rawSave.status, rawSave.body.code]).toEqual([403, 'session_repository_access_denied']);
    const treeSave = await files(token, 'PUT', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`, { body: `${DAILY}\nBy a sealed session.\n` });
    expect([treeSave.status, treeSave.json]).toEqual([rawSave.status, rawSave.body]);
    const treeDelete = await files(token, 'DELETE', `${driveId}/files?path=${q('/Config/workflows/daily.md')}`);
    expect([treeDelete.status, treeDelete.json]).toEqual([rawSave.status, rawSave.body]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('a role that writes skills and agents without project.file.read: /Skills and /Config are none; a write gets the raw route\'s refusal', async () => {
    const w = await treeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    const writer = await member(w, ['project.read', 'project.skill.write', 'project.agent.write']);
    expect(configTops(await files(writer.token, 'GET', `${driveId}/files?path=/`))).toEqual([{ path: '/Agents', type: 'dir', access: 'read' }]);
    for (const read of [`files?path=${q('/Skills')}`, `files?path=${q('/Skills/triage')}`, `files/content?path=${q('/Skills/triage/SKILL.md')}`, `files/content?path=${q('/Config/kortix.yaml')}`]) {
      expect([read, (await files(writer.token, 'GET', `${driveId}/${read}`)).status]).toEqual([read, 404]);
    }

    const head = fx.headOf(w);
    const edited = `${SKILL_MD}\nBy a skill writer.\n`;
    const rawSave = await rawWrite(w, writer.token, 'skills/triage/SKILL.md', edited);
    expect(rawSave.status).toBe(403);
    const treeSave = await files(writer.token, 'PUT', `${driveId}/files/content?path=${q('/Skills/triage/SKILL.md')}`, { body: edited });
    expect([treeSave.status, treeSave.json]).toEqual([rawSave.status, rawSave.body]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('a person who writes files without project.gitops.push: the level decides, the raw route and the tree both save (PR4)', async () => {
    // With `path_access` on a person's level decides between a save and a suggestion (Drive-style Access Plan A3.1):
    // `project.gitops.push` is not asked (config-versions/service.ts `directApplyRefusal`), on the raw route or in the tree.
    const w = await treeWorkspace(true);
    const { driveId } = await driveOf(w, {});
    const writer = await member(w, ['project.read', 'project.file.read', 'project.file.write']);
    const before = fx.headOf(w);
    const rawSave = await rawWrite(w, writer.token, 'workflows/daily.md', `${DAILY}\nBy a writer without push, raw.\n`);
    expect([rawSave.status, rawSave.body.status]).toEqual([200, 'applied']);
    expect(fx.headOf(w)).not.toBe(before);
    const edited = `${DAILY}\nBy a writer without push, in Files.\n`;
    const treeSave = await files(writer.token, 'PUT', `${driveId}/files/content?path=${q('/Config/workflows/daily.md')}`, { body: edited });
    expect(treeSave.status).toBe(200);
    expect(fx.fileAtHead(w, 'workflows/daily.md')).toBe(edited);
    const moved = await files(writer.token, 'POST', `${driveId}/files/move`, { json: { from: '/Config/workflows/daily.md', to: '/Config/workflows/weekly.md' } });
    expect(moved.status).toBe(200);
    expect([fx.fileAtHead(w, 'workflows/daily.md'), fx.fileAtHead(w, 'workflows/weekly.md')]).toEqual([null, edited]);
  });

  test('a config folder whose every file is hidden answers as an absent one: 404, the same body', async () => {
    const w = await treeWorkspace(true, SCOPED);
    const { driveId } = await driveOf(w, {});
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'closed', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    // Reads and writes files, with push: a member-tier role IAM scopes out of `closed`, whose prompt is the one file of prompts/.
    const reader = await member(w, ['project.read', 'project.file.read', 'project.file.write', 'project.gitops.push']);
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=${q('/Config/prompts')}`))).toEqual([{ path: '/Config/prompts/closed.md', type: 'file', access: 'write' }]);
    expect(entriesOf(await files(reader.token, 'GET', `${driveId}/files?path=/Config`)).map((e) => e.path)).not.toContain('/Config/prompts');
    expect((await rawRead(w, reader.token, `files/content?path=${q('prompts/closed.md')}`)).status).toBe(404);

    const hidden = await files(reader.token, 'GET', `${driveId}/files?path=${q('/Config/prompts')}`);
    const absent = await files(reader.token, 'GET', `${driveId}/files?path=${q('/Config/absent')}`);
    expect([hidden.status, hidden.json]).toEqual([404, absent.json]);
    const head = fx.headOf(w);
    const hiddenDelete = await files(reader.token, 'DELETE', `${driveId}/files?path=${q('/Config/prompts')}&recursive=true`);
    const absentDelete = await files(reader.token, 'DELETE', `${driveId}/files?path=${q('/Config/absent')}&recursive=true`);
    expect([hiddenDelete.status, hiddenDelete.json]).toEqual([404, absentDelete.json]);
    expect(fx.headOf(w)).toBe(head);
  });
});

describe('path_access off: Files is the Drive\'s, as before', () => {
  test('a Drive folder named Agents lists and reads as a Drive folder; no config folder shows', async () => {
    const w = await treeWorkspace(false);
    const { driveId } = await driveOf(w, { 'Agents/notes.md': 'a Drive file\n', 'team/a.md': 'team notes\n' });
    const root = await files(w.token, 'GET', `${driveId}/files?path=/`);
    expect(root.status).toBe(200);
    expect(entriesOf(root).filter((e) => e.path !== '/Users')).toEqual([
      { path: '/Agents', type: 'dir', access: 'manage' },
      { path: '/team', type: 'dir', access: 'manage' },
    ]);
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([{ path: '/Agents/notes.md', type: 'file', access: 'manage' }]);
    expect((await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/notes.md')}`)).text).toBe('a Drive file\n');
    expect((await files(w.token, 'GET', `${driveId}/files?path=/Config`)).status).toBe(404);
  });
});

describe('share_needs_manage: a refusal of sharing below manage names one code; the rest of the body is as before', () => {
  test('path_access off, a Drive folder: a writer through an agent shares, stops sharing, moves or deletes a shared folder: 403 share_needs_manage', async () => {
    const w = await treeWorkspace(false);
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, path_access: false, shared_drives: true } } }).where(eq(projects.projectId, w.projectId));
    const { driveId } = await driveOf(w, { 'team/a.md': 'team notes\n', 'team/inner/b.md': 'inner notes\n' });
    const share = (token: string, path: string, level: string) => files(token, 'PUT', `${driveId}/access`, { json: { path, principalType: 'agent', principalId: 'worker', level } });
    // The agent writes /team; /team/inner is shared with it too, so moving or deleting it changes who reaches it.
    expect((await share(w.token, '/team', 'write')).status).toBe(200);
    const inner = await share(w.token, '/team/inner', 'read');
    expect(inner.status).toBe(200);
    const m = await member(w);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: m.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    // The member writes there (below manage), so each refusal is the level, never a 404.
    const listed = await files(m.token, 'GET', `${driveId}/files?path=/team`);
    expect([listed.status, listed.json.access]).toEqual([200, 'write']);

    const REFUSED = { error: true, message: 'You cannot change who has access to this folder', status: 403, code: 'share_needs_manage' };
    const answers = [
      await share(m.token, '/team', 'read'),
      await files(m.token, 'DELETE', `${driveId}/access/${inner.json.grantId as string}`),
      await files(m.token, 'POST', `${driveId}/files/move`, { json: { from: '/team/inner', to: '/team/moved' } }),
      await files(m.token, 'DELETE', `${driveId}/files?path=${q('/team/inner')}&recursive=true`),
    ];
    expect(answers.map((a) => [a.status, a.json])).toEqual([
      [403, REFUSED],
      [403, REFUSED],
      [403, REFUSED],
      [403, REFUSED],
    ]);
  });
});
