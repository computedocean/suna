/**
 * Integration test (real local DB, real artifact routes and content server,
 * fake storage): publishing an artifact needs write on its path, and an
 * artifact shows only while its publisher reads its path (Drive-style Access
 * Plan A4.4).
 *
 * With `path_access` on, a share with a person or a team counts in Files:
 *   - a person with read on a shared folder shares a folder in it privately
 *     (201), but not with the project or the public (403
 *     `artifact_read_only`); with write, they do (201);
 *   - a person with read widens none of their artifacts there (a wider
 *     visibility or a new recipient: 403 `artifact_read_only`); a rename and a
 *     narrowing pass;
 *   - the share revoked, the publisher's artifact is unpublished: everyone
 *     else gets 404 everywhere (its read, its content, the list), and its view
 *     URL, public page and public metadata answer 404; its publisher alone
 *     still lists it and reads its metadata (no files), while its content and
 *     history answer 404, and deletes it (the row goes). Its row stays
 *     otherwise, and a new share at read (to the person or a team of theirs)
 *     shows it again;
 *   - an owner's artifact outside any share stays shown (the admin reach).
 * With the flag off, the same calls answer as before: a share with a person
 * does not count, so sharing their folder answers 404, and the revoked
 * share and the widening change nothing.
 *
 * Storage is faked at the volumes module; routes, grants and the DB are real.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { accountGroupMembers, accountGroups, accountMembers, accounts, artifacts, projectMembers, projects } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import * as realVolumes from '../drives/volumes';
import { config } from '../config';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

/** The files the fake storage holds: path → bytes. */
const stored = new Map<string, Uint8Array>();
const dirs = new Set<string>();

function remember(path: string, bytes: Uint8Array) {
  stored.set(path, bytes);
  for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) dirs.add(path.slice(0, at));
}

mock.module('../drives/volumes', () => ({
  ...realVolumes,
  driveStorageAvailable: () => true,
  openDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: null }),
  getDriveVolume: async (name: string) => ({ name, id: 'vol', head_commit_id: 'c0' }),
  writeVolumeFile: async (_v: string, path: string, body: Uint8Array) => {
    remember(path, body);
    return { path, size: body.byteLength };
  },
  writeVolumeFiles: async (_v: string, files: Array<{ path: string; bytes: Uint8Array }>) => {
    for (const f of files) remember(f.path, f.bytes);
    return { commit_id: 'c1' };
  },
  listVolumeFiles: async (_v: string, dir: string, recursive: boolean) => [...stored.entries()]
    .filter(([path]) => path.startsWith(`${dir}/`) && (recursive || !path.slice(dir.length + 1).includes('/')))
    .map(([path, bytes]) => ({ path, type: 'file', size: bytes.byteLength, mtime: 0 })),
  statVolumeFile: async (_v: string, path: string) => {
    if (stored.has(path)) return { path, type: 'file', size: stored.get(path)!.byteLength, mtime: 0, version: 'v1' };
    if (dirs.has(path)) return { path, type: 'dir', size: 0, mtime: 0 };
    throw new realVolumes.DriveStorageError(404, 'not found');
  },
  readVolumeFile: async (_v: string, path: string) => {
    if (!stored.has(path)) throw new realVolumes.DriveStorageError(404, 'not found');
    return new Response(new Blob([stored.get(path)! as Uint8Array<ArrayBuffer>]));
  },
  listVolumeCommits: async () => [],
}));
(config as { PLATINUM_API_KEY?: string }).PLATINUM_API_KEY ||= 'test-key';

const { app } = await import('../index');
const { createAccountToken } = await import('../repositories/account-tokens');
const { ensureProjectDrive, openVolumeFor, removeFolderGrant, setFolderGrant } = await import('../drives/service');
const { clearAuthorizeCaches } = await import('../iam/authorize');

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
/** The publisher: a member whom only a share reaches /Research. */
const BEN = crypto.randomUUID();
/** A member with no share: views what the project sees. */
const CARA = crypto.randomUUID();
/** Ben's team. */
const TEAM = crypto.randomUUID();
const SHARED = '/Research';
const REPORT = `${SHARED}/Report`;
const PLAN = `${SHARED}/Plan`;
const NOTES = `${SHARED}/Notes`;

const ON = { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: true } };
const OFF = { experimental: { volumes: true, shared_drives: true, config_volume: true, path_access: false } };
const saved = { configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };

const tokens: Record<string, string> = {};
/** Ben's share on /Research now, or null. */
let benGrant: string | null = null;
/** Ben's artifact of /Research/Report. */
let reportId = '';
/** Ben's artifact of /Research/Plan, shared with the project. */
let planId = '';

