import { expect } from 'bun:test';
import { changeRequests } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { check, cr, git, head, upstream, writer } from './helpers/authorization-git-fixture';

// A successful merge starts a detached connector sync that can replace the
// fixture's policy rows. Revert already seeds a landed change; use its own
// workspace/DB and Git upstream instead of running it after merge.
registerAuthorizationMatrix('git-lifecycle-revert', {
  'change_requests.revert': async cell => {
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
  },
}, { repoUrl: upstream.repoUrl });
