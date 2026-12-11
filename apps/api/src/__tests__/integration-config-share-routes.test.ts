/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): sharing a config tree path while `path_access` is on
 * (Drive-style Access Plan A2.5, AD18, T7; A2.7 for `/Project`).
 *
 * `PUT /v1/drives/:id/access` on `/Agents`, `/Skills`, `/Config` or a path
 * below them writes a config grant (`object_type = 'config'`, never a Files
 * grant) to a person, a team or an agent:
 * - only a principal that manages the path, or a workspace owner or admin;
 *   a writer gets 403, and a session never shares (403 `session_cannot_share`);
 * - the path must exist in the served config (404) and the agent must be
 *   declared (404); the person must reach the workspace and the team be one
 *   of the account (400 `grantee_not_in_workspace`);
 * - `GET …/access` lists the config grants on the path and above it, and the
 *   role rule as `generalAccess`; a principal that cannot see the path gets 404;
 * - `DELETE …/access/:grantId` removes a config grant, the one that gives a
 *   seeded agent its read at the path too (T15 is gone with A5.2: the agent's
 *   running sessions take their narrower view, integration-config-view-revocation).
 * With `path_access` on, `/Project` is shared like any folder; off, it is
 * refused as before. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, LISTS, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountGroupMembers, accountGroups, accountMembers, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { clearWorkspaceFacts } = await import('../iam/workspace-facts');
const { db } = await import('../shared/db');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive } = await import('../drives/service');
const { setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');
const { upsertResourceGrant } = await import('../iam');

const world = pathAccessSeedWorld('kortix-config-share-');
const { fx, operatorPut, workspaceAt, configRows } = world;

beforeAll(() => world.setup('integration-config-share-routes'));
afterAll(() => world.teardown());

type Grant = { grantId: string; path: string; inherited: boolean; system: boolean; principalType: string; principalId: string; label: string; level: string };
type Access = { path: string; access: string; grantable: boolean; grants: Grant[]; generalAccess?: { action: string; level: string; others: string } };

/** A person of `w`'s account with a system project role, a custom one of `actions`, or none; their id and bearer. */
async function person(w: Workspace, role: { projectRole: 'manager' | 'member' } | { actions: string[] } | 'none', accountRole: 'member' | 'admin' = 'member') {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`share-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole, isSuperAdmin: false });
  if (role !== 'none' && 'projectRole' in role) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: role.projectRole });
  else if (role !== 'none') {
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `share-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
    await db.insert(iamRoleActions).values(role.actions.map((action) => ({ roleId, action })));
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  }
  clearAuthorizeCaches();
  const token = (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-share-person' })).secretKey;
  return { userId, w: { ...w, token } as Workspace };
}

/** A seeded workspace and its Drive. */
async function sharing(state: 'seeded' | 'unseeded' | 'off' = 'seeded', files: Record<string, string> = CONFIG) {
  const w = await workspaceAt(state, files);
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  const access = `/v1/drives/${drive.driveId}/access`;
  const put = (as: Workspace, body: Record<string, unknown>) => call(as, 'PUT', access, body);
  const get = (as: Workspace, path: string) => call(as, 'GET', `${access}?path=${encodeURIComponent(path)}`);
  const del = (as: Workspace, grantId: string) => call(as, 'DELETE', `${access}/${grantId}`);
  return { w, put, get, del };
}

/** A config grant stored as the share route stores it. */
const grant = (w: Workspace, path: string, principal: { type: 'user' | 'agent'; id: string }, level: 'read' | 'write' | 'manage') =>
  withConfigGrantLock(w.projectId, () => setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal, level, source: 'manual', grantedBy: w.owner }));

const READS_FILES = ['project.read', 'project.file.read'];

