/**
 * Integration test (real Postgres, the real Drive routes, Platinum faked at
 * `fetch`): once the project folder import made `/Project` (Config Volume Plan
 * P6.1, drives/project-folder.ts), a folder grant someone made on a path in it
 * counts for nothing, whoever it names. Only the level Kortix computes from
 * repository access reaches the folder (folders.ts `grantCounts`). The row
 * stays stored. The world is `helpers/project-folder-access.ts`: `READER` may
 * read the repository, so `READS`, their session of the agent `helper`, mounts
 * `/Project` read-only.
 *
 * The routes refuse such a grant (`PUT /v1/drives/:id/access` answers 400
 * `project_folder_not_shareable`, a move into the folder 409). Each case writes
 * the row the way the share route (`setFolderGrant`) or a folder move
 * (`moveFolderGrants`) stores it, so the rule holds for any stored row:
 * - a write grant of `helper` on `/Project`, or on a folder in it: the
 *   session's box mounts `/Project` read-only and nothing in it read-write,
 *   its Files write answers 403, the listing shows the folder at `read` and
 *   unshared, and neither the agent's mount list nor the session's shared
 *   Drives name a folder in `/Project`. The share list
 *   (`GET /v1/drives/:id/access`) still names the row;
 * - a grant that a folder move carried into `/Project`: the same, and the
 *   listing shows no folder for it;
 * - a write grant that names `READER`, a person, not an agent: their Files
 *   write and their session's answer 403, and the box mounts `/Project`
 *   read-only. Today the grant loader also drops a grant someone made for a
 *   person or a team (Drive is agent-first, `listFolderGrants`); the rule never
 *   reads whom a grant names, so it holds without that filter;
 * - the same grant outside `/Project` counts;
 * - before the import made the folder, with `config_volume` off, a grant on
 *   `/Project` counts as before;
 * - with `path_access` on (Drive-style Access Plan A2.7), every grant counts:
 *   a write grant on a folder in `/Project` mounts it read-write and its
 *   Files write lands, while `/Project` itself keeps the level Kortix
 *   computes from repository access;
 * - the share list names a stored grant by its id, and the grant Kortix
 *   derives from repository access with `grantId: null` (no stored row, so
 *   nothing to unshare), with `path_access` off and on; the OpenAPI
 *   document says `grantId` is a string or null.
 */
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  ACCOUNT,
  accessOf,
  as,
  driveId,
  HELPER,
  installProjectFolderAccessSuite,
  list,
  OWNER,
  plan,
  PROJECT,
  READER,
  READS,
  setProject,
  upload,
  volumeName,
} from './helpers/project-folder-access';

const { sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { getDrive, removeFolderGrant, setFolderGrant } = await import('../drives/service');
const { moveFolderGrants } = await import('../drives/queries');
const { pathWithinFolder } = await import('../drives/folders');
const { headOf, platinum } = await import('./helpers/config-import');
const { app } = await import('../index');

installProjectFolderAccessSuite('project-folder-stored-grants');

beforeAll(async () => {
  // A session credential authenticates only while its box is provisioning or active.
  await db.insert(sessionSandboxes).values({ sandboxId: READS, sessionId: READS, accountId: ACCOUNT, projectId: PROJECT, provider: 'platinum', status: 'provisioning' });
});

/** The grants a case stored: removed after it, and the folder record set back to made with the flag on. */
const stored: string[] = [];

afterEach(async () => {
  const drive = (await getDrive(driveId))!;
  for (const grantId of stored.splice(0)) await removeFolderGrant(drive, grantId);
  await setProject({ configVolume: true, made: true });
});

/** A write grant on `path`, stored as the share route stores it (`source: 'manual'`): of `helper`, or of the principal named. */
async function storeGrant(path: string, principal: { type: 'agent' | 'user'; id: string } = { type: 'agent', id: HELPER }): Promise<void> {
  const drive = (await getDrive(driveId))!;
  stored.push(await setFolderGrant({ drive, path, principal, level: 'write', grantedBy: OWNER }));
}

/** The mounts of `READS`'s box in `/Project`, as `[path, readOnly]`. */
async function projectMounts(): Promise<Array<[string, boolean]>> {
  return (await plan(READS, READER)).mounts.filter((m) => pathWithinFolder(m.path, '/Project')).map((m) => [m.path, m.readOnly]);
}

/** `who` writes `path` through the Files routes: the status, and whether storage holds the file after. */
async function writes(who: string, path: string): Promise<{ status: number; written: boolean }> {
  const res = await upload(who, path, 'a write\n');
  return { status: res.status, written: headOf(platinum.volumes.get(volumeName)!).files.has(path) };
}

const sessionWrites = (path: string) => writes(READS, path);

type Entry = { path: string; access: string; shared?: boolean };

async function listing(path: string, who = READS): Promise<{ access: string; entries: Entry[] }> {
  const res = await list(who, path);
  expect(res.status).toBe(200);
  return (await res.json()) as { access: string; entries: Entry[] };
}

/** The folders a new session of `helper` mounts, as `READER` sees the list. */
async function agentMountPaths(): Promise<string[]> {
  const res = await as(READER, `/v1/drives/${driveId}/agents/helper/mounts`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { mounts: Array<{ path: string }> }).mounts.map((m) => m.path);
}

/** The shared Drives the drive list names for `READS`. */
async function sharedWithSession(): Promise<string[]> {
  const res = await as(READS, `/v1/drives?projectId=${PROJECT}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { drives: Array<{ sharedWithMe: Array<{ path: string }> }> }).drives[0]!.sharedWithMe.map((d) => d.path);
}

const inProject = (paths: string[]) => paths.filter((p) => pathWithinFolder(p, '/Project'));

describe('a grant someone made on a path in /Project counts for nothing once the import made the folder, whoever it names', () => {
  test('a write grant on /Project: the box mounts it read-only, a Files write answers 403, and no list names it', async () => {
    await storeGrant('/Project');
    expect(await projectMounts()).toEqual([['/Project', true]]);
    expect(await sessionWrites('/Project/docs/stored-grant.md')).toEqual({ status: 403, written: false });
    expect((await listing('/Project')).access).toBe('read');
    expect(inProject(await agentMountPaths())).toEqual([]);
    expect(inProject(await sharedWithSession())).toEqual([]);
    // The row stays stored: the share list still names it, on a folder nobody may share.
    const res = await accessOf(READER, '/Project');
    expect(res.status).toBe(200);
    const shares = (await res.json()) as { grantable: boolean; grants: Array<{ principalId: string; level: string }> };
    expect(shares.grantable).toBe(false);
    expect(shares.grants).toContainEqual(expect.objectContaining({ principalId: HELPER, level: 'write' }));
  });

  test('a write grant on a folder in /Project: nothing in /Project mounts read-write, and the folder lists at read, unshared', async () => {
    await storeGrant('/Project/docs');
    expect(await projectMounts()).toEqual([['/Project', true]]);
    expect(await sessionWrites('/Project/docs/stored-grant.md')).toEqual({ status: 403, written: false });
    const docs = (await listing('/Project')).entries.find((e) => e.path === '/Project/docs');
    expect(docs).toMatchObject({ access: 'read' });
    expect(docs?.shared).toBeUndefined();
    expect(inProject(await agentMountPaths())).toEqual([]);
    expect(inProject(await sharedWithSession())).toEqual([]);
  });

  test('a grant that a folder move carried into /Project counts for nothing, and the listing shows no folder for it', async () => {
    await storeGrant('/Team');
    const drive = (await getDrive(driveId))!;
    expect(await moveFolderGrants(drive, '/Team', '/Project/Team')).toBe(true);
    expect(await projectMounts()).toEqual([['/Project', true]]);
    expect(await sessionWrites('/Project/Team/moved.md')).toEqual({ status: 403, written: false });
    expect((await listing('/Project')).entries.map((e) => e.path)).not.toContain('/Project/Team');
    expect(inProject(await agentMountPaths())).toEqual([]);
  });

  test('a write grant that names a person, not an agent: their write and their session’s answer 403, and the box mounts /Project read-only', async () => {
    await storeGrant('/Project', { type: 'user', id: READER });
    expect(await writes(READER, '/Project/docs/person-grant.md')).toEqual({ status: 403, written: false });
    expect((await listing('/Project', READER)).access).toBe('read');
    expect(await projectMounts()).toEqual([['/Project', true]]);
    expect(await sessionWrites('/Project/docs/person-grant.md')).toEqual({ status: 403, written: false });
  });

  test('the same grant outside /Project counts', async () => {
    await storeGrant('/Project/docs');
    await storeGrant('/Team');
    const mounts = (await plan(READS, READER)).mounts;
    expect(mounts.find((m) => m.path === '/Team')).toMatchObject({ readOnly: false });
    expect(await sessionWrites('/Team/outside.md')).toEqual({ status: 200, written: true });
    expect(await sharedWithSession()).toContain('/Team');
  });
});

describe('before the import made the folder, a grant on /Project counts as before', () => {
  test('config_volume off and no folder record: the grant mounts /Project read-write and the Files write lands', async () => {
    await setProject({ configVolume: false, made: false });
    await storeGrant('/Project');
    expect(await projectMounts()).toEqual([['/Project', false]]);
    expect(await sessionWrites('/Project/docs/before-import.md')).toEqual({ status: 200, written: true });
    expect((await listing('/Project')).access).toBe('write');
  });
});

describe('with path_access on, a grant in /Project counts (A2.7)', () => {
  test('a write grant of helper on /Project/docs: the folder mounts read-write and the write lands; /Project stays read-only', async () => {
    await setProject({ configVolume: true, made: true, pathAccess: true });
    await storeGrant('/Project/docs');
    const mounts = await projectMounts();
    expect(mounts).toContainEqual(['/Project', true]);
    expect(mounts).toContainEqual(['/Project/docs', false]);
    expect(await sessionWrites('/Project/docs/path-access.md')).toEqual({ status: 200, written: true });
    expect(await sessionWrites('/Project/other.md')).toEqual({ status: 403, written: false });
    expect((await listing('/Project')).entries.find((e) => e.path === '/Project/docs')).toMatchObject({ access: 'write' });
    expect(inProject(await agentMountPaths())).toContain('/Project/docs');
  });
});

describe('the share list names each stored grant by its id; the grant Kortix derives from repository access has none', () => {
  for (const pathAccess of [false, true]) {
    test(`path_access ${pathAccess ? 'on' : 'off'}: READER's /Project grant has grantId null, the stored grant of helper its id, on /Project and below`, async () => {
      await setProject({ configVolume: true, made: true, pathAccess });
      await storeGrant('/Project');
      const storedId = stored.at(-1)!;
      for (const path of ['/Project', '/Project/docs']) {
        const res = await accessOf(READER, path);
        expect(res.status).toBe(200);
        const { grants } = (await res.json()) as { grants: Array<Record<string, unknown>> };
        // Every grant carries the key: a string for a stored row, null for one Kortix derives.
        expect(grants.every((g) => 'grantId' in g && (g.grantId === null || typeof g.grantId === 'string'))).toBe(true);
        expect(grants).toContainEqual({
          grantId: null,
          path: '/Project',
          inherited: path !== '/Project',
          system: true,
          principalType: 'user',
          principalId: READER,
          label: expect.stringContaining('@example.test'),
          level: 'read',
        });
        expect(grants).toContainEqual(expect.objectContaining({ grantId: storedId, path: '/Project', principalType: 'agent', principalId: HELPER }));
      }
      // No id, nothing to remove: what `kortix drive access` printed before (`undefined`) and `null` answer 404.
      for (const id of ['undefined', 'null']) expect((await as(OWNER, `/v1/drives/${driveId}/access/${id}`, { method: 'DELETE' })).status).toBe(404);
    });
  }

  test('the OpenAPI document says so: FolderGrant.grantId is required, a string or null', async () => {
    const spec = (await (await app.request('http://localhost/v1/openapi.json')).json()) as {
      components: { schemas: Record<string, { required?: string[]; properties?: Record<string, { type?: string | string[] }> }> };
    };
    const schema = spec.components.schemas.FolderGrant!;
    expect(schema.required).toContain('grantId');
    expect(schema.properties?.grantId?.type).toEqual(['string', 'null']);
  });
});
