import { expect } from 'bun:test';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { repository, check, cr, raw, head, base, upstream, reader, type Cell } from './helpers/authorization-git-fixture';

const readCases: Record<string, (cell: Cell) => Promise<void>> = {
  'branches.list': async cell => {
    await repository(cell);
    await check(cell, 'branches.list', {}, reader(cell), body => {
      expect(body).toMatchObject({ default_branch: 'main', branches: expect.arrayContaining([expect.objectContaining({ name: 'main' }), expect.objectContaining({ name: 'matrix-feature' })]) });
    });
  },
  'commits.list': async cell => {
    await repository(cell);
    await check(cell, 'commits.list', { query: { ref: 'matrix-feature', limit: '1' } }, reader(cell), body => {
      expect(body).toMatchObject({ ref: 'matrix-feature', commits: [expect.objectContaining({ hash: head, subject: 'matrix feature' })], hasMore: true });
    });
  },
  'commits.get': async cell => {
    await repository(cell);
    await check(cell, 'commits.get', { params: { sha: head } }, reader(cell), body => {
      expect(body).toMatchObject({ hash: head, parents: [base], files: [expect.objectContaining({ path: 'feature.txt', status: 'added' })] });
    });
  },
  'commits.diff.get': async cell => {
    await repository(cell);
    await check(cell, 'commits.diff.get', { params: { sha: head } }, reader(cell), body => {
      expect(body).toMatchObject({ patch: expect.stringContaining('+matrix feature') });
    });
  },
  'version_diff.get': async cell => {
    await repository(cell);
    await check(cell, 'version_diff.get', { query: { from: 'matrix-feature', into: 'main' } }, reader(cell), body => {
      expect(body).toMatchObject({ from_sha: head, into_sha: base, files_changed: 1, additions: 1, deletions: 0, is_up_to_date: false });
    });
  },
  'manifest.validate': async cell => {
    await repository(cell);
    await check(cell, 'manifest.validate', { body: { raw } }, reader(cell), body => { expect(body).toMatchObject({ valid: true }); });
  },
  'change_requests.list': async cell => {
    const row = await cr(cell);
    await check(cell, 'change_requests.list', {}, reader(cell), body => {
      expect(body).toMatchObject({ change_requests: [expect.objectContaining({ cr_id: row.crId, number: 233, title: 'Matrix change' })], next_cursor: null });
    });
  },
  'change_requests.get': async cell => {
    const row = await cr(cell);
    await check(cell, 'change_requests.get', { params: { crId: '233' } }, reader(cell), body => {
      expect(body).toMatchObject({ change_request: { cr_id: row.crId, status: 'open', head_commit_sha: head, base_commit_sha: base } });
    });
  },
  'change_requests.diff.get': async cell => {
    const row = await cr(cell);
    await check(cell, 'change_requests.diff.get', { params: { crId: '233' } }, reader(cell), body => {
      expect(body).toMatchObject({ cr_id: row.crId, head_sha: head, base_sha: base, files_changed: 1, additions: 1, patch: expect.stringContaining('+matrix feature') });
    });
  },
  'change_requests.merge_preview.get': async cell => {
    await cr(cell);
    await check(cell, 'change_requests.merge_preview.get', { params: { crId: '233' } }, reader(cell), body => {
      expect(body).toMatchObject({ head_sha: head, base_sha: base, can_merge: true, can_fast_forward: true, conflicts: [] });
    });
  },
};

registerAuthorizationMatrix('git-read', readCases, { repoUrl: upstream.repoUrl });
