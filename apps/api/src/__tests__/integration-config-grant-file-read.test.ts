/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * a config grant satisfies the `project.file.read` gate of the raw config
 * routes for the paths it opens (Drive-style Access Plan S4).
 *
 * The built-in project member role holds no `project.file.read`. With
 * `path_access` on, a config grant at read or above that covers every path
 * of one request stands for that right in that request:
 * - `GET /files/content` and `GET /files/raw`: the path read;
 * - `POST /config/changes`: every path the change writes or removes;
 *   `POST /config/restore`: every path it names.
 * After the gate the read scope and the write path decide as before: the
 * path's level decides the write (PR4: write saves directly, with no
 * `project.gitops.push` asked of a person; read holds the change as a
 * suggestion). A request with a path no grant opens, a restore of
 * everything, a session of the person (it never reaches its person's
 * grants), and every request with the flag off answer as before: 403 naming
 * `project.file.read`. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');
const { setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');

const world = pathAccessSeedWorld('kortix-config-file-read-');
const { fx, workspaceAt } = world;

beforeAll(() => world.setup('integration-config-grant-file-read'));
afterAll(() => world.teardown());

const FILES: Record<string, string> = { ...CONFIG, 'workflows/x.md': 'X1\n', 'tools/y.md': 'Y1\n' };
const FILE_READ = 'project.file.read';

/** A person of `w`'s account: the built-in project member role, or a custom project role of `actions`. Their id and a bearer. */
async function person(w: Workspace, role: 'member' | { actions: string[] }) {
  const made = await personRow(w, role);
  const token = (await createAccountToken({ accountId: w.accountId, userId: made.userId, name: 'synthetic-file-read' })).secretKey;
  return { userId: made.userId, as: { ...w, token } as Workspace };
}

/** A workspace key of `userId` in `w`, scoped to `permissions` (a custom key scope). */
async function scopedKey(w: Workspace, userId: string, permissions: string[]): Promise<Workspace> {
  const token = (await createAccountToken({ accountId: w.accountId, userId, projectId: w.projectId, name: 'synthetic-scoped-key', scopes: { permissions } })).secretKey;
  return { ...w, token };
}

async function personRow(w: Workspace, role: 'member' | { actions: string[] }) {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`file-read-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  if (role === 'member') await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: 'member' });
  else {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `file-read-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  return { userId };
}

/** The owner shares tree path `path` with person `userId` at `level` through the Drive access route. */
async function share(w: Workspace, path: string, userId: string, level: 'read' | 'write') {
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const r = await call(w, 'PUT', `/v1/drives/${drive.driveId}/access`, { path, principalType: 'user', principalId: userId, level });
  expect([path, r.status]).toEqual([path, 200]);
}

const content = (as: Workspace, path: string) => call(as, 'GET', `/v1/projects/${as.projectId}/files/content?path=${encodeURIComponent(path)}`);
const raw = (as: Workspace, path: string) => call(as, 'GET', `/v1/projects/${as.projectId}/files/raw?path=${encodeURIComponent(path)}`);
const save = (as: Workspace, w: Workspace, files: Record<string, string>) =>
  call(as, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: a grant saves',
    files: Object.entries(files).map(([path, text]) => ({ path, content: text })),
    removes: [],
  });

