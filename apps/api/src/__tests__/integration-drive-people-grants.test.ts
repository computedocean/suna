/**
 * Integration test (real local DB, real routes, a real script process): Drive
 * shares with people and teams (Drive-style Access Plan A2.6, A2.8).
 *
 *   - With `path_access` on, a folder shared with a person, or with a team of
 *     theirs, on or after 2026-11-03 counts for them in Files, at the level of
 *     the share, and lists under "shared with me" (AD16).
 *   - A share made before 2026-11-03 never counts. With the flag off no share
 *     with a person counts, as before.
 *   - The person's own session never reaches a share with them: not through
 *     its credential, not in its mount plan (AD12, trap T8).
 *   - The cleanup deletes the manual shares with people and teams made before
 *     2026-11-03 and nothing else: never a row Kortix made, never a grant to an
 *     agent. Its dry run prints counts and deletes nothing.
 *   - An owner's takeover of a departed member's folder is Kortix's: with the
 *     flag on it counts whatever its date, and the cleanup keeps it.
 *   - Removing a person from the project (flag on) or the account revokes the
 *     shares with them, audited; added back, a share no longer counts.
 *   - With the flag off no route makes a share with a person: the Drive
 *     share names an agent, and an IAM assignment takes no folder. With it on
 *     the Drive share takes a person or a team (A2.10,
 *     integration-drive-people-shares.test.ts): sharing again over a share
 *     made before 2026-11-03 writes a share dated now, which counts.
 *
 * Storage is faked at the volumes module (the only module that talks to it);
 * routes, authorization, grants and the DB are real. Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { join } from 'node:path';
import { accountGroupMembers, accountGroups, accountMembers, accounts, projectMembers, projectSessions, projects, roleAssignments, serviceAccounts, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  sandboxMountLimit: async () => 16,
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => ({ path, size: body.byteLength }),
  readVolumeFile: async (_v: string, path: string) => new Response(`content of ${path}`, { status: 200 }),
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  statVolumeFile: async (_v: string, path: string) => ({ path, type: 'dir', size: 0, mtime: 1 }),
}));

(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { deleteOldPeopleGrants, ensurePersonalFolder, ensureProjectDrive, listFolderGrants, openVolumeFor, planSessionDrives, releaseMemberDrives, setFolderGrant } = await import('../drives/service');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const ANA = crypto.randomUUID();
const BEN = crypto.randomUUID();
const TEAM = crypto.randomUUID();
const RESEARCHER = crypto.randomUUID();
const ANA_SESSION = crypto.randomUUID();

/** Shared with Ana (write) and with her team (read) after 2026-11-03; before it, with each again. */
const SHARED = '/Research';
const TEAM_SHARED = '/Team notes';
const OLD = '/Archive';
const OLD_TEAM = '/Archive team';
const AGENT_DRIVE = '/Sales';
const BEFORE = new Date('2026-10-01T12:00:00.000Z');

const ON = { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: true } };
const OFF = { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: false } };
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

let driveId = '';
let anaFolder = '';
const tokens: Record<string, string> = {};
const grantIds: Record<string, string> = {};