describe('sharing a config path', () => {
  test('the owner shares an agent file with a person and an agent; it reads back with the role rule as general access; only config rows (T7)', async () => {
    const { w, put, get } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const toPerson = await put(w, { path: '/Agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' });
    expect(toPerson.status).toBe(200);
    const toAgent = await put(w, { path: '/Agents/writer.yaml', principalType: 'agent', principalId: 'drafter', level: 'write' });
    expect(toAgent.status).toBe(200);

    const read = await get(w, '/Agents/writer.yaml');
    expect(read.status).toBe(200);
    const body = read.body as unknown as Access;
    expect(body).toMatchObject({ path: '/Agents/writer.yaml', access: 'manage', grantable: true, generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' } });
    const own = body.grants.filter((g) => g.path === '/Agents/writer.yaml' && !g.system);
    expect(own.map((g) => [g.principalType, g.principalType === 'agent' ? g.label : g.principalId, g.level, g.inherited]).sort()).toEqual([
      ['agent', 'drafter', 'write', false],
      ['agent', 'writer', 'read', false],
      ['user', member.userId, 'read', false],
    ]);
    // The seed rows on /Agents are inherited.
    expect(body.grants.some((g) => g.path === '/Agents' && g.inherited && g.label === 'writer' && g.level === 'manage')).toBe(true);
    expect((toPerson.body as { grantId: string }).grantId).toBe(own.find((g) => g.principalType === 'user')!.grantId);

    // Config rows only, never a Files grant of a config tree path.
    const [files] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from kortix.role_assignments
       where object_type = 'folder' and scope_id::text = ${w.projectId} and split_part(object_id, '/', 2) in ('Agents', 'Skills', 'Config')`);
    expect(files!.n).toBe(0);
    expect((await configRows(w)).filter((r) => r.path === '/Agents/writer.yaml' && r.source === 'manual').map((r) => [r.who, r.level]).sort()).toEqual([
      ['agent:drafter', 'write'],
      [`user:${member.userId}`, 'read'],
    ]);

    // A team of the account; /Config's general access is project.file.write at write. A plain member (no
    // project.file.read) reads nothing in /Config and /Skills by the role rule: `others` says none there (A2.11).
    const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: member.userId });
    expect((await put(w, { path: '/Config', principalType: 'group', principalId: team!.groupId, level: 'write' })).status).toBe(200);
    expect((await get(w, '/Config')).body).toMatchObject({ access: 'write', generalAccess: { action: 'project.file.write', level: 'write', others: 'none' } });
    expect((await get(w, '/Skills')).body).toMatchObject({ generalAccess: { action: 'project.skill.write', level: 'write', others: 'none' } });
    expect((await get(w, '/Agents')).body).toMatchObject({ generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' } });
  });

  test('who may share: manage there, or an owner or admin; write → 403; a session never shares', async () => {
    const { w, put, get, del } = await sharing();
    const target = await person(w, { actions: READS_FILES });
    const body = (path: string) => ({ path, principalType: 'user', principalId: target.userId, level: 'read' });

    // A manager writes agents: manage on /Agents (the role rule); writes /Config only.
    const manager = await person(w, { projectRole: 'manager' });
    expect((await put(manager.w, body('/Agents/writer.yaml'))).status).toBe(200);
    expect((await put(manager.w, body('/Config/kortix.yaml'))).status).toBe(403);
    // An account admin with no project role shares everywhere (AD18).
    const admin = await person(w, { actions: ['project.read'] }, 'admin');
    expect((await put(admin.w, body('/Config/kortix.yaml'))).status).toBe(200);
    // The owner writes /Config/kortix.yaml (not manage) and still shares it.
    expect((await put(w, body('/Skills/triage'))).status).toBe(200);

    // A shared write is not manage; a shared manage is.
    const writer = await person(w, { actions: READS_FILES });
    const manages = await person(w, { actions: READS_FILES });
    await grant(w, '/Agents/drafter.yaml', { type: 'user', id: writer.userId }, 'write');
    await grant(w, '/Agents/drafter.yaml', { type: 'user', id: manages.userId }, 'manage');
    const refused = await put(writer.w, body('/Agents/drafter.yaml'));
    expect([refused.status, refused.body.message ?? refused.body.error]).toEqual([403, 'You cannot change who has access to this path']);
    // The refusal names one code (share_needs_manage); the rest of the body is as before.
    const REFUSED = { error: true, message: 'You cannot change who has access to this path', status: 403, code: 'share_needs_manage' };
    expect(refused.body).toEqual(REFUSED);
    // Stopping a share below manage: the same refusal.
    const theirs = ((await get(w, '/Agents/drafter.yaml')).body as unknown as Access).grants.find((g) => g.principalType === 'user' && g.principalId === manages.userId)!;
    const unshared = await del(writer.w, theirs.grantId);
    expect([unshared.status, unshared.body]).toEqual([403, REFUSED]);
    expect((await put(manages.w, body('/Agents/drafter.yaml'))).status).toBe(200);
    // ...on that file only. IAM closes every agent to a member-tier role no agent grant names (the read scope):
    // an agent file no config grant opens to them is not theirs to see (404).
    expect((await put(manages.w, body('/Agents/reader.yaml'))).status).toBe(404);

    // project.read only: /Config is not theirs to see; nor is an agent file, until IAM opens the agent to them.
    const viewer = await person(w, { actions: ['project.read'] });
    expect((await get(viewer.w, '/Agents/writer.yaml')).status).toBe(404);
    expect((await get(viewer.w, '/Config')).status).toBe(404);
    expect((await put(viewer.w, body('/Config'))).status).toBe(404);
    expect((await put(viewer.w, body('/Agents/writer.yaml'))).status).toBe(404);

    // A session never shares, even one whose agent manages /Agents.
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    const fromSession = await put(bearer, body('/Agents/writer.yaml'));
    expect([fromSession.status, fromSession.body.code]).toEqual([403, 'session_cannot_share']);
    const someGrant = ((await get(w, '/Agents/drafter.yaml')).body as unknown as Access).grants.find((g) => g.principalType === 'user')!;
    expect((await del(bearer, someGrant.grantId)).body.code).toBe('session_cannot_share');
    const myKortix = await fx.myKortixSession(w, w.owner);
    expect((await put(myKortix.bearer, body('/Agents/writer.yaml'))).body.code).toBe('session_cannot_share');

    // IAM opens `writer` to the viewer (an agent grant): its file reads (project.read reads every agent's view), and they still cannot share it.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'writer', principalType: 'member', principalId: viewer.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect((await get(viewer.w, '/Agents/writer.yaml')).body).toMatchObject({ access: 'read' });
    expect((await put(viewer.w, body('/Agents/writer.yaml'))).status).toBe(403);
  });

  test('refusals: a path the config does not hold, an unknown agent → 404; an unknown person or team → 400 grantee_not_in_workspace; a Files folder shared with a person → a Files grant, never a config one (A2.10)', async () => {
    const { w, put } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const share = (path: string, principalType: string, principalId: string) => put(w, { path, principalType, principalId, level: 'read' });
    expect((await share('/Agents/nobody.yaml', 'user', member.userId)).status).toBe(404);
    expect((await share('/Config/workflows', 'user', member.userId)).status).toBe(404);
    expect((await share('/Config/agents/writer.yaml', 'user', member.userId)).status).toBe(404);
    expect((await share('/Agents/writer.yaml', 'agent', 'nobody')).status).toBe(404);
    for (const type of ['user', 'group'] as const) {
      const unknown = await share('/Agents/writer.yaml', type, crypto.randomUUID());
      expect([unknown.status, unknown.body.code]).toEqual([400, 'grantee_not_in_workspace']);
      const notUuid = await share('/Agents/writer.yaml', type, 'not-a-uuid');
      expect([notUuid.status, notUuid.body.code]).toEqual([400, 'grantee_not_in_workspace']);
    }
    const files = await share('/Shared', 'user', member.userId);
    expect(files.status).toBe(200);
    expect((await configRows(w)).filter((r) => r.source === 'manual')).toEqual([]);
  });
});

describe('a grantee must reach the workspace (400 grantee_not_in_workspace)', () => {
  test("an account member of the account's one workspace reaches it (membership is access): 200, and the grant survives a re-seed; in an account of several workspaces, no role on this one → 400", async () => {
    const { w, put } = await sharing();
    const accountOnly = await person(w, 'none');
    expect((await put(w, { path: '/Skills/triage', principalType: 'user', principalId: accountOnly.userId, level: 'read' })).status).toBe(200);
    // The re-seed prunes the grants of whoever no longer reaches the workspace: this member still reaches it.
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect((await configRows(w)).filter((r) => r.who === `user:${accountOnly.userId}`).map((r) => [r.path, r.level, r.source])).toEqual([['/Skills/triage', 'read', 'manual']]);

    // An account of several workspaces (split_pending): an account member reaches only a workspace they hold a role on.
    const several = await sharing();
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, several.w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const elsewhere = await person(several.w, 'none');
    const outside = await several.put(several.w, { path: '/Skills/triage', principalType: 'user', principalId: elsewhere.userId, level: 'read' });
    expect([outside.status, outside.body.code, outside.body.message]).toEqual([
      400,
      'grantee_not_in_workspace',
      'This person has no access to this workspace. Add them to the workspace first, then share.',
    ]);
    expect((await configRows(several.w)).filter((r) => r.source === 'manual')).toEqual([]);
  });

  test('a team of another account → 400, no row; a custom role, a team grant and an account admin reach it → 200', async () => {
    const { w, put } = await sharing();
    const share = (principalType: 'user' | 'group', principalId: string) => put(w, { path: '/Skills/triage', principalType, principalId, level: 'read' });

    // A team of another account.
    const other = await workspaceAt('seeded');
    const [foreign] = await db.insert(accountGroups).values({ accountId: other.accountId, name: 'Synthetic foreign team' }).returning({ groupId: accountGroups.groupId });
    const team = await share('group', foreign!.groupId);
    expect([team.status, team.body.code]).toEqual([400, 'grantee_not_in_workspace']);
    expect((await configRows(w)).filter((r) => r.source === 'manual')).toEqual([]);

    // A custom project role, and a member of a team with a role on the project, reach it; so does an account admin.
    const custom = await person(w, { actions: READS_FILES });
    expect((await share('user', custom.userId)).status).toBe(200);
    const viaTeam = await person(w, 'none');
    const [own] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic project team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: own!.groupId, userId: viaTeam.userId });
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${w.accountId}::uuid, 'group', ${own!.groupId}::uuid, role_id, 'project', ${w.projectId}::uuid
        from kortix.roles where account_id is null and scope_type = 'project' and key = 'member'`);
    expect((await share('user', viaTeam.userId)).status).toBe(200);
    const admin = await person(w, 'none', 'admin');
    expect((await share('user', admin.userId)).status).toBe(200);
    expect((await share('group', own!.groupId)).status).toBe(200);
    expect((await configRows(w)).filter((r) => r.source === 'manual').map((r) => r.who).sort()).toEqual(
      [`group:${own!.groupId}`, `user:${admin.userId}`, `user:${custom.userId}`, `user:${viaTeam.userId}`].sort(),
    );
  });
});

describe('removing a config grant', () => {
  test("a person's grant → 204; the grant that holds a seeded agent's read → 204 (no 409 since A5.2); a write above a read → 204", async () => {
    const { w, put, get, del } = await sharing();
    const member = await person(w, { actions: READS_FILES });
    const { grantId } = (await put(w, { path: '/Skills/triage', principalType: 'user', principalId: member.userId, level: 'write' })).body as { grantId: string };
    expect((await del(w, grantId)).status).toBe(204);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);

    const grants = ((await get(w, '/Skills')).body as unknown as Access).grants;
    const drafterSkills = grants.find((g) => g.path === '/Skills' && g.label === 'drafter')!;
    expect(drafterSkills.level).toBe('read');
    // A write on a skill folder above the read goes.
    const raised = (await put(w, { path: '/Skills/triage', principalType: 'agent', principalId: 'drafter', level: 'write' })).body as { grantId: string };
    expect((await del(w, raised.grantId)).status).toBe(204);

    // The grant that holds drafter's read on /Skills goes too: its running sessions converge onto the narrower view.
    expect((await del(w, drafterSkills.grantId)).status).toBe(204);
    expect((await configRows(w)).some((r) => r.who === 'agent:drafter' && r.path === '/Skills')).toBe(false);

    // A person who only writes there cannot remove it.
    const writer = await person(w, { actions: READS_FILES });
    await grant(w, '/Skills/triage', { type: 'user', id: writer.userId }, 'write');
    const again = (await put(w, { path: '/Skills/triage', principalType: 'user', principalId: member.userId, level: 'read' })).body as { grantId: string };
    expect((await del(writer.w, again.grantId)).status).toBe(403);
  });

  test('not seeded: an agent grant goes (the live rule still reads every path)', async () => {
    const { w, put, del } = await sharing('unseeded');
    const { grantId } = (await put(w, { path: '/Skills', principalType: 'agent', principalId: 'reader', level: 'read' })).body as { grantId: string };
    expect((await del(w, grantId)).status).toBe(204);
  });
});

