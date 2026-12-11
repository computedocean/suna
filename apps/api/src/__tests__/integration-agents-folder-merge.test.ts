/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): one `/Agents` folder in Files
 * (Drive-style Access Plan A2.9, decision AD36).
 *
 * With `path_access` and `kortix_bot` both on, `/Agents` holds two kinds of
 * entry, each its own access object in its own store:
 * - `/Agents/<name>.yaml`: an agent's definition, in the config volume (the
 *   config tree, projects/config-tree.ts), at the caller's config level;
 * - `/Agents/<agent>/`: its Bot's folder, on the Drive (drives/agent-folder.ts),
 *   under the Drive's rules (`agentFolderGrants`, admins, folder grants).
 * Files lists both in one listing. A path directly in `/Agents` that is a
 * `.yaml` (or `.yml`) file goes to the config tree; any other path below
 * `/Agents` goes to the Drive, which refuses a plain file or a folder no agent
 * can be named as directly in `/Agents` (409 `files_reserved_name_taken`). The
 * switch of `path_access` to on accepts a Drive `/Agents` that holds only Bot
 * folders. With `kortix_bot` off, `/Agents` is the config tree's alone (PR6a);
 * with `path_access` off, it is the Drive's, as before.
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
const { accountMembers, drives, iamRoleActions, iamRoles, platformUserRoles, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { app } = await import('../index');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { driveVolume, ensureProjectDrive, getDrive, removeFolderGrant, setFolderGrant } = await import('../drives/service');
const { ensureAgentFolderMade } = await import('../drives/agent-folder');
const { bustVolumeListCache } = await import('../drives/volumes');
const { upsertResourceGrant } = await import('../iam');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('agents-folder-merge');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-agents-merge-' });
const OPERATOR = crypto.randomUUID();
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
let operator: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agents-folder-merge');
  fake.install();
  // As Platinum: a listing names the folders too. A Drive write lands on the Drive's head.
  fake.pagesListings = true;
  fake.storesDriveWrites = true;
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operator = await browserSession(OPERATOR);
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

const agentFile = (name: string, description: string, extra = '') =>
  `agents:\n  ${name}:\n    description: ${description}\n${extra}    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');

/** A split config: the root imports `agents/`; `alpha` is a primary agent (a Bot), `worker` the default agent. */
const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/alpha.yaml': agentFile('alpha', 'A synthetic Bot.', '    primary: true\n'),
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.'),
};

const NOTES = 'Notes of the alpha Bot.\n';

/** A workspace with `CONFIG` on git and its volume, `config_volume` on, `path_access` and `kortix_bot` as given. */
async function agentsWorkspace(flags: { pathAccess: boolean; kortixBot: boolean }) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, path_access: flags.pathAccess, kortix_bot: flags.kortixBot } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

/** The project's drive, its volume in the fake holding `files` (path → content, no leading `/`) at its head (`''`), and older `versions`. */
async function driveOf(w: Workspace, files: Record<string, string>, versions: Record<string, Record<string, string>> = {}) {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const volume = `vol_drive${w.label.replace(/[^a-z0-9]/g, '')}`;
  await db.update(drives).set({ platinumVolumeName: volume, platinumVolumeId: volume }).where(eq(drives.driveId, drive.driveId));
  const older = Object.entries(versions).map(([id, at]) => [id, new Map<string, string | Uint8Array>(Object.entries(at))] as const);
  fake.volumes.set(volume, new Map([...older, ['', new Map<string, string | Uint8Array>(Object.entries(files))]]));
  bustVolumeListCache(volume);
  return { driveId: drive.driveId, volume };
}

/** The Drive's files at its head: path → text. */
function driveFiles(volume: string): Record<string, string> {
  const head = fake.volumes.get(volume)!.get('')!;
  return Object.fromEntries([...head].map(([path, body]) => [path, typeof body === 'string' ? body : new TextDecoder().decode(body)]).sort(([a], [b]) => (a! < b! ? -1 : 1)));
}

/** A new account member of `w` with no project role (a member), or a custom project role of `actions`, and their bearer. */
async function member(w: Workspace, actions?: string[]): Promise<{ userId: string; token: string }> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`agents-merge-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (actions) {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `agents-merge-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-agents-member' })).secretKey };
}

/** A member who may run `agent` (an IAM object grant, as the agent share dialog writes it). */
async function runnerOf(w: Workspace, agent: string) {
  const m = await member(w);
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: agent, principalType: 'member', principalId: m.userId, grantedBy: w.owner });
  clearAuthorizeCaches();
  return m;
}

/** Store a config grant of `level` on tree path `path` for a person, as a share does. */
async function storeConfigGrant(w: Workspace, path: string, userId: string, level: 'read' | 'write') {
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, 'user', ${userId}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = ${`folder-${level === 'read' ? 'reader' : 'writer'}`}`);
}

