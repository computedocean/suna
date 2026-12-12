import { afterAll, expect, spyOn } from 'bun:test';
import { projectSnapshotArchives } from '@kortix/db';
import * as store from '../git-proxy/project-snapshot-store';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('authorization-snapshot');
const sha = upstream.tip();
const treeHash = '1'.repeat(64);
const blobsHash = '2'.repeat(64);
const expires = new Date('2027-01-01T00:00:00Z');
const configured = spyOn(store, 'projectSnapshotStorageConfigured').mockReturnValue(true);
const head = spyOn(store, 'headObject').mockResolvedValue({ bytes: 100, etag: null });
const sign = spyOn(store, 'presignProjectSnapshotDownload').mockImplementation(async key => ({ url: `https://snapshot.example.test/${key}`, expiresAt: expires }));
afterAll(() => { configured.mockRestore(); head.mockRestore(); sign.mockRestore(); upstream.remove(); });

// Internal Git transport: policies do not apply. A person's full-repository
// read requires gitops.push. A session instead needs gitops.read and repository
// access; My Kortix also needs its person's live membership.
registerAuthorizationMatrix('git-internal-prepared-snapshot', {
  'git.project_snapshot.get': async cell => {
    const prefix = `synthetic/${cell.projectId}/`;
    await db.insert(projectSnapshotArchives).values({ projectId: cell.projectId, ref: 'main', commitSha: sha, repoOwner: 'synthetic', repoName: 'fixture', externalRepoId: 'fixture', status: 'ready', format: store.PROJECT_SNAPSHOT_FORMAT, objectPrefix: prefix, archiveSha256: treeHash, archiveBytes: 100, entryCount: 2, blobsSha256: blobsHash, blobsBytes: 50, readyAt: new Date() });
    const response = await cell.request('git.project_snapshot.get', { params: { project: cell.projectId }, query: { sha } });
    const permitted = cell.sessionCaller ? !(cell.caller === 'my-kortix' && cell.role === 'none') : cell.caller === 'person' && ['owner', 'manager'].includes(cell.role);
    // The Git transport does not accept standalone service-account keys.
    expect(response.status, await response.clone().text()).toBe(permitted ? 200 : cell.caller === 'service-account' ? 401 : 403);
    if (cell.caller === 'service-account') expect(response.headers.get('www-authenticate')).toContain('Basic');
    if (!permitted) return;
    expect(await response.json()).toEqual({ format: store.PROJECT_SNAPSHOT_FORMAT, commit_sha: sha, ref: 'main', repository: { owner: 'synthetic', name: 'fixture', external_id: 'fixture' }, tree: { url: `https://snapshot.example.test/${store.projectSnapshotTreeKey(prefix, treeHash)}`, sha256: treeHash, bytes: 100, entries: 2, expires_at: expires.toISOString() }, blobs: { url: `https://snapshot.example.test/${store.projectSnapshotBlobsKey(prefix, blobsHash)}`, sha256: blobsHash, bytes: 50, expires_at: expires.toISOString() } });
  },
}, { repoUrl: upstream.repoUrl });