describe('/Project and the flag (A2.7)', () => {
  test('path_access on: /Project is shared like any folder; off: refused, and a config path is a Files path', async () => {
    const on = await sharing();
    expect(((await on.get(on.w, '/Project')).body as unknown as Access).grantable).toBe(true);
    expect((await on.put(on.w, { path: '/Project/docs', principalType: 'agent', principalId: 'writer', level: 'write' })).status).toBe(200);

    const off = await sharing('off');
    expect(((await off.get(off.w, '/Project')).body as unknown as Access).grantable).toBe(false);
    const refused = await off.put(off.w, { path: '/Project/docs', principalType: 'agent', principalId: 'writer', level: 'write' });
    expect([refused.status, refused.body.code]).toEqual([400, 'project_folder_not_shareable']);
    // Off, /Agents is no config path: a person is never a Files principal.
    const member = await person(off.w, { actions: READS_FILES });
    expect((await off.put(off.w, { path: '/Agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' })).status).toBe(400);
    expect(await configRows(off.w)).toEqual([]);
  });
});

describe('the read scope decides the share routes too (Q4): a path the caller cannot see is 404, and /Agents is never theirs to share', () => {
  test('a member with project.agent.write, to whom IAM closes `reader`: 404 on its file for list, share and remove; /Agents writes, never manages', async () => {
    const { w, put, get, del } = await sharing();
    // `reader` is granted to the owner only: IAM closes it to every other member.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'reader', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    clearAuthorizeCaches();
    const member = await person(w, { actions: ['project.read', 'project.file.read', 'project.agent.write'] });
    // IAM opens `writer` to the member (an agent grant); `reader` stays closed to them.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'writer', principalType: 'member', principalId: member.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const self = (path: string) => ({ path, principalType: 'user', principalId: member.userId, level: 'manage' });

    expect((await get(member.w, '/Agents/reader.yaml')).status).toBe(404);
    expect((await put(member.w, self('/Agents/reader.yaml'))).status).toBe(404);
    const other = await person(w, { actions: READS_FILES });
    const { grantId } = (await put(w, { path: '/Agents/reader.yaml', principalType: 'user', principalId: other.userId, level: 'read' })).body as { grantId: string };
    expect((await del(member.w, grantId)).status).toBe(404);
    // An agent IAM opens: its file is the member's to manage (the role rule).
    expect((await get(member.w, '/Agents/writer.yaml')).body).toMatchObject({ access: 'manage' });
    // /Agents holds `reader`: the role rule gives write there, never manage, so no self-share of the folder.
    expect((await get(member.w, '/Agents')).body).toMatchObject({ access: 'write' });
    expect((await put(member.w, self('/Agents'))).status).toBe(403);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);
    // The owner, whom IAM closes nothing to, still lists and shares it.
    expect((await get(w, '/Agents/reader.yaml')).status).toBe(200);
    // A grant that opens the agent to the member opens the path, as on a read.
    await grant(w, '/Agents/reader.yaml', { type: 'user', id: member.userId }, 'read');
    expect((await get(member.w, '/Agents/reader.yaml')).body).toMatchObject({ access: 'read' });
  });
});