const setFlag = (metadata: typeof ON | typeof OFF) => db.update(projects).set({ metadata }).where(eq(projects.projectId, PROJECT));
const as = (who: string, path: string, init: RequestInit = {}) =>
  app.request(`/v1/projects/${PROJECT}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${tokens[who]}`, ...(init.body ? { 'content-type': 'application/json' } : {}) },
  });
const shareAs = (who: string, path: string, visibility?: string) =>
  as(who, '/artifacts/share', { method: 'POST', body: JSON.stringify({ path, ...(visibility ? { visibility } : {}) }) });
const patchAs = (who: string, artifactId: string, patch: Record<string, unknown>) =>
  as(who, `/artifacts/${artifactId}`, { method: 'PATCH', body: JSON.stringify(patch) });
async function codeOf(res: Response): Promise<string | undefined> {
  return ((await res.json()) as { code?: string }).code;
}
async function listed(who: string): Promise<string[]> {
  const res = await as(who, '/artifacts');
  expect(res.status).toBe(200);
  return ((await res.json()) as { artifacts: Array<{ artifact_id: string }> }).artifacts.map((a) => a.artifact_id);
}
async function viewUrlOf(who: string, artifactId: string): Promise<string> {
  const res = await as(who, `/artifacts/${artifactId}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { view_url: string }).view_url;
}
/**
 * Every way to reach the artifact: Cara's read and content, Ben's (its publisher's) read, content and history,
 * the owner's read, the view URL, the public page and its metadata.
 */
async function reach(artifactId: string, viewUrl: string): Promise<Record<string, number>> {
  return {
    cara: (await as('cara', `/artifacts/${artifactId}`)).status,
    caraContent: (await as('cara', `/artifacts/${artifactId}/content`)).status,
    ben: (await as('ben', `/artifacts/${artifactId}`)).status,
    benContent: (await as('ben', `/artifacts/${artifactId}/content`)).status,
    benVersions: (await as('ben', `/artifacts/${artifactId}/versions`)).status,
    owner: (await as('owner', `/artifacts/${artifactId}`)).status,
    viewUrl: (await app.request(viewUrl)).status,
    publicPage: (await app.request(`/v1/artifacts/p/${artifactId}/`)).status,
    publicMeta: (await app.request(`/v1/artifacts/meta/${artifactId}`)).status,
  };
}
const ALL_200 = { cara: 200, caraContent: 200, ben: 200, benContent: 200, benVersions: 200, owner: 200, viewUrl: 200, publicPage: 200, publicMeta: 200 };
/** Unpublished: its publisher reads its metadata, nothing else answers. */
const UNPUBLISHED = { cara: 404, caraContent: 404, ben: 200, benContent: 404, benVersions: 404, owner: 404, viewUrl: 404, publicPage: 404, publicMeta: 404 };

async function shareWithBen(level: 'read' | 'write'): Promise<void> {
  const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
  benGrant = await setFolderGrant({ drive, path: SHARED, principal: { type: 'user', id: BEN }, level, grantedBy: OWNER, source: 'manual' });
}
async function revokeBen(): Promise<void> {
  if (!benGrant) return;
  await removeFolderGrant(await ensureProjectDrive(ACCOUNT, PROJECT), benGrant);
  benGrant = null;
}
const artifactCount = async () => (await db.select({ id: artifacts.artifactId }).from(artifacts).where(eq(artifacts.projectId, PROJECT))).length;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-artifact-publish-level');
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'artifact-publish-level' });
  await db.insert(projects).values({ projectId: PROJECT, accountId: ACCOUNT, name: 'artifact-publish-level', repoUrl: 'https://example.test/artifact-publish-level.git', metadata: ON });
  await insertIntoView(db, accountMembers, { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' });
  for (const userId of [BEN, CARA]) {
    await insertIntoView(db, accountMembers, { userId, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false });
    await insertIntoView(db, projectMembers, { accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'member' });
  }
  await db.insert(accountGroups).values({ groupId: TEAM, accountId: ACCOUNT, name: 'Synthetic team' });
  await db.insert(accountGroupMembers).values({ groupId: TEAM, userId: BEN });
  clearAuthorizeCaches();
  for (const path of [REPORT, PLAN, NOTES]) remember(`${path}/index.md`, new TextEncoder().encode(`# ${path}\n`));
  remember('/Shared/Brief/index.md', new TextEncoder().encode('# Brief\n'));
  await openVolumeFor(await ensureProjectDrive(ACCOUNT, PROJECT));
  for (const [who, userId] of [['owner', OWNER], ['ben', BEN], ['cara', CARA]] as const) {
    tokens[who] = (await createAccountToken({ accountId: ACCOUNT, userId, name: `publish-level-${who}` })).secretKey;
  }
});