const setFlag = (metadata: typeof ON | typeof OFF) => db.update(projects).set({ metadata }).where(eq(projects.projectId, PROJECT));
const as = (who: string, path: string, init: RequestInit = {}) =>
  app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${tokens[who]}` } });
const content = (path: string) => `/v1/drives/${driveId}/files/content?path=${encodeURIComponent(path)}`;
const read = async (who: string, path: string) => (await as(who, content(`${path}/a.md`))).status;
const write = async (who: string, path: string) => (await as(who, content(`${path}/b.md`), { method: 'PUT', body: 'x' })).status;
async function sharedWithMe(who: string) {
  const res = await as(who, `/v1/drives?projectId=${PROJECT}`);
  expect(res.status).toBe(200);
  const [drive] = ((await res.json()) as { drives: Array<{ sharedWithMe?: Array<{ path: string; access: string }> }> }).drives;
  return drive!.sharedWithMe ?? [];
}
const backdate = (assignmentId: string) => db.update(roleAssignments).set({ createdAt: BEFORE }).where(eq(roleAssignments.assignmentId, assignmentId));
async function liveIds(): Promise<Set<string>> {
  const rows = await db.select({ id: roleAssignments.assignmentId }).from(roleAssignments).where(and(eq(roleAssignments.accountId, ACCOUNT), eq(roleAssignments.objectType, 'folder')));
  return new Set(rows.map((r) => r.id));
}

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-drive-people-grants');
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'drive-people-grants' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'drive-people-grants', repoUrl: 'https://example.test/drive-people-grants.git', metadata: ON });
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  for (const userId of [ANA, BEN]) {
    await insertIntoView(db, accountMembers, { userId, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false });
    await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'member' });
  }
  await db.insert(accountGroups).values({ groupId: TEAM, accountId: ACCOUNT, name: 'Synthetic team' });
  await db.insert(accountGroupMembers).values({ groupId: TEAM, userId: ANA });
  await db.insert(serviceAccounts).values({
    serviceAccountId: RESEARCHER,
    accountId: ACCOUNT,
    projectId: PROJECT,
    agentName: 'researcher',
    name: 'researcher',
    secretHash: `drive-people-${RESEARCHER}`,
    publicPrefix: 'kortix_sa_people',
  });
  clearAuthorizeCaches();
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  driveId = drive.driveId;
  await openVolumeFor(drive);
  const share = (path: string, principal: { type: 'user' | 'group' | 'agent'; id: string }, level: 'read' | 'write') =>
    setFolderGrant({ drive, path, principal, level, grantedBy: OWNER, source: 'manual' });
  grantIds.shared = await share(SHARED, { type: 'user', id: ANA }, 'write');
  grantIds.team = await share(TEAM_SHARED, { type: 'group', id: TEAM }, 'read');
  grantIds.old = await share(OLD, { type: 'user', id: ANA }, 'write');
  grantIds.oldTeam = await share(OLD_TEAM, { type: 'group', id: TEAM }, 'write');
  grantIds.agent = await share(AGENT_DRIVE, { type: 'agent', id: RESEARCHER }, 'write');
  anaFolder = await ensurePersonalFolder(drive, ANA);
  grantIds.own = (await listFolderGrants(drive)).find((g) => g.path === anaFolder)!.grantId!;
  // Before 2026-11-03: the two old shares, and (never deleted) the agent's grant and Ana's own folder.
  for (const id of [grantIds.old, grantIds.oldTeam, grantIds.agent, grantIds.own]) await backdate(id!);

  tokens.ana = (await createAccountToken({ accountId: ACCOUNT, userId: ANA, name: 'people-ana' })).secretKey;
  tokens.ben = (await createAccountToken({ accountId: ACCOUNT, userId: BEN, name: 'people-ben' })).secretKey;
  // Ana's own private session of the researcher agent, with a live box (a session token needs one).
  await db.insert(projectSessions).values({ sessionId: ANA_SESSION, accountId: ACCOUNT, projectId: PROJECT, branchName: ANA_SESSION, createdBy: ANA, visibility: 'private', origin: 'user', agentName: 'researcher' });
  await db.insert(sessionSandboxes).values({ sandboxId: ANA_SESSION, sessionId: ANA_SESSION, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', externalId: `box-${ANA_SESSION.slice(0, 8)}`, status: 'active', config: {}, metadata: {} });
  tokens.session = (await createAccountToken({ accountId: ACCOUNT, userId: ANA, projectId: PROJECT, sessionId: ANA_SESSION, name: 'people-session' })).secretKey;
});

afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('path_access on: a share with a person or a team made on or after 2026-11-03 counts for them', () => {
  test('Ana reads and writes the folder shared with her; reads her team’s and cannot write it; Ben reaches neither', async () => {
    await setFlag(ON);
    expect([await read('ana', SHARED), await write('ana', SHARED)]).toEqual([200, 200]);
    expect([await read('ana', TEAM_SHARED), await write('ana', TEAM_SHARED)]).toEqual([200, 403]);
    expect([await read('ben', SHARED), await read('ben', TEAM_SHARED)]).toEqual([404, 404]);
  });

  test('a share made before 2026-11-03 never counts, for the person or the team', async () => {
    await setFlag(ON);
    expect([await read('ana', OLD), await read('ana', OLD_TEAM)]).toEqual([404, 404]);
  });

  test('"shared with me" lists both shares at their level; never the old ones; Ben has none', async () => {
    await setFlag(ON);
    expect(await sharedWithMe('ana')).toEqual([
      { path: SHARED, access: 'write' },
      { path: TEAM_SHARED, access: 'read' },
    ]);
    expect(await sharedWithMe('ben')).toEqual([]);
  });

  test('listFolderGrants returns the people shares only when asked, and never the old ones', async () => {
    const drive = (await ensureProjectDrive(ACCOUNT, PROJECT))!;
    // People's own folders (`/Users/<name>`, made on first use) aside.
    const paths = async (people: boolean) => (await listFolderGrants(drive, { people })).map((g) => g.path).filter((p) => !p.startsWith('/Users/')).sort();
    expect(await paths(false)).toEqual([AGENT_DRIVE]);
    expect(await paths(true)).toEqual([AGENT_DRIVE, SHARED, TEAM_SHARED].sort());
  });
});

describe('path_access off: no share with a person counts, as before', () => {
  test('Ana reaches neither share, and "shared with me" lists neither', async () => {
    await setFlag(OFF);
    expect([await read('ana', SHARED), await write('ana', SHARED), await read('ana', TEAM_SHARED)]).toEqual([404, 404, 404]);
    expect(await sharedWithMe('ana')).toEqual([]);
    await setFlag(ON);
  });
});

describe("the person's own session never reaches a share with them (AD12)", () => {
  test('its credential reads Ana’s own folder and the agent’s Drive, and gets 404 on both shares', async () => {
    await setFlag(ON);
    expect(await read('session', anaFolder)).toBe(200);
    expect(await read('session', AGENT_DRIVE)).toBe(200);
    expect([await read('session', SHARED), await read('session', TEAM_SHARED)]).toEqual([404, 404]);
    expect((await sharedWithMe('session')).map((f) => f.path)).toEqual([AGENT_DRIVE]);
  });

  test('its mount plan mounts Ana’s own folder and the agent’s Drive, never a share with her or her team', async () => {
    await setFlag(ON);
    const plan = await planSessionDrives({ accountId: ACCOUNT, projectId: PROJECT, sessionId: ANA_SESSION, bootingUserId: ANA, agentName: 'researcher', slots: 16 });
    expect(plan.mounts.map((m) => m.path).sort()).toEqual([AGENT_DRIVE, anaFolder].sort());
  });
});

describe('the cleanup of shares made before 2026-11-03 (A2.8)', () => {
  const script = join(import.meta.dir, '..', '..', 'scripts', 'delete-old-people-folder-grants.ts');
  const run = async (...args: string[]) => {
    // The suite's own environment (its database) over the hermetic placeholders, as `bun test` loads them.
    const proc = Bun.spawn(['bun', '--env-file=scripts/test.env', 'run', script, ...args], { cwd: join(import.meta.dir, '..', '..'), env: process.env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  };

  test('the dry run (the default) prints counts only and deletes nothing', async () => {
    const before = await liveIds();
    const dry = await run('--project', PROJECT);
    expect({ code: dry.code, stderr: dry.code ? dry.stderr : '' }).toEqual({ code: 0, stderr: '' });
    expect(dry.stdout).toContain('DRY RUN (no writes; pass --apply)');
    expect(dry.stdout).toContain('would delete 2 rows (user 1, group 1) in 1 projects');
    for (const id of [ANA, TEAM, OLD, PROJECT]) expect(dry.stdout).not.toContain(id);
    expect(await liveIds()).toEqual(before);
    expect((await run('--dry-run', '--project', PROJECT)).stdout).toContain('would delete 2 rows');
  });

  test('an unknown argument, or --apply with --dry-run, exits non-zero and deletes nothing', async () => {
    const before = await liveIds();
    expect((await run('--everything')).code).not.toBe(0);
    expect((await run('--apply', '--dry-run', '--project', PROJECT)).code).not.toBe(0);
    expect((await run('--project', 'not-a-uuid')).code).not.toBe(0);
    expect(await liveIds()).toEqual(before);
  });

  test('--apply deletes the two old manual shares, one audited revoke each; the new shares, Ana’s own folder and the agent grant stay', async () => {
    const applied = await run('--apply', '--project', PROJECT);
    expect({ code: applied.code, stderr: applied.code ? applied.stderr : '' }).toEqual({ code: 0, stderr: '' });
    expect(applied.stdout).toContain('APPLIED');
    expect(applied.stdout).toContain('deleted 2');
    const live = await liveIds();
    expect([live.has(grantIds.old!), live.has(grantIds.oldTeam!)]).toEqual([false, false]);
    expect([grantIds.shared, grantIds.team, grantIds.own, grantIds.agent].map((id) => live.has(id!))).toEqual([true, true, true, true]);
    const audited = (await db.execute(
      sql`select resource_id from kortix.audit_events where account_id = ${ACCOUNT} and action = 'iam.assignment.revoked' and resource_id in (${grantIds.old}, ${grantIds.oldTeam})`,
    )) as unknown as Array<{ resource_id: string }>;
    expect(audited.map((r) => r.resource_id).sort()).toEqual([grantIds.old, grantIds.oldTeam].sort());
    // Idempotent: nothing is left to delete.
    expect(await deleteOldPeopleGrants(PROJECT)).toBe(0);
    expect((await run('--project', PROJECT)).stdout).toContain('would delete 0 rows');
  });

  test('another project’s old shares are not touched by a cleanup of this one', async () => {
    // One project per account: the other project is another account's.
    const OTHER_ACCOUNT = crypto.randomUUID();
    const OTHER = crypto.randomUUID();
    await db.insert(accounts).values({ accountId: OTHER_ACCOUNT, name: 'drive-people-other' });
    await db.insert(projects).values({ projectId: OTHER, accountId: OTHER_ACCOUNT, name: 'drive-people-other', repoUrl: 'https://example.test/drive-people-other.git', metadata: OFF });
    await insertIntoView(db, accountMembers, { userId: BEN, accountId: OTHER_ACCOUNT, accountRole: 'member', isSuperAdmin: false });
    const other = await ensureProjectDrive(OTHER_ACCOUNT, OTHER);
    const id = await setFolderGrant({ drive: other, path: OLD, principal: { type: 'user', id: BEN }, level: 'read', grantedBy: OWNER, source: 'manual' });
    await backdate(id);
    const otherLive = async () => (await db.select({ id: roleAssignments.assignmentId }).from(roleAssignments).where(eq(roleAssignments.assignmentId, id))).length === 1;
    expect(await deleteOldPeopleGrants(PROJECT)).toBe(0);
    expect(await otherLive()).toBe(true);
    expect(await deleteOldPeopleGrants(OTHER)).toBe(1);
    expect(await otherLive()).toBe(false);
    await db.delete(projects).where(eq(projects.accountId, OTHER_ACCOUNT));
    await db.delete(accounts).where(eq(accounts.accountId, OTHER_ACCOUNT));
  });
});

describe('removing a person ends the shares with them: added back, a share no longer counts', () => {
  const revokedEvents = async (assignmentId: string) =>
    ((await db.execute(sql`select resource_id from kortix.audit_events where account_id = ${ACCOUNT} and action = 'iam.assignment.revoked' and resource_id = ${assignmentId}`)) as unknown as Array<{ resource_id: string }>).length;
  /** A new project member of the account, `label` its token. */
  async function newMember(label: string): Promise<string> {
    const userId = crypto.randomUUID();
    await insertIntoView(db, accountMembers, { userId, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false });
    await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'member' });
    clearAuthorizeCaches();
    tokens[label] = (await createAccountToken({ accountId: ACCOUNT, userId, name: `people-${label}` })).secretKey;
    return userId;
  }
  async function shareWith(userId: string, path: string): Promise<string> {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    return setFolderGrant({ drive, path, principal: { type: 'user', id: userId }, level: 'write', grantedBy: OWNER, source: 'manual' });
  }
  const ownerToken = async () => (tokens.owner ??= (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'people-owner' })).secretKey);
  const asOwner = async (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${await ownerToken()}`, 'content-type': 'application/json' } });

  test('path_access on, removed from the project: the share is revoked (one audited revoke); added back, it does not count', async () => {
    await setFlag(ON);
    const cy = await newMember('cy');
    const id = await shareWith(cy, '/Cy notes');
    expect(await read('cy', '/Cy notes')).toBe(200);
    expect((await asOwner(`/v1/projects/${PROJECT}/access/${cy}`, { method: 'DELETE' })).status).toBe(200);
    expect((await asOwner(`/v1/projects/${PROJECT}/access/${cy}`, { method: 'PUT', body: JSON.stringify({ role: 'member' }) })).status).toBe(200);
    clearAuthorizeCaches();
    expect([await read('cy', '/Cy notes'), await write('cy', '/Cy notes')]).toEqual([404, 404]);
    expect(await sharedWithMe('cy')).toEqual([]);
    expect((await liveIds()).has(id)).toBe(false);
    expect(await revokedEvents(id)).toBe(1);
    // The shares with other people and with teams stay.
    const live = await liveIds();
    expect([live.has(grantIds.shared!), live.has(grantIds.team!)]).toEqual([true, true]);
  });

  test('path_access off, removed from the project: the share row stays, as before (no share with a person counts while off)', async () => {
    await setFlag(OFF);
    const dee = await newMember('dee');
    const id = await shareWith(dee, '/Dee notes');
    expect((await asOwner(`/v1/projects/${PROJECT}/access/${dee}`, { method: 'DELETE' })).status).toBe(200);
    expect((await liveIds()).has(id)).toBe(true);
    expect(await revokedEvents(id)).toBe(0);
    await setFlag(ON);
  });

  test('path_access on, removed from the account: offboarding revokes the share (one audited revoke); added back, it does not count', async () => {
    await setFlag(ON);
    const eve = await newMember('eve');
    const id = await shareWith(eve, '/Eve notes');
    expect(await read('eve', '/Eve notes')).toBe(200);
    expect((await asOwner(`/v1/accounts/${ACCOUNT}/members/${eve}`, { method: 'DELETE' })).status).toBe(200);
    expect((await liveIds()).has(id)).toBe(false);
    expect(await revokedEvents(id)).toBe(1);
    // Added back: a new membership and a new token (the removal revoked the old one).
    await insertIntoView(db, accountMembers, { userId: eve, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false });
    await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: eve, projectRole: 'member' });
    clearAuthorizeCaches();
    tokens.eve = (await createAccountToken({ accountId: ACCOUNT, userId: eve, name: 'people-eve-again' })).secretKey;
    expect([await read('eve', '/Eve notes'), await write('eve', '/Eve notes')]).toEqual([404, 404]);
    expect(await sharedWithMe('eve')).toEqual([]);
  });
});