/** One Files request: status, headers and the body (JSON, else text). */
async function files(token: string, method: string, path: string, init: { body?: string; json?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...init.headers };
  let body: string | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  } else if (init.body !== undefined) {
    body = init.body;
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
type Entry = { path: string; type: string; access: string };
const entriesOf = (r: { json: Record<string, unknown> }) => ((r.json.entries ?? []) as Entry[]).map((e) => ({ path: e.path, type: e.type, access: e.access }));
const refusal = (r: { status: number; json: Record<string, unknown> }) => [r.status, r.json.code, r.json.folders];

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

describe('path_access and kortix_bot on: one /Agents folder (AD36)', () => {
  test('the owner: /Agents lists alpha.yaml from the config and alpha/ from the Drive, once each, in byte order; each reads from its own store', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    // What the switch would refuse (a file, a folder no agent can be named as, the `.keep` marker of /Agents) is never listed.
    const { driveId } = await driveOf(w, { 'Agents/.keep': '', 'Agents/alpha/notes.md': NOTES, 'Agents/notes.txt': 'stray\n', 'Agents/Archive/x.md': 'stray\n', 'team/a.md': 'team notes\n' });

    const root = await files(w.token, 'GET', `${driveId}/files?path=/`);
    expect(root.status).toBe(200);
    expect(entriesOf(root).filter((e) => e.path === '/Agents')).toEqual([{ path: '/Agents', type: 'dir', access: 'manage' }]);

    const agents = await files(w.token, 'GET', `${driveId}/files?path=/Agents`);
    expect([agents.status, agents.json.access]).toEqual([200, 'manage']);
    expect(entriesOf(agents)).toEqual([
      { path: '/Agents/alpha', type: 'dir', access: 'manage' },
      { path: '/Agents/alpha.yaml', type: 'file', access: 'manage' },
      { path: '/Agents/worker.yaml', type: 'file', access: 'manage' },
    ]);

    // The definition: the config volume's bytes, its ETag the config head.
    const definition = await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`);
    expect([definition.status, definition.text, definition.headers.get('etag')]).toEqual([200, CONFIG['agents/alpha.yaml'], `"${fx.headOf(w)}"`]);
    // The Bot folder: the Drive's listing and bytes.
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=${q('/Agents/alpha')}`))).toEqual([{ path: '/Agents/alpha/notes.md', type: 'file', access: 'manage' }]);
    expect(await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).toMatchObject({ status: 200, text: NOTES });
  });

  test('a write goes to its own store: a definition saves a config version, a Bot folder file (a .yaml too) lands on the Drive', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });

    const before = fx.headOf(w);
    const edited = agentFile('alpha', 'Edited in Files.', '    primary: true\n');
    const save = await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`, { body: edited });
    expect(save.status).toBe(200);
    const head = fx.headOf(w);
    expect(head).not.toBe(before);
    expect(save.json).toMatchObject({ path: '/Agents/alpha.yaml', version: `"${head}"` });
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toBe(edited);
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': NOTES });

    for (const [path, body] of [
      ['/Agents/alpha/notes.md', 'Rewritten notes.\n'],
      ['/Agents/alpha/plan.yaml', 'steps: []\n'],
    ] as const) {
      const write = await files(w.token, 'PUT', `${driveId}/files/content?path=${q(path)}`, { body });
      expect([path, write.status, write.json.path]).toEqual([path, 200, path]);
    }
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': 'Rewritten notes.\n', 'Agents/alpha/plan.yaml': 'steps: []\n' });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.fileAtHead(w, 'agents/alpha/plan.yaml')).toBeNull();

    // A delete too: the Bot folder's .yaml leaves the Drive, the definition stays.
    expect((await files(w.token, 'DELETE', `${driveId}/files?path=${q('/Agents/alpha/plan.yaml')}`)).status).toBe(204);
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': 'Rewritten notes.\n' });
    expect([fx.headOf(w), fx.fileAtHead(w, 'agents/alpha.yaml')]).toEqual([head, edited]);
  });

  test("a person who may run alpha reads both at read; the Drive refuses their write, the config store holds it as a suggestion; one who may not sees alpha.yaml only through a config grant, never the Bot folder", async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    const runner = await runnerOf(w, 'alpha');
    const outsider = await member(w);

    const listed = await files(runner.token, 'GET', `${driveId}/files?path=/Agents`);
    expect([listed.status, listed.json.access]).toEqual([200, 'read']);
    expect(entriesOf(listed)).toEqual([
      { path: '/Agents/alpha', type: 'dir', access: 'read' },
      { path: '/Agents/alpha.yaml', type: 'file', access: 'read' },
    ]);
    expect((await files(runner.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`)).text).toBe(CONFIG['agents/alpha.yaml']!);
    expect((await files(runner.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).text).toBe(NOTES);
    // The Drive refuses a write below read (its own 403). The config write path asks the level (A2.11): the runner reads
    // /Agents by the role rule, so the save holds the change as their suggestion (202). Nothing is saved.
    const head = fx.headOf(w);
    const driveWrite = await files(runner.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`, { body: 'By a runner.\n' });
    expect(driveWrite.status).toBe(403);
    expect(driveWrite.json.code).not.toBe('project_role_insufficient');
    const configWrite = await files(runner.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`, { body: agentFile('alpha', 'By a runner.') });
    expect([configWrite.status, configWrite.json.status, configWrite.json.held]).toEqual([202, 'held', true]);
    expect([fx.headOf(w), driveFiles(volume)]).toEqual([head, { 'Agents/alpha/notes.md': NOTES }]);

    // A member who may not run alpha: /Agents is there (every member reads it), empty.
    const empty = await files(outsider.token, 'GET', `${driveId}/files?path=/Agents`);
    expect([empty.status, empty.json.access, entriesOf(empty)]).toEqual([200, 'read', []]);
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`)).status).toBe(404);
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).status).toBe(404);
    // A config grant on the definition opens the definition, and only it.
    await storeConfigGrant(w, '/Agents/alpha.yaml', outsider.userId, 'read');
    expect(entriesOf(await files(outsider.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([{ path: '/Agents/alpha.yaml', type: 'file', access: 'read' }]);
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`)).status).toBe(200);
    expect((await files(outsider.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).status).toBe(404);
    expect((await files(outsider.token, 'GET', `${driveId}/files?path=${q('/Agents/alpha')}`)).status).toBe(404);
  });

  test("an agent session of alpha: its own Bot folder in /Agents at write (the Drive's rule), where its config grants show no definition", async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    // Launched by a member who may run alpha: no admin rule reaches the session.
    const launcher = await runnerOf(w, 'alpha');
    const session = await fx.agentSession(w, launcher.userId, ['project.file.read', 'project.gitops.read'], 'alpha');
    // Seeded, and no config grant of its own: the session sees no definition and no config folder (Q5).
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, path_access: true, kortix_bot: true }, path_access_seed: { version: 'synthetic', at: new Date(0).toISOString() } } })
      .where(eq(projects.projectId, w.projectId));
    const token = session.bearer.token;

    const root = await files(token, 'GET', `${driveId}/files?path=/`);
    expect(entriesOf(root).filter((e) => ['/Agents', '/Skills', '/Config'].includes(e.path))).toEqual([{ path: '/Agents', type: 'dir', access: 'none' }]);
    // The Bot folder at the level the Drive's own rules give the session (its sharing view says the same).
    const own = (await files(token, 'GET', `${driveId}/access?path=${q('/Agents/alpha')}`)).json.access as string;
    expect(['write', 'manage']).toContain(own);
    const agents = await files(token, 'GET', `${driveId}/files?path=/Agents`);
    expect([agents.status, agents.json.access, entriesOf(agents)]).toEqual([200, 'none', [{ path: '/Agents/alpha', type: 'dir', access: own }]]);
    expect((await files(token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha.yaml')}`)).status).toBe(404);
    expect((await files(token, 'PUT', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`, { body: 'By the Bot.\n' })).status).toBe(200);
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': 'By the Bot.\n' });
  });

  test('the Drive refuses a plain file or a non-Bot folder directly in /Agents (409, naming it); a Bot folder is made; /Skills and /Config stay reserved', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES, 'team/a.md': 'team notes\n' });
    const refusals = [
      await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/notes.txt')}`, { body: 'x' }),
      // A file in a Bot folder's place.
      await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/beta')}`, { body: 'x' }),
      await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Agents/Archive' } }),
      await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/Agents/Archive/x.md')}`, { body: 'x' }),
      await files(w.token, 'POST', `${driveId}/files/move`, { json: { from: '/team', to: '/Agents/Team' } }),
      await files(w.token, 'POST', `${driveId}/files/move`, { json: { from: '/team/a.md', to: '/Agents/a.md' } }),
      await files(w.token, 'POST', `${driveId}/files/upload`, { json: { path: '/Agents/notes.txt', size: 1, blocks: ['0'.repeat(64)] } }),
      await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/Archive', principalType: 'agent', principalId: 'worker', level: 'read' } }),
    ];
    expect(refusals.map(refusal)).toEqual([
      [409, 'files_reserved_name_taken', ['/Agents/notes.txt']],
      [409, 'files_reserved_name_taken', ['/Agents/beta']],
      [409, 'files_reserved_name_taken', ['/Agents/Archive']],
      [409, 'files_reserved_name_taken', ['/Agents/Archive']],
      [409, 'files_reserved_name_taken', ['/Agents/Team']],
      [409, 'files_reserved_name_taken', ['/Agents/a.md']],
      [409, 'files_reserved_name_taken', ['/Agents/notes.txt']],
      [409, 'files_reserved_name_taken', ['/Agents/Archive']],
    ]);
    // A folder moved in as a Bot folder's place is a file there: refused too.
    expect(refusal(await files(w.token, 'POST', `${driveId}/files/move`, { json: { from: '/team/a.md', to: '/Agents/beta' } }))).toEqual([409, 'files_reserved_name_taken', ['/Agents/beta']]);
    // The other top names stay reserved, as before (AD30).
    expect([
      refusal(await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/agents' } })),
      refusal(await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Skills' } })),
      refusal(await files(w.token, 'PUT', `${driveId}/files/content?path=${q('/config/x.md')}`, { body: 'x' })),
    ]).toEqual([
      [409, 'files_reserved_name_taken', ['/agents']],
      [409, 'files_reserved_name_taken', ['/Skills']],
      [409, 'files_reserved_name_taken', ['/config']],
    ]);
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': NOTES, 'team/a.md': 'team notes\n' });

    // A Bot folder is made: by the Drive's create-folder route, and by the platform at a session's first mount.
    expect(await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Agents/beta' } })).toMatchObject({ status: 200, json: { path: '/Agents/beta' } });
    await ensureAgentFolderMade(driveVolume((await getDrive(driveId))!), '/Agents/gamma');
    bustVolumeListCache(volume);
    expect(Object.keys(driveFiles(volume))).toEqual(['Agents/alpha/notes.md', 'Agents/beta/.keep', 'Agents/gamma/.keep', 'team/a.md']);
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Agents`)).map((e) => e.path)).toEqual([
      '/Agents/alpha',
      '/Agents/alpha.yaml',
      '/Agents/beta',
      '/Agents/gamma',
      '/Agents/worker.yaml',
    ]);
  });

  test('nothing moves between a definition and a Bot folder, either way: 409 files_move_crosses_config', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    const head = fx.headOf(w);
    for (const [from, to] of [
      ['/Agents/alpha.yaml', '/Agents/alpha/alpha.yaml'],
      ['/Agents/alpha/notes.md', '/Agents/notes.yaml'],
      ['/Agents/alpha', '/Config/alpha'],
    ] as const) {
      expect([from, to, ...refusal(await files(w.token, 'POST', `${driveId}/files/move`, { json: { from, to } }))]).toEqual([from, to, 409, 'files_move_crosses_config', undefined]);
    }
    expect([fx.headOf(w), driveFiles(volume)]).toEqual([head, { 'Agents/alpha/notes.md': NOTES }]);
  });

  test('sharing: /Agents/alpha.yaml takes a config grant, /Agents/alpha a Drive folder grant (a person, a team or an agent: A2.10); /Agents stays the config folder', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    const runner = await runnerOf(w, 'alpha');
    const access = async (path: string) => (await files(w.token, 'GET', `${driveId}/access?path=${q(path)}`)).json;

    // The config view names the role rule (`generalAccess`); the Drive view does not.
    expect(await access('/Agents/alpha.yaml')).toMatchObject({ path: '/Agents/alpha.yaml', grants: [], generalAccess: { action: 'project.agent.write' } });
    expect(await access('/Agents')).toMatchObject({ path: '/Agents', generalAccess: { action: 'project.agent.write' } });
    const bot = await access('/Agents/alpha');
    expect(bot).toMatchObject({ path: '/Agents/alpha', access: 'manage', grantable: true });
    expect('generalAccess' in bot).toBe(false);

    // Both take a person: the Bot folder a Drive grant, the definition a config grant.
    const person = await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/alpha', principalType: 'user', principalId: runner.userId, level: 'read' } });
    expect(person.status).toBe(200);
    expect((await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/alpha.yaml', principalType: 'user', principalId: runner.userId, level: 'write' } })).status).toBe(200);
    expect((await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/alpha', principalType: 'agent', principalId: 'worker', level: 'read' } })).status).toBe(200);

    const grantsAt = async (path: string) => ((await access(path)).grants as Array<{ principalType: string; level: string; inherited: boolean }>).map((g) => [g.principalType, g.level, g.inherited]);
    expect(await grantsAt('/Agents/alpha.yaml')).toEqual([['user', 'write', false]]);
    expect((await grantsAt('/Agents/alpha')).sort()).toEqual([
      ['agent', 'read', false],
      ['user', 'read', false],
    ]);
    // Each is its own object: the config grant is a `config` row, the Drive grant a `folder` row.
    const rows = (await db.execute(sql`
      select object_type, object_id, principal_type from kortix.role_assignments
       where scope_type = 'project' and scope_id = ${w.projectId} and object_type in ('config', 'folder') and object_id like '%alpha%'
       order by object_type, principal_type`)) as unknown as Array<{ object_type: string; object_id: string; principal_type: string }>;
    expect(rows.map((r) => [r.object_type, r.principal_type, r.object_id.endsWith('/Agents/alpha.yaml') || r.object_id === '/Agents/alpha.yaml', r.object_id.endsWith('/Agents/alpha')])).toEqual([
      ['config', 'user', true, false],
      // An agent's grant names its service account.
      ['folder', 'service_account', false, true],
      ['folder', 'user', false, true],
    ]);
  });

  test('a restore: a version whose /Agents holds only Bot folders goes on to storage; one with a stray file there answers 409 naming it', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: true });
    const { driveId } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES }, { vd_bots: { 'Agents/alpha/notes.md': 'Older notes.\n' }, vd_stray: { 'Agents/notes.txt': 'stray\n' } });
    const restore = (versionId: string) => files(w.token, 'POST', `${driveId}/restore`, { json: { versionId } });
    expect(refusal(await restore('vd_stray'))).toEqual([409, 'files_reserved_name_taken', ['/Agents/notes.txt']]);
    // Past the reserved names: the fake has no restore route, so storage's own answer comes back.
    expect((await restore('vd_bots')).json.code).not.toBe('files_reserved_name_taken');
  });
});

describe('the switch of path_access to on (AD30, with AD36)', () => {
  test('kortix_bot on: a Drive /Agents that holds only Bot folders (and .keep markers) is accepted', async () => {
    const w = await agentsWorkspace({ pathAccess: false, kortixBot: true });
    await driveOf(w, { 'Agents/.keep': '', 'Agents/alpha/notes.md': NOTES, 'Agents/beta/.keep': '', 'Agents/old-bot/notes.md': 'A removed agent\'s files.\n', 'team/a.md': 'team notes\n' });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200 });
    expect(await storedOverrides(w.projectId)).toMatchObject({ path_access: true, kortix_bot: true });
  });

  test('kortix_bot on: a stray file, a non-Bot folder, a Drive share of /Agents itself or a lookalike top name → 409 naming each; the flag stays off', async () => {
    const w = await agentsWorkspace({ pathAccess: false, kortixBot: true });
    const { volume, driveId } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES, 'Agents/notes.txt': 'stray\n', 'Agents/Archive/x.md': 'stray\n', 'agents/x.md': 'a lookalike\n' });
    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 409, body: { code: 'files_reserved_name_taken', folders: ['/Agents/Archive', '/Agents/notes.txt', '/agents'] } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: false, kortix_bot: true });

    // Only Bot folders left on the Drive, but a share of /Agents itself would reach every Bot folder unseen: refused.
    fake.volumes.get(volume)!.set('', new Map([['Agents/alpha/notes.md', NOTES]]));
    bustVolumeListCache(volume);
    const agent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    const grantId = await setFolderGrant({ drive: (await getDrive(driveId))!, path: '/Agents', principal: { type: 'agent', id: agent }, level: 'read', grantedBy: w.owner });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 409, body: { code: 'files_reserved_name_taken', folders: ['/Agents'] } });

    // A share of a Bot folder is the Drive's: accepted.
    const drive = (await getDrive(driveId))!;
    await removeFolderGrant(drive, grantId);
    await setFolderGrant({ drive, path: '/Agents/alpha', principal: { type: 'agent', id: agent }, level: 'read', grantedBy: w.owner });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200 });
    expect(await storedOverrides(w.projectId)).toMatchObject({ path_access: true });
  });

  test('kortix_bot off: any Drive /Agents → 409 /Agents, as before (its Bot folders would not show)', async () => {
    const w = await agentsWorkspace({ pathAccess: false, kortixBot: false });
    await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 409, body: { code: 'files_reserved_name_taken', folders: ['/Agents'] } });
    expect(await storedOverrides(w.projectId)).toEqual({ config_volume: true, path_access: false, kortix_bot: false });
  });
});

describe('kortix_bot off, path_access on: /Agents is the config tree alone (PR6a)', () => {
  test('a Drive Bot folder is not listed; a path in it is no config path (404 read, 400 write); a stray name answers 400', async () => {
    const w = await agentsWorkspace({ pathAccess: true, kortixBot: false });
    const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES });
    expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([
      { path: '/Agents/alpha.yaml', type: 'file', access: 'manage' },
      { path: '/Agents/worker.yaml', type: 'file', access: 'manage' },
    ]);
    expect((await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).status).toBe(404);
    for (const path of ['/Agents/alpha/notes.md', '/Agents/notes.txt']) {
      const write = await files(w.token, 'PUT', `${driveId}/files/content?path=${q(path)}`, { body: 'x' });
      expect([path, write.status, write.json.code]).toEqual([path, 400, 'config_tree_path_invalid']);
    }
    expect((await files(w.token, 'GET', `${driveId}/access?path=${q('/Agents/alpha')}`)).status).toBe(404);
    expect(driveFiles(volume)).toEqual({ 'Agents/alpha/notes.md': NOTES });
  });
});

describe("path_access off: /Agents is the Drive's, as before, with kortix_bot on and off", () => {
  for (const kortixBot of [true, false]) {
    test(`kortix_bot ${kortixBot ? 'on' : 'off'}: every path in /Agents lists, reads, writes and shares on the Drive`, async () => {
      const w = await agentsWorkspace({ pathAccess: false, kortixBot });
      const { driveId, volume } = await driveOf(w, { 'Agents/alpha/notes.md': NOTES, 'Agents/notes.txt': 'a Drive file\n', 'team/a.md': 'team notes\n' });
      const runner = await runnerOf(w, 'alpha');
      expect(entriesOf(await files(w.token, 'GET', `${driveId}/files?path=/Agents`))).toEqual([
        { path: '/Agents/alpha', type: 'dir', access: 'manage' },
        { path: '/Agents/notes.txt', type: 'file', access: 'manage' },
      ]);
      // A runner reaches the Bot folder only through kortix_bot.
      const asRunner = await files(runner.token, 'GET', `${driveId}/files?path=/Agents`);
      expect([asRunner.status, entriesOf(asRunner)]).toEqual(kortixBot ? [200, [{ path: '/Agents/alpha', type: 'dir', access: 'read' }]] : [404, []]);
      expect((await files(w.token, 'GET', `${driveId}/files/content?path=${q('/Agents/alpha/notes.md')}`)).text).toBe(NOTES);
      const head = fx.headOf(w);
      for (const path of ['/Agents/alpha.yaml', '/Agents/more.txt', '/Agents/alpha/more.md']) {
        expect([path, (await files(w.token, 'PUT', `${driveId}/files/content?path=${q(path)}`, { body: 'x' })).status]).toEqual([path, 200]);
      }
      expect((await files(w.token, 'POST', `${driveId}/files/mkdir`, { json: { path: '/Agents/Archive' } })).status).toBe(200);
      expect(fx.headOf(w)).toBe(head);
      expect(Object.keys(driveFiles(volume))).toEqual(['Agents/Archive/.keep', 'Agents/alpha.yaml', 'Agents/alpha/more.md', 'Agents/alpha/notes.md', 'Agents/more.txt', 'Agents/notes.txt', 'team/a.md']);
      const bot = (await files(w.token, 'GET', `${driveId}/access?path=${q('/Agents/alpha')}`)).json;
      expect([bot.path, 'generalAccess' in bot]).toEqual(['/Agents/alpha', false]);
      expect((await files(w.token, 'PUT', `${driveId}/access`, { json: { path: '/Agents/alpha', principalType: 'agent', principalId: 'worker', level: 'read' } })).status).toBe(200);
    });
  }
});