afterAll(async () => {
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

describe('path_access on: sharing a path, or widening an artifact, needs write on it', () => {
  test('Ben with read on /Research: a private share answers 201; a project or public share answers 403 artifact_read_only and shares nothing', async () => {
    await setFlag(ON);
    await shareWithBen('read');
    const own = await shareAs('ben', REPORT);
    expect(own.status).toBe(201);
    const body = (await own.json()) as { artifact_id: string; visibility: string };
    reportId = body.artifact_id;
    expect(body.visibility).toBe('private');
    expect((await shareAs('ben', NOTES, 'private')).status).toBe(201);
    const before = await artifactCount();
    for (const visibility of ['project', 'public']) {
      const res = await shareAs('ben', PLAN, visibility);
      expect([visibility, res.status, await codeOf(res)]).toEqual([visibility, 403, 'artifact_read_only']);
    }
    expect(await artifactCount()).toBe(before);
    // Private: Cara does not find it; with no share, she does not find the path at all.
    expect((await as('cara', `/artifacts/${reportId}`)).status).toBe(404);
    const hidden = await shareAs('cara', PLAN, 'project');
    expect([hidden.status, await codeOf(hidden)]).toEqual([404, 'not_found']);
  });

  test('Ben with write on /Research: a project share answers 201, he widens his private one, and Cara reads both', async () => {
    await setFlag(ON);
    await shareWithBen('write');
    const res = await shareAs('ben', PLAN, 'project');
    expect(res.status).toBe(201);
    planId = ((await res.json()) as { artifact_id: string }).artifact_id;
    expect((await patchAs('ben', reportId, { visibility: 'project' })).status).toBe(200);
    for (const id of [planId, reportId]) expect((await as('cara', `/artifacts/${id}`)).status).toBe(200);
    expect(await listed('cara')).toEqual(expect.arrayContaining([planId, reportId]));
  });

  test('narrowed to read, Ben widens nothing (403 artifact_read_only, the row unchanged); a rename and a narrowing pass; with write he widens it', async () => {
    await setFlag(ON);
    await shareWithBen('read');
    for (const patch of [{ visibility: 'public' }, { shared_with_user_ids: [CARA] }]) {
      const res = await patchAs('ben', reportId, patch);
      expect([patch, res.status, await codeOf(res)]).toEqual([patch, 403, 'artifact_read_only']);
    }
    const sharing = async () => (await db.select({ visibility: artifacts.visibility, sharedWith: artifacts.sharedWithUserIds }).from(artifacts).where(eq(artifacts.artifactId, reportId)))[0];
    expect(await sharing()).toEqual({ visibility: 'project', sharedWith: [] });
    expect((await patchAs('ben', reportId, { title: 'Report (draft)' })).status).toBe(200);
    expect((await patchAs('ben', reportId, { visibility: 'private' })).status).toBe(200);
    const widened = await patchAs('ben', reportId, { visibility: 'project' });
    expect([widened.status, await codeOf(widened)]).toEqual([403, 'artifact_read_only']);
    expect(await sharing()).toEqual({ visibility: 'private', sharedWith: [] });
    // Back at write, the same widening passes; then his share is read again.
    await shareWithBen('write');
    expect((await patchAs('ben', reportId, { visibility: 'public' })).status).toBe(200);
    expect(await sharing()).toEqual({ visibility: 'public', sharedWith: [] });
    await shareWithBen('read');
  });
});

describe('path_access on: an artifact shows only while its publisher reads its path', () => {
  let viewUrl = '';

  test('with Ben at read, every reader reaches his public artifact', async () => {
    await setFlag(ON);
    viewUrl = await viewUrlOf('cara', reportId);
    expect(viewUrl).toContain('/v1/artifacts/s/');
    expect(await reach(reportId, viewUrl)).toEqual(ALL_200);
  });

  test('his share revoked: unpublished. Cara and the owner get 404 everywhere, the view URL Cara was given, the public page and its metadata answer 404; Ben reads only its metadata; the row stays', async () => {
    await setFlag(ON);
    await revokeBen();
    expect(await reach(reportId, viewUrl)).toEqual(UNPUBLISHED);
    expect(await listed('cara')).not.toContain(reportId);
    expect(await listed('owner')).not.toContain(reportId);
    expect(await listed('ben')).toEqual(expect.arrayContaining([reportId, planId]));
    expect((await db.select({ id: artifacts.artifactId }).from(artifacts).where(eq(artifacts.artifactId, reportId))).length).toBe(1);
  });

  test('unpublished, its publisher reads its metadata without its files, renames and narrows it, widens nothing, saves nothing, and deletes it: the row goes', async () => {
    await setFlag(ON);
    // The view URL Ben was given while it was published.
    await shareWithBen('read');
    const planUrl = await viewUrlOf('ben', planId);
    await revokeBen();
    const read = await as('ben', `/artifacts/${planId}`);
    expect(read.status).toBe(200);
    const detail = (await read.json()) as { artifact_id: string; path: string; can_manage: boolean; can_edit: boolean; entry_version: string | null; version: { files: unknown[] } };
    expect([detail.artifact_id, detail.path, detail.can_manage, detail.can_edit, detail.entry_version, detail.version.files]).toEqual([planId, PLAN, true, false, null, []]);
    expect([(await as('ben', `/artifacts/${planId}/content`)).status, (await as('ben', `/artifacts/${planId}/versions`)).status, (await app.request(planUrl)).status]).toEqual([404, 404, 404]);
    expect((await patchAs('ben', planId, { title: 'Plan (old)' })).status).toBe(200);
    const widened = await patchAs('ben', planId, { visibility: 'public' });
    expect([widened.status, await codeOf(widened)]).toEqual([403, 'artifact_read_only']);
    const saved = await as('ben', `/artifacts/${planId}`, { method: 'PUT', body: JSON.stringify({ files: { 'index.md': { content: '# Rewritten\n' } } }) });
    expect([saved.status, await codeOf(saved)]).toEqual([403, 'artifact_read_only']);
    // Cara cannot delete it: she does not find it.
    expect((await as('cara', `/artifacts/${planId}`, { method: 'DELETE' })).status).toBe(404);
    const deleted = await as('ben', `/artifacts/${planId}`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect((await db.select({ id: artifacts.artifactId }).from(artifacts).where(eq(artifacts.artifactId, planId))).length).toBe(0);
    expect(await listed('ben')).not.toContain(planId);
  });

  test('a new share at read shows it again: 200 everywhere, listed again', async () => {
    await setFlag(ON);
    await shareWithBen('read');
    expect(await reach(reportId, viewUrl)).toEqual(ALL_200);
    expect(await listed('cara')).toContain(reportId);
  });

  test("a share with Ben's team counts for him as publisher too", async () => {
    await setFlag(ON);
    await revokeBen();
    expect(await reach(reportId, viewUrl)).toEqual(UNPUBLISHED);
    const drive = await ensureProjectDrive(ACCOUNT, PROJECT);
    const team = await setFolderGrant({ drive, path: SHARED, principal: { type: 'group', id: TEAM }, level: 'read', grantedBy: OWNER, source: 'manual' });
    try {
      expect(await reach(reportId, viewUrl)).toEqual(ALL_200);
    } finally {
      await removeFolderGrant(drive, team);
    }
    expect((await as('cara', `/artifacts/${reportId}`)).status).toBe(404);
  });

  test("the owner's artifact in a folder nobody shared stays shown: the owner reaches it as an admin, also where the account requires MFA", async () => {
    await setFlag(ON);
    const res = await shareAs('owner', '/Shared/Brief', 'public');
    expect(res.status).toBe(201);
    const briefId = ((await res.json()) as { artifact_id: string }).artifact_id;
    const briefUrl = await viewUrlOf('cara', briefId);
    expect(await reach(briefId, briefUrl)).toEqual(ALL_200);
    // An account that requires MFA: the publisher is not the caller, so their role is asked as it stands.
    await db.update(accounts).set({ mfaRequired: true }).where(eq(accounts.accountId, ACCOUNT));
    clearAuthorizeCaches();
    try {
      expect(await reach(briefId, briefUrl)).toEqual(ALL_200);
    } finally {
      await db.update(accounts).set({ mfaRequired: false }).where(eq(accounts.accountId, ACCOUNT));
      clearAuthorizeCaches();
    }
  });
});

describe('path_access off: a share with a person does not count, as before', () => {
  test('Ben with write on /Research shares nothing in it: 404 not_found', async () => {
    await setFlag(OFF);
    await shareWithBen('write');
    const res = await shareAs('ben', PLAN, 'project');
    expect([res.status, await codeOf(res)]).toEqual([404, 'not_found']);
    await setFlag(ON);
  });

  test("Ben's artifact stays shown with no share at all, and he widens it as its creator (200)", async () => {
    await setFlag(OFF);
    await revokeBen();
    const viewUrl = await viewUrlOf('cara', reportId);
    expect(await reach(reportId, viewUrl)).toEqual(ALL_200);
    expect(await listed('cara')).toContain(reportId);
    expect((await patchAs('ben', reportId, { visibility: 'private' })).status).toBe(200);
    expect((await patchAs('ben', reportId, { visibility: 'project' })).status).toBe(200);
    expect((await patchAs('ben', reportId, { shared_with_user_ids: [CARA] })).status).toBe(200);
    await setFlag(ON);
  });
});