describe("an owner's takeover of a departed member's folder is Kortix's: it counts whatever its date, and the cleanup keeps it", () => {
  test('a member left before 2026-11-03: path_access on, the owner reads and writes their folder; off, today\'s answer; --apply and the cleanup keep the takeover', async () => {
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const fay = crypto.randomUUID();
    await insertIntoView(db, accountMembers, { userId: fay, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false });
    await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId: fay, projectRole: 'member' });
    const fayFolder = await ensurePersonalFolder(drive, fay);
    tokens.owner ??= (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'people-owner' })).secretKey;
    clearAuthorizeCaches();
    await setFlag(ON);
    const ownerBefore = [await read('owner', fayFolder), await write('owner', fayFolder)];
    // The owner has no oversight policy: another person's own folder is private from them.
    expect(ownerBefore.every((status) => status >= 400)).toBe(true);
    // The release as offboarding ran it before 2026-10-14, while the member's own grant still stood: the
    // takeover (`manage`, `manual`, no granter, to the owner) is written, and dated before the cutoff.
    await releaseMemberDrives(ACCOUNT, fay);
    const [takeover] = await db
      .select({ id: roleAssignments.assignmentId, source: roleAssignments.source, grantedBy: roleAssignments.grantedBy })
      .from(roleAssignments)
      .where(and(eq(roleAssignments.accountId, ACCOUNT), eq(roleAssignments.objectType, 'folder'), eq(roleAssignments.objectId, fayFolder), eq(roleAssignments.principalId, OWNER)));
    expect([takeover?.source, takeover?.grantedBy]).toEqual(['manual', null]);
    await backdate(takeover!.id);
    clearAuthorizeCaches();
    expect([await read('owner', fayFolder), await write('owner', fayFolder)]).toEqual([200, 200]);
    expect((await listFolderGrants(drive, { people: true })).some((g) => g.grantId === takeover!.id)).toBe(true);
    // Off: the statement and the answer of today (a manual row to a person never counts).
    await setFlag(OFF);
    expect((await listFolderGrants(drive)).some((g) => g.grantId === takeover!.id)).toBe(false);
    expect([await read('owner', fayFolder), await write('owner', fayFolder)]).toEqual(ownerBefore);
    await setFlag(ON);
    // The cleanup: a manual share to a person made before the cutoff, Kortix's, never deleted.
    const script = join(import.meta.dir, '..', '..', 'scripts', 'delete-old-people-folder-grants.ts');
    const proc = Bun.spawn(['bun', '--env-file=scripts/test.env', 'run', script, '--apply', '--project', PROJECT], { cwd: join(import.meta.dir, '..', '..'), env: process.env, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, stderr: code ? stderr : '' }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toContain('deleted 0');
    expect(await deleteOldPeopleGrants(PROJECT)).toBe(0);
    expect((await liveIds()).has(takeover!.id)).toBe(true);
    expect(await read('owner', fayFolder)).toBe(200);
  });
});