describe('removing a person from the project takes their config grants (item 3)', () => {
  test('a member with manage on /Agents, removed and added back as a member: no config row, no manage on /Agents', async () => {
    const { w, put, get } = await sharing();
    const member = await person(w, { projectRole: 'member' });
    const shared = await put(w, { path: '/Agents', principalType: 'user', principalId: member.userId, level: 'manage' });
    expect(shared.status).toBe(200);
    const { grantId } = shared.body as { grantId: string };
    expect((await get(member.w, '/Agents')).body).toMatchObject({ access: 'manage' });

    expect((await call(w, 'DELETE', `/v1/projects/${w.projectId}/access/${member.userId}`)).status).toBe(200);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);
    // One audited revoke, by the person who removed them.
    const [revoked] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from kortix.audit_events
       where account_id = ${w.accountId} and action = 'iam.assignment.revoked' and resource_id = ${grantId}`);
    expect(revoked!.n).toBe(1);
    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/access/${member.userId}`, { role: 'member' })).status).toBe(200);
    clearAuthorizeCaches();
    expect((await get(member.w, '/Agents')).body).toMatchObject({ access: 'read' });
    // No grant opens an agent file to them again: a member-tier role sees none (404), and shares none.
    expect((await put(member.w, { path: '/Agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'manage' })).status).toBe(404);
    expect((await put(member.w, { path: '/Agents', principalType: 'user', principalId: member.userId, level: 'manage' })).status).toBe(403);
  });
});