describe('a read grant on /Config/workflows: the member reads there, and only there', () => {
  test('content and raw of workflows/x.md 200; tools/y.md 403 as before; a save passes the gate and is held as a suggestion', async () => {
    const w = await workspaceAt('seeded', FILES);
    const member = await person(w, 'member');
    // Before the share: the member has no project.file.read, exactly as today.
    expect(await content(member.as, 'workflows/x.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    await share(w, '/Config/workflows', member.userId, 'read');

    expect(await content(member.as, 'workflows/x.md')).toMatchObject({ status: 200, body: { path: 'workflows/x.md', content: 'X1\n' } });
    expect((await raw(member.as, 'workflows/x.md')).status).toBe(200);
    // A path no grant opens: the gate answers as before.
    expect(await content(member.as, 'tools/y.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await raw(member.as, 'tools/y.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await content(member.as, 'kortix.yaml')).toMatchObject({ status: 403, body: { action: FILE_READ } });

    // A save of the granted path passes the read gate; at read, the write decision holds it for a person (PR4).
    const saved = await save(member.as, w, { 'workflows/x.md': 'X2\n' });
    expect(saved).toMatchObject({ status: 202, body: { held: true, status: 'held', reason: { code: 'config_level_insufficient' } } });
    expect(await content(w, 'workflows/x.md')).toMatchObject({ status: 200, body: { content: 'X1\n' } });
  });
});

describe('a config grant opens only config paths, and only at the config volume head (never a git ref, never an older version)', () => {
  test('a /Config read grant: workflows/x.md at the head 200; src/index.ts and README.md at the head, src/index.ts and workflows/x.md at a git commit, workflows/x.md at an older volume version: 403 as with no grant', async () => {
    // Git holds the whole repository (app source too); the volume holds the config only.
    const w = await fx.workspace('on', { main: { ...FILES, 'src/index.ts': 'export const secret = 1;\n' }, volume: FILES });
    await db
      .update(projects)
      .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } })
      .where(eq(projects.projectId, w.projectId));
    expect(await world.operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const member = await person(w, 'member');
    await share(w, '/Config', member.userId, 'read');
    const at = (path: string, ref: string) => call(member.as, 'GET', `/v1/projects/${w.projectId}/files/content?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(ref)}`);
    const rawAt = (path: string, ref: string) => call(member.as, 'GET', `/v1/projects/${w.projectId}/files/raw?path=${encodeURIComponent(path)}&ref=${encodeURIComponent(ref)}`);

    expect(await content(member.as, 'workflows/x.md')).toMatchObject({ status: 200, body: { content: 'X1\n' } });
    expect((await raw(member.as, 'workflows/x.md')).status).toBe(200);
    // No config path: the grant stands for nothing, at the head or anywhere.
    for (const path of ['src/index.ts', 'README.md']) {
      expect([path, await content(member.as, path)]).toMatchObject([path, { status: 403, body: { code: 'project_role_insufficient', action: FILE_READ } }]);
      expect([path, await raw(member.as, path)]).toMatchObject([path, { status: 403, body: { action: FILE_READ } }]);
    }
    // A git commit: git serves the read, never the grant.
    const commit = fx.tipOf(w.bare);
    for (const path of ['src/index.ts', 'workflows/x.md']) {
      expect([path, await at(path, commit)]).toMatchObject([path, { status: 403, body: { code: 'project_role_insufficient', action: FILE_READ } }]);
      expect([path, await rawAt(path, commit)]).toMatchObject([path, { status: 403, body: { action: FILE_READ } }]);
    }
    // An older config volume version: only the head opens through the grant.
    const older = fx.headOf(w);
    expect(await save(w, w, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await at('workflows/x.md', older)).toMatchObject({ status: 403, body: { code: 'project_role_insufficient', action: FILE_READ } });
    expect(await at('workflows/x.md', fx.headOf(w))).toMatchObject({ status: 200, body: { content: 'X2\n' } });
    // The owner, who holds project.file.read, reads every one of them as before.
    expect(await call(w, 'GET', `/v1/projects/${w.projectId}/files/content?path=src%2Findex.ts&ref=${commit}`)).toMatchObject({ status: 200 });
    expect(await call(w, 'GET', `/v1/projects/${w.projectId}/files/content?path=workflows%2Fx.md&ref=${older}`)).toMatchObject({ status: 200, body: { content: 'X1\n' } });
  });
});

describe('a write grant on /Config/workflows: saves there, refused elsewhere', () => {
  test('a role with project.gitops.push and no project.file.read saves workflows/x.md; any path outside the grant: 403 project.file.read', async () => {
    const w = await workspaceAt('seeded', FILES);
    const pusher = await person(w, { actions: ['project.read', 'project.gitops.push'] });
    await share(w, '/Config/workflows', pusher.userId, 'write');

    expect(await save(pusher.as, w, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await content(w, 'workflows/x.md')).toMatchObject({ status: 200, body: { content: 'X2\n' } });
    // Every path of the change must be open: one outside the grant refuses the whole change, nothing saved.
    expect(await save(pusher.as, w, { 'tools/y.md': 'Y2\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await save(pusher.as, w, { 'workflows/x.md': 'X3\n', 'tools/y.md': 'Y3\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await content(w, 'tools/y.md')).toMatchObject({ status: 200, body: { content: 'Y1\n' } });

    // A restore that names the path passes the gate; a restore of everything names no path: 403 as before.
    const head = fx.headOf(w);
    expect(await call(pusher.as, 'POST', `/v1/projects/${w.projectId}/config/restore`, { version: head, paths: ['workflows/x.md'] })).toMatchObject({ status: 200 });
    expect(await call(pusher.as, 'POST', `/v1/projects/${w.projectId}/config/restore`, { version: head })).toMatchObject({ status: 403, body: { action: FILE_READ } });

    // The built-in member with the same grant: past the read gate, the write grant saves directly (PR4 asks a person no
    // project.gitops.push).
    const member = await person(w, 'member');
    await share(w, '/Config/workflows', member.userId, 'write');
    expect(await save(member.as, w, { 'workflows/x.md': 'X4\n' })).toMatchObject({ status: 200, body: { status: 'applied' } });
  });
});

describe('a workspace key with a scope acts inside it: a grant never stands for what the scope leaves out', () => {
  test('the read gate: a scoped key of a granted member gets 403 key_scope_insufficient, or 403 for the role, never the grant', async () => {
    const w = await workspaceAt('seeded', FILES);
    const member = await person(w, 'member');
    await share(w, '/Config/workflows', member.userId, 'read');
    expect((await content(member.as, 'workflows/x.md')).status).toBe(200);
    // The scope leaves project.file.read out: IAM refuses for the key, and the grant does not stand for it.
    const workspaceRead = await scopedKey(w, member.userId, ['workspace.read']);
    expect(await content(workspaceRead, 'workflows/x.md')).toMatchObject({ status: 403, body: { code: 'key_scope_insufficient', action: FILE_READ } });
    // The scope holds the read, the role does not: still no fallback for a scoped key.
    const fileRead = await scopedKey(w, member.userId, ['project.file.read']);
    expect(await content(fileRead, 'workflows/x.md')).toMatchObject({ status: 403, body: { code: 'project_role_insufficient', action: FILE_READ } });
  });

  test('the Files tree and the raw routes agree: a scoped key reads through a grant only where it may read files', async () => {
    const w = await workspaceAt('seeded', FILES);
    const member = await person(w, 'member');
    await share(w, '/Config/workflows', member.userId, 'read');
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const tree = (as: Workspace) => call(as, 'GET', `/v1/drives/${drive.driveId}/files/content?path=${encodeURIComponent('/Config/workflows/x.md')}`);
    const listed = async (as: Workspace) => {
      const r = await call(as, 'GET', `/v1/drives/${drive.driveId}/files?path=${encodeURIComponent('/Config')}`);
      return r.status === 200 ? (r.body.entries as Array<{ path: string; access: string }>).map((e) => `${e.path}:${e.access}`) : r.status;
    };
    // No key scope: both read through the grant.
    expect(await tree(member.as)).toMatchObject({ status: 200, body: { text: 'X1\n' } });
    expect((await content(member.as, 'workflows/x.md')).status).toBe(200);
    expect(await listed(member.as)).toEqual(['/Config/workflows:read']);
    // A scope that leaves project.file.read out, and a scope that holds it while the role does not: neither route reads.
    for (const permissions of [['project.session.read'], ['project.file.read']]) {
      const key = await scopedKey(w, member.userId, permissions);
      expect([permissions, (await content(key, 'workflows/x.md')).status]).toEqual([permissions, 403]);
      expect([permissions, (await tree(key)).status]).toEqual([permissions, 404]);
      expect([permissions, await listed(key)]).toEqual([permissions, []]);
    }
  });

  test('check 2: a write grant raises a path only where the key scope holds its write action', async () => {
    const w = await workspaceAt('seeded', FILES);
    const writer = await person(w, { actions: ['project.read', 'project.file.read', 'project.gitops.push'] });
    await share(w, '/Config/workflows', writer.userId, 'write');
    // No key scope: the grant raises workflows/x.md to write, past the role's missing project.file.write.
    expect(await save(writer.as, w, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 200, body: { status: 'applied' } });
    const noWrite = await scopedKey(w, writer.userId, ['project.file.read', 'project.gitops.push']);
    expect(await save(noWrite, w, { 'workflows/x.md': 'X3\n' })).toMatchObject({ status: 403, body: { status: 'refused', code: 'key_scope_insufficient', action: 'project.file.write' } });
    expect(await content(w, 'workflows/x.md')).toMatchObject({ status: 200, body: { content: 'X2\n' } });
    const withWrite = await scopedKey(w, writer.userId, ['project.file.read', 'project.file.write', 'project.gitops.push']);
    expect(await save(withWrite, w, { 'workflows/x.md': 'X4\n' })).toMatchObject({ status: 200, body: { status: 'applied' } });
  });

  test("sharing: the owner's key shares only where its scope holds the path's write action", async () => {
    const w = await workspaceAt('seeded', FILES);
    const member = await person(w, 'member');
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const put = (as: Workspace) => call(as, 'PUT', `/v1/drives/${drive.driveId}/access`, { path: '/Config/workflows', principalType: 'user', principalId: member.userId, level: 'read' });
    // A key whose scope holds only reads makes no PUT at all (the key middleware).
    expect(await put(await scopedKey(w, w.owner, ['workspace.read']))).toMatchObject({ status: 403, body: { code: 'key_scope_read_only' } });
    // A key with a write in scope, but not the path's write action (project.file.write for /Config/workflows): the owner's role does not widen it.
    expect(await put(await scopedKey(w, w.owner, ['project.file.read', 'project.gitops.push']))).toMatchObject({ status: 403, body: { code: 'key_scope_insufficient' } });
    expect((await put(await scopedKey(w, w.owner, ['project.file.write']))).status).toBe(200);
    // The listing stays a read: the read key of the owner lists the path.
    const list = await call(await scopedKey(w, w.owner, ['workspace.read']), 'GET', `/v1/drives/${drive.driveId}/access?path=${encodeURIComponent('/Config/workflows')}`);
    expect(list.status).toBe(200);
  });
});

describe("an agent's key and a bot's key act inside their scope too: their config grants never raise a path the scope leaves out", () => {
  /** A key of agent `agent` or of bot `bot`, made through the workspace key route by the owner; its bearer and service account. */
  async function principalKey(w: Workspace, principal: { acts_as: 'agent'; agent: string } | { acts_as: 'bot'; bot: string }, permissions?: string[]) {
    const r = await call(w, 'POST', `/v1/workspaces/${w.projectId}/keys`, { ...principal, name: 'synthetic-principal-key', ...(permissions ? { scopes: permissions } : {}) });
    expect([r.status, r.body.code ?? null, r.status === 201 ? null : JSON.stringify(r.body)]).toEqual([201, null, null]);
    const [row] = await db.execute<{ id: string }>(sql`
      select sa.service_account_id::text as id from kortix.account_tokens t
        join kortix.service_accounts sa on sa.service_account_id = t.user_id
       where t.secret_key_hash is not null and t.account_id = ${w.accountId} and t.name = 'synthetic-principal-key'
       order by t.created_at desc limit 1`);
    return { as: { ...w, token: r.body.secret_key as string } as Workspace, serviceAccountId: row!.id };
  }

  test("an agent key scoped to file.read and automerge: the agent's seeded /Config write does not save workflows/x.md (held for a person, and a key names no session: 403, nothing saved); a key whose scope holds file.write saves", async () => {
    const w = await workspaceAt('seeded', FILES);
    const narrow = await principalKey(w, { acts_as: 'agent', agent: 'writer' }, ['project.file.read', 'project.config.automerge']);
    // Below write, a governed agent's change is held for a person to merge; a key has no session to hold it for.
    expect(await save(narrow.as, w, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 403, body: { code: 'config_hold_needs_session' } });
    expect(await content(w, 'workflows/x.md')).toMatchObject({ status: 200, body: { content: 'X1\n' } });
    const wide = await principalKey(w, { acts_as: 'agent', agent: 'writer' }, ['project.file.read', 'project.file.write', 'project.config.automerge']);
    expect(await save(wide.as, w, { 'workflows/x.md': 'X3\n' })).toMatchObject({ status: 200, body: { status: 'applied' } });
  });

  test("a bot key: its creator grant (manage on /Agents/writer-edit.yaml) saves the agent's prompt with no key scope, and not with a scope that leaves project.agent.write out", async () => {
    const w = await workspaceAt('seeded', FILES);
    const open = await principalKey(w, { acts_as: 'bot', bot: 'synthetic-bot' });
    // A custom role for the bot: it reads and pushes config, and never writes agents by its role.
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `bot-${roleId.slice(0, 8)}`, name: 'Synthetic bot role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(['project.read', 'project.file.read', 'project.gitops.read', 'project.gitops.push'].map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'service_account', ${open.serviceAccountId}, ${roleId}, 'project', ${w.projectId})`);
    clearAuthorizeCaches();
    await withConfigGrantLock(w.projectId, () =>
      setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path: '/Agents/writer-edit.yaml', principal: { type: 'agent', id: open.serviceAccountId }, level: 'manage', source: 'system', grantedBy: null }),
    );
    // The prompt beside the agent file takes its level (`levelTreePath`); a manifest part would also need check 3's section action.
    const edit = (text: string) => ({ 'agents/writer-edit.md': `${text}\n` });
    expect(await save(open.as, w, edit('By the bot.'))).toMatchObject({ status: 200, body: { status: 'applied' } });
    const narrow = await principalKey(w, { acts_as: 'bot', bot: 'synthetic-bot' }, ['project.file.read', 'project.gitops.push']);
    expect(await save(narrow.as, w, edit('Outside the scope.'))).toMatchObject({ status: 403, body: { status: 'refused', code: 'key_scope_insufficient', action: 'project.agent.write' } });
  });
});

describe('a session of the person, and the flag off, get nothing from the grant', () => {
  test("the member's My Kortix session: 403 on read and save; path_access off: a stored grant opens nothing", async () => {
    const w = await workspaceAt('seeded', FILES);
    const member = await person(w, 'member');
    await share(w, '/Config/workflows', member.userId, 'write');
    expect((await content(member.as, 'workflows/x.md')).status).toBe(200);
    const { bearer } = await fx.myKortixSession(w, member.userId);
    expect(await content(bearer, 'workflows/x.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await save(bearer, w, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });

    const off = await workspaceAt('off', FILES);
    const offMember = await person(off, { actions: ['project.read', 'project.gitops.push'] });
    await withConfigGrantLock(off.projectId, () =>
      setConfigGrant({
        accountId: off.accountId,
        projectId: off.projectId,
        path: '/Config/workflows',
        principal: { type: 'user', id: offMember.userId },
        level: 'write',
        source: 'manual',
        grantedBy: off.owner,
      }),
    );
    expect(await content(offMember.as, 'workflows/x.md')).toMatchObject({ status: 403, body: { action: FILE_READ } });
    expect(await save(offMember.as, off, { 'workflows/x.md': 'X2\n' })).toMatchObject({ status: 403, body: { action: FILE_READ } });
  });
});