describe('a share with a person needs path_access on; sharing again never carries an old date past the cutoff', () => {
  const share = (principalType: string, principalId: string) =>
    as('owner', `/v1/drives/${driveId}/access`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: OLD, principalType, principalId, level: 'write' }) });

  test('path_access off: the Drive share names an agent only (400 for a person or a team); an IAM assignment takes no folder (400); no row is written', async () => {
    tokens.owner ??= (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'people-owner' })).secretKey;
    await setFlag(OFF);
    const before = await liveIds();
    expect([(await share('user', ANA)).status, (await share('group', TEAM)).status]).toEqual([400, 400]);
    const assigned = await as('owner', `/v1/accounts/${ACCOUNT}/iam/assignments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ principal_type: 'user', principal_id: ANA, scope_type: 'project', scope_id: PROJECT, role_key: 'folder-writer', object_type: 'folder', object_id: OLD }),
    });
    expect([assigned.status, ((await assigned.json()) as { error?: string }).error]).toEqual([400, 'object_type and object_id must be supplied together']);
    expect(await liveIds()).toEqual(before);
    await setFlag(ON);
  });

  test('path_access on: sharing OLD with Ana again over her share of before 2026-11-03 writes a new share dated now, which counts; the old row is revoked', async () => {
    tokens.owner ??= (await createAccountToken({ accountId: ACCOUNT, userId: OWNER, name: 'people-owner' })).secretKey;
    await setFlag(ON);
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const stale = await setFolderGrant({ drive, path: OLD, principal: { type: 'user', id: ANA }, level: 'write', grantedBy: OWNER, source: 'manual' });
    await backdate(stale);
    clearAuthorizeCaches();
    expect(await write('ana', OLD)).toBe(404);
    const again = await share('user', ANA);
    const { grantId } = (await again.json()) as { grantId?: string };
    expect([again.status, typeof grantId, grantId === stale]).toEqual([200, 'string', false]);
    expect(await write('ana', OLD)).toBe(200);
    const live = await liveIds();
    expect([live.has(stale), live.has(grantId!)]).toEqual([false, true]);
  });
});