describe('a person who stops reaching the workspace through a team loses their config shares (Strix 3)', () => {
  /** An account of several workspaces (split_pending), and a person who reaches `w` only through a new team with the member role on it. */
  async function viaTeamOnly() {
    const s = await sharing();
    await db.update(projects).set({ splitPending: true }).where(eq(projects.projectId, s.w.projectId));
    clearWorkspaceFacts();
    clearAuthorizeCaches();
    const member = await person(s.w, 'none');
    const [team] = await db.insert(accountGroups).values({ accountId: s.w.accountId, name: 'Synthetic reach team' }).returning({ groupId: accountGroups.groupId });
    await db.insert(accountGroupMembers).values({ groupId: team!.groupId, userId: member.userId });
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
      select ${s.w.accountId}::uuid, 'group', ${team!.groupId}::uuid, role_id, 'project', ${s.w.projectId}::uuid
        from kortix.roles where account_id is null and scope_type = 'project' and key = 'member'`);
    clearAuthorizeCaches();
    expect((await s.put(s.w, { path: '/Skills/triage', principalType: 'user', principalId: member.userId, level: 'read' })).status).toBe(200);
    const held = async () => (await configRows(s.w)).filter((r) => r.who === `user:${member.userId}`).map((r) => [r.path, r.level]);
    expect(await held()).toEqual([['/Skills/triage', 'read']]);
    return { ...s, member, teamId: team!.groupId, held };
  }

  test('removed from the team: the share goes; added back to the team: it does not count again', async () => {
    const { w, member, teamId, held } = await viaTeamOnly();
    const removed = await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${teamId}/members/${member.userId}`);
    expect([removed.status, removed.body.removed]).toEqual([200, true]);
    expect(await held()).toEqual([]);
    await db.insert(accountGroupMembers).values({ groupId: teamId, userId: member.userId });
    clearAuthorizeCaches();
    expect(await held()).toEqual([]);
  });

  test('the team deleted: the share goes', async () => {
    const { w, teamId, held } = await viaTeamOnly();
    const deleted = await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${teamId}`);
    expect([deleted.status, deleted.body.deleted]).toEqual([200, true]);
    expect(await held()).toEqual([]);
  });

  test('removed from a team while a role of their own still reaches the workspace: the share stays', async () => {
    const { w, member, teamId, held } = await viaTeamOnly();
    await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId: member.userId, projectRole: 'member' });
    expect((await call(w, 'DELETE', `/v1/accounts/${w.accountId}/iam/groups/${teamId}/members/${member.userId}`)).status).toBe(200);
    expect(await held()).toEqual([['/Skills/triage', 'read']]);
  });
});

describe("a prompt in the agents folder takes its agent file's access (item 2)", () => {
  test('/Config/agents/writer.md lists the access of /Agents/writer.yaml; a share of it is 400 naming that file', async () => {
    const { w, put, get } = await sharing('seeded', { ...CONFIG, 'agents/writer/prompt.md': 'Synthetic prompt.\n' });
    const member = await person(w, { actions: READS_FILES });
    const listed = await get(w, '/Config/agents/writer/prompt.md');
    expect(listed.status).toBe(200);
    const agentFile = (await get(w, '/Agents/writer.yaml')).body as unknown as Access;
    const prompt = listed.body as unknown as Access;
    expect(prompt.access).toBe(agentFile.access);
    expect(prompt.generalAccess).toEqual(agentFile.generalAccess);
    expect(prompt.grants.map((g) => g.grantId).sort()).toEqual(agentFile.grants.map((g) => g.grantId).sort());
    const refused = await put(w, { path: '/Config/agents/writer/prompt.md', principalType: 'user', principalId: member.userId, level: 'read' });
    expect([refused.status, refused.body.code, refused.body.message]).toEqual([400, 'config_path_follows_agent', 'Access to /Config/agents/writer/prompt.md follows /Agents/writer.yaml: share that instead.']);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);
  });
});

describe('path_access off: a share with a person answers as before config shares (item 7)', () => {
  // The route's answer before config shares: the zod 400 of a schema whose principal is an agent only.
  const BEFORE = {
    error: true,
    message: 'Validation failed',
    status: 400,
    issues: [{ code: 'invalid_value', values: ['agent'], path: ['principalType'], message: 'Invalid input: expected "agent"' }],
  };

  test('a Files folder: the same 400 body, with no caller loaded (a Drive that does not exist answers it too)', async () => {
    const { w, put } = await sharing('off');
    const member = await person(w, { actions: READS_FILES });
    const body = { path: '/Sales', principalType: 'user', principalId: member.userId, level: 'read' };
    expect(await put(w, body)).toMatchObject({ status: 400, body: BEFORE });
    // Only the Drive's flag is read: an unknown Drive gives the validation answer, not a 404.
    expect(await call(w, 'PUT', `/v1/drives/${crypto.randomUUID()}/access`, body)).toMatchObject({ status: 400, body: BEFORE });
    expect(await call(w, 'PUT', `/v1/drives/${crypto.randomUUID()}/access`, { ...body, principalType: 'group' })).toMatchObject({ status: 400 });
  });

  test('a person outside the workspace (another account): the same 400 body, flag off or on, never the 404 of the Drive', async () => {
    const off = await sharing('off');
    const on = await sharing();
    const stranger = await workspaceAt('off');
    for (const { w, put } of [off, on]) {
      const drive = await ensureProjectDrive(w.accountId, w.projectId);
      for (const path of ['/Agents/writer.yaml', '/Config', '/Sales']) {
        const body = { path, principalType: 'user', principalId: stranger.owner, level: 'read' };
        expect(await call(stranger, 'PUT', `/v1/drives/${drive.driveId}/access`, body)).toMatchObject({ status: 400, body: BEFORE });
      }
      // A team too.
      expect(await put(stranger, { path: '/Agents/writer.yaml', principalType: 'group', principalId: crypto.randomUUID(), level: 'read' })).toMatchObject({ status: 400 });
    }
  });

  test('a config tree path with the flag off: the same 400 body; on, a person on a Files folder: a Files share (A2.10), never a config grant', async () => {
    const off = await sharing('off');
    const member = await person(off.w, { actions: READS_FILES });
    expect(await off.put(off.w, { path: '/Agents/writer.yaml', principalType: 'user', principalId: member.userId, level: 'read' })).toMatchObject({ status: 400, body: BEFORE });
    const on = await sharing();
    const onMember = await person(on.w, { actions: READS_FILES });
    expect(await on.put(on.w, { path: '/Sales', principalType: 'user', principalId: onMember.userId, level: 'read' })).toMatchObject({ status: 200 });
    expect((await configRows(on.w)).some((r) => r.who === `user:${onMember.userId}`)).toBe(false);
  });
});

describe('removing a person while the flag is off takes their config grants too (a seeded workspace)', () => {
  test('flag off: the config grant goes, the Drive share with them stays; added back with the flag on again, no manage on /Agents', async () => {
    const { w, get } = await sharing();
    const member = await person(w, { projectRole: 'member' });
    await grant(w, '/Agents', { type: 'user', id: member.userId }, 'manage');
    expect((await get(member.w, '/Agents')).body).toMatchObject({ access: 'manage' });
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });

    expect((await call(w, 'DELETE', `/v1/projects/${w.projectId}/access/${member.userId}`)).status).toBe(200);
    expect((await configRows(w)).some((r) => r.who === `user:${member.userId}`)).toBe(false);

    expect((await call(w, 'PUT', `/v1/projects/${w.projectId}/access/${member.userId}`, { role: 'member' })).status).toBe(200);
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    clearAuthorizeCaches();
    expect((await get(member.w, '/Agents')).body).toMatchObject({ access: 'read' });
  });
});
