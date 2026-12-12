import { expect } from 'bun:test';
import { changeRequests } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { repository, check, cr, git, head, base, upstream, writer, type Cell } from './helpers/authorization-git-fixture';

const writeCases: Record<string, (cell: Cell) => Promise<void>> = {};
for (const id of ['change_requests.update', 'change_requests.close', 'change_requests.reopen', 'change_requests.request_changes']) {
  writeCases[id] = async cell => {
    const before = await cr(cell, id === 'change_requests.reopen' ? 'closed' : 'open');
    const stored = async () => (await db.select().from(changeRequests).where(eq(changeRequests.crId, before.crId)))[0];
    const unchanged = async () => { expect(await stored()).toEqual(before); };
    await check(cell, id, { params: { crId: '233' }, ...(id === 'change_requests.update' ? { body: { title: 'Matrix updated' } } : id === 'change_requests.request_changes' ? { body: { feedback: 'Matrix feedback' } } : {}) }, writer(cell), async body => {
      const row = await stored();
      expect(row?.crId).toBe(before.crId);
      if (id === 'change_requests.update') { expect(body).toMatchObject({ title: 'Matrix updated' }); expect(row?.title).toBe('Matrix updated'); }
      if (id === 'change_requests.close') { expect(body).toMatchObject({ status: 'closed' }); expect(row?.status).toBe('closed'); expect(row?.closedBy).toBe(cell.userId); }
      if (id === 'change_requests.reopen') { expect(body).toMatchObject({ status: 'open' }); expect(row?.status).toBe('open'); }
      if (id === 'change_requests.request_changes') {
        expect(body).toMatchObject({ delivering: false });
        expect(row?.metadata).toMatchObject({ requested_changes: [expect.objectContaining({ text: 'Matrix feedback', by: cell.userId })] });
      }
    }, unchanged);
  };
}

writeCases['change_requests.create'] = async cell => {
  await repository(cell);
  await db.delete(changeRequests).where(eq(changeRequests.projectId, cell.projectId));
  const stored = () => db.select().from(changeRequests).where(eq(changeRequests.projectId, cell.projectId));
  await check(cell, 'change_requests.create', { body: { title: 'Matrix created', head_ref: 'matrix-feature', base_ref: 'main' } }, writer(cell), async body => {
    expect(body).toMatchObject({ title: 'Matrix created', status: 'open', head_commit_sha: head, base_commit_sha: base });
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'Matrix created', status: 'open', headRef: 'matrix-feature', baseRef: 'main', originSessionId: cell.sessionId });
  }, async () => { expect(await stored()).toEqual([]); });
};

// A real merge changes its upstream, so each cell gets its own target branch.
writeCases['change_requests.merge'] = async cell => {
  const row = await cr(cell);
  const target = `matrix-merge-${cell.caller}-${cell.role}-${cell.policy}`;
  git('push', '-q', 'origin', `${base}:refs/heads/${target}`);
  await db.update(changeRequests).set({ baseRef: target }).where(eq(changeRequests.crId, row.crId));
  const stored = async () => (await db.select().from(changeRequests).where(eq(changeRequests.crId, row.crId)))[0];
  const tip = () => git('ls-remote', upstream.repoUrl, `refs/heads/${target}`).split(/\s/)[0];
  const unchanged = async () => { expect((await stored())?.status).toBe('open'); expect(tip()).toBe(base); };
  await check(cell, 'change_requests.merge', { params: { crId: '233' } }, writer(cell), async body => {
    expect(body).toMatchObject({ change_request: expect.anything() });
    const merged = await stored();
    expect(merged).toMatchObject({ status: 'merged', mergedBy: cell.userId, headCommitSha: head, baseCommitSha: base });
    expect(merged?.mergeCommitSha).toBeTruthy();
    expect(merged?.mergeCommitSha).toBe(tip());
  }, unchanged);
};

writeCases['change_requests.revert'] = async cell => {
  const row = await cr(cell);
  const target = `matrix-revert-${cell.caller}-${cell.role}-${cell.policy}`;
  git('push', '-q', 'origin', `${head}:refs/heads/${target}`);
  // eslint-disable-next-line kortix-api/guarded-status -- Seed a synthetic already-merged change, not a product transition.
  await db.update(changeRequests).set({ baseRef: target, status: 'merged', mergeCommitSha: head, mergedBy: cell.userId, mergedAt: new Date() }).where(eq(changeRequests.crId, row.crId));
  const stored = async () => (await db.select().from(changeRequests).where(eq(changeRequests.crId, row.crId)))[0];
  const unchanged = async () => { expect((await stored())?.revertCommitSha).toBeNull(); expect(git('ls-remote', upstream.repoUrl, `refs/heads/${target}`).split(/\s/)[0]).toBe(head); };
  await check(cell, 'change_requests.revert', { params: { crId: '233' } }, writer(cell), async body => {
    expect(body).toMatchObject({ change_request: expect.anything(), revert: expect.anything() });
    const reverted = await stored();
    expect(reverted?.revertCommitSha).toBeTruthy();
    expect(reverted?.revertedBy).toBe(cell.userId);
    expect(reverted?.revertCommitSha).toBe(git('ls-remote', upstream.repoUrl, `refs/heads/${target}`).split(/\s/)[0]);
    git('fetch', '-q', 'origin', target);
    expect(git('ls-tree', '--name-only', 'FETCH_HEAD')).not.toContain('feature.txt');
  }, unchanged);
};

registerAuthorizationMatrix('git-lifecycle', writeCases, { repoUrl: upstream.repoUrl });
