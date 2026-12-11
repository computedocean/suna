/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): a held config change and the caller's
 * agent and skill scope (Config Volume Plan P4.4). The diff and the merge
 * ask one scope, the rule of the file routes and the config version routes,
 * at the head, at each of the held change's bases and over its own config:
 *
 * - The diff leaves a hidden path out of `files`, the counts and the patch,
 *   open and merged.
 * - The merge of a held change that writes a hidden path answers 404
 *   `config_file_not_found`, names no path and saves nothing; the request
 *   stays open with its files. A path hidden only at a held base (the
 *   record's or another file's) is hidden too: a merge never lands a path
 *   its diff hides. The 404 comes before a secret finding or a conflict
 *   names the path.
 * - The held kortix.yaml decides too: a prompt file it moves is hidden at
 *   its new path, and a skill a legacy root finds only by listing its
 *   folder is hidden. When it does not compile over the head, a scoped
 *   person sees the root manifest alone.
 * - The request's record (`metadata.held_change`), which every reader of
 *   the request reads, names no file of a secret finding.
 * - With `path_access` on, a read config grant on a hidden path opens the
 *   diff, never the merge: only a grant at write or above opens the merge.
 *
 * When the configs cannot decide the scope, it fails closed:
 * integration-config-held-scope-fail-closed.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures, ROSTER, FAKE_TOKEN } = await import('./helpers/held-change-fixtures');
const { heldScopeFixtures, SCOPED, configPath, filePath, pathsOf, statusOf } = await import('./helpers/held-scope-fixtures');
const { upsertResourceGrant } = await import('../iam');
const { eq } = await import('drizzle-orm');
const { configVolumes, projects } = await import('@kortix/db');
const { sql } = await import('drizzle-orm');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { db } = await import('../shared/db');
const { saveConfigChange } = await import('../projects/lib/config-save');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('config-held-scope');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-cv-helds-' });
const { scopedWorkspace, heldSession, hold, ownerSaves } = heldScopeFixtures(fx);
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only apps/api/src/__tests__/integration-config-held-scope.test.ts');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  setNoticeBatchHoldForTests(60_000);
});
afterEach(() => {
  fake.beforeCommit = null;
  fake.clearFaults();
});
afterAll(() => {
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

describe("the held diff applies the caller's agent and skill scope", () => {
  test('a member scoped out of an agent: the diff of an open and of a merged held change leaves out its prompt file (files, counts, patch); the owner sees every file', async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    expect((await call(manager.bearer, 'GET', filePath(w, 'docs/open.md'))).status).toBe(200);

    const project = (await loadProjectRow(w.projectId))!;
    const session = await fx.agentSession(w, writers.ownerId, ['project.agent.write', 'project.file.write']);
    const held = await saveConfigChange(
      session.writer,
      project,
      { files: [{ path: 'agents/secretive.md', content: 'Synthetic hidden prompt v2.\n' }, { path: 'docs/open.md', content: 'open v2\n' }], removes: [], base: fx.headOf(w), message: 'synthetic: two files' },
      'docs/open.md',
    );
    expect(held).toMatchObject({ held: true, status: 202 });
    const crId = (held as { changeRequest: { crId: string } }).changeRequest.crId;

    const hidden = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(hidden.status).toBe(200);
    expect(hidden.body).toMatchObject({ files: [{ path: 'docs/open.md', status: 'modified', additions: 1, deletions: 1 }], files_changed: 1, additions: 1, deletions: 1, patch_truncated: false });
    expect(hidden.body.patch).toContain('+open v2');
    expect(JSON.stringify(hidden.body)).not.toContain('secretive');
    const full = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect((full.body.files as Array<{ path: string }>).map((f) => f.path)).toEqual(['agents/secretive.md', 'docs/open.md']);
    expect(full.body.patch).toContain('+Synthetic hidden prompt v2.');

    // Merged: the version its merge saved, against the version before it, under the same rule.
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    const mergedHidden = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(mergedHidden.status).toBe(200);
    expect(mergedHidden.body).toMatchObject({ files: [{ path: 'docs/open.md' }], files_changed: 1, additions: 1, deletions: 1 });
    expect(JSON.stringify(mergedHidden.body)).not.toContain('secretive');
    const mergedFull = await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect((mergedFull.body.files as Array<{ path: string }>).map((f) => f.path)).toEqual(['agents/secretive.md', 'docs/open.md']);
  });
});

describe("the merge applies the merging person's scope: a merge never lands a path its diff hides", () => {
  test("a manager scoped out of an agent merges a held change that writes its prompt: 404 config_file_not_found naming no path, nothing saved, the request open with its files; a held change of files the scope shows merges; the owner's merge saves the first", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n', 'docs/other.md': 'other v1\n' });
    const hidden = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v2.\n', 'docs/open.md': 'open v2\n' });
    const shown = await hold(w, writers.ownerId, { 'docs/other.md': 'other v2\n' });
    const base = fx.headOf(w);
    const mark = fake.writes.length;

    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${hidden}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found', error: 'File not found. Nothing was merged.' } });
    expect(JSON.stringify(refused.body)).not.toContain('secretive');
    expect(fx.headOf(w)).toBe(base);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(hidden)).toBe('open');
    expect((await fx.heldFiles(hidden)).map((f) => f.path)).toEqual(['agents/secretive.md', 'docs/open.md']);

    // The scope refuses a hidden path only: the manager merges a change of files it shows.
    expect((await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${shown}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'docs/other.md')).toBe('other v2\n');

    // The refusal released its merge claim: the owner's merge saves both files at once.
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${hidden}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v2.\n');
    expect(fx.fileAtHead(w, 'docs/open.md')).toBe('open v2\n');
    expect(await statusOf(hidden)).toBe('merged');
  });

  test("the database's record of the head lags the volume: the merge reads the scope at the live head, where a later save declared the agent whose prompt the change writes, and answers 404; the owner's merge saves it", async () => {
    const { w, writers } = await fx.served();
    const manager = await fx.personWithout(w, []);
    const lagging = fx.headOf(w);
    const crId = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v1.\n' });
    // The owner declares `secretive` and keeps it to themselves: at the live head the file is its prompt, closed to the manager.
    await ownerSaves(w, { 'kortix.yaml': SCOPED });
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'secretive', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    // The database still records the head the change was held on.
    await db.update(configVolumes).set({ headVersionId: lagging }).where(eq(configVolumes.projectId, w.projectId));
    const live = fx.headOf(w);
    expect(live).not.toBe(lagging);
    const mark = fake.writes.length;

    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    expect(fx.headOf(w)).toBe(live);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v1.\n');
  });

  test("the database's record of the head lags the volume: the diff of a merged held change reads the scope at the live head, where a later save declared the agent whose prompt the change wrote, and leaves the prompt out; the owner's diff names it", async () => {
    const { w, writers } = await fx.served();
    const manager = await fx.personWithout(w, []);
    const crId = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v1.\n', 'prompts/open.md': 'open v1\n' });
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    const lagging = fx.headOf(w);
    // The owner declares `secretive` and keeps it to themselves: at the live head the file is its prompt, closed to the manager.
    await ownerSaves(w, { 'kortix.yaml': SCOPED });
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'secretive', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    // The database still records the version the merge saved.
    await db.update(configVolumes).set({ headVersionId: lagging }).where(eq(configVolumes.projectId, w.projectId));
    expect(fx.headOf(w)).not.toBe(lagging);

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff.status).toBe(200);
    expect(pathsOf(diff.body)).toEqual(['prompts/open.md']);
    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['agents/secretive.md', 'prompts/open.md']);
  });

  test("a path hidden only at the held change's base (its agent left the manifest since): the diff leaves it out and the merge answers 404; the owner's merge saves it", async () => {
    const { w, writers, manager } = await scopedWorkspace();
    const crId = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v2.\n' });
    // The owner takes `secretive` out of the manifest: at the head, the file is no agent's, and the manager reads it.
    const left = await call(w, 'POST', configPath(w, '/changes'), { files: [{ path: 'kortix.yaml', content: ROSTER }], removes: [], base: fx.headOf(w), message: 'synthetic: secretive leaves' });
    expect(left.status).toBe(200);
    expect((await call(manager.bearer, 'GET', filePath(w, 'agents/secretive.md'))).status).toBe(200);
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [], files_changed: 0 } });
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v2.\n');
  });

  test("a path hidden only at the base of a later write of the session, not at the request's base nor at the head: the diff leaves it out and the merge answers 404; the owner diffs and merges both files", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    await ownerSaves(w, { 'kortix.yaml': ROSTER });
    const write = await heldSession(w, writers.ownerId);
    // The request's base: `secretive` is no agent there.
    const crId = await write({ 'docs/open.md': 'open v2\n' });
    await ownerSaves(w, { 'kortix.yaml': SCOPED });
    // A later write on the head that declares `secretive`: this held file's base.
    expect(await write({ 'agents/secretive.md': 'Synthetic hidden prompt v2.\n' })).toBe(crId);
    await ownerSaves(w, { 'kortix.yaml': ROSTER });
    expect((await call(manager.bearer, 'GET', filePath(w, 'agents/secretive.md'))).status).toBe(200);
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [{ path: 'docs/open.md', status: 'modified' }], files_changed: 1 } });
    expect(JSON.stringify(diff.body)).not.toContain('secretive');
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);

    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['agents/secretive.md', 'docs/open.md']);
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v2.\n');
  });

  test("a held prompt another write changed since: the scoped manager's merge answers 404, never the 409 MERGE_CONFLICT that names the path, whether the save finds the conflict (one base) or the merge's check of each base does (two bases); the owner's merge names it", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    // One base: the save finds the conflict.
    const oneBase = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v2.\n' });
    await ownerSaves(w, { 'agents/secretive.md': 'Synthetic hidden prompt v3.\n' });
    // Two bases: the merge compares each held path at its own base before the save.
    const write = await heldSession(w, writers.ownerId);
    const twoBases = await write({ 'docs/open.md': 'open v2\n' });
    await ownerSaves(w, { 'prompts/x.md': 'x1\n' });
    expect(await write({ 'agents/secretive.md': 'Synthetic hidden prompt v4.\n' })).toBe(twoBases);
    await ownerSaves(w, { 'agents/secretive.md': 'Synthetic hidden prompt v5.\n' });
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    for (const crId of [oneBase, twoBases]) {
      const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
      expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
      expect(JSON.stringify(refused.body)).not.toContain('secretive');
      const conflict = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
      expect(conflict).toMatchObject({ status: 409, body: { code: 'MERGE_CONFLICT', conflicts: ['agents/secretive.md'] } });
      expect(await statusOf(crId)).toBe('open');
    }
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
  });
});

/** SCOPED with `secretive`'s prompt file moved to `prompts/secretive.md`. */
const MOVED = SCOPED.replace('prompt_file: agents/secretive.md', 'prompt_file: prompts/secretive.md');

describe("the held change's own kortix.yaml decides the scope too", () => {
  test("a held change moves the hidden agent's prompt file: the scoped manager's diff shows kortix.yaml alone, never the prompt at either path, and the merge answers 404; a held change that only points the agent at a new prompt answers 404 too; the owner diffs every path", async () => {
    const { w, writers, manager } = await scopedWorkspace();
    const moved = await (await heldSession(w, writers.ownerId))(
      { 'kortix.yaml': MOVED, 'prompts/secretive.md': 'Synthetic hidden prompt v1.\n' },
      ['agents/secretive.md'],
    );
    const pointed = await hold(w, writers.ownerId, { 'kortix.yaml': MOVED, 'prompts/secretive.md': 'Synthetic hidden prompt v3.\n' });
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    for (const crId of [moved, pointed]) {
      const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
      expect(diff.status).toBe(200);
      expect(pathsOf(diff.body)).toEqual(['kortix.yaml']);
      expect(diff.body.patch).toContain('+    prompt_file: prompts/secretive.md');
      expect(diff.body.patch).not.toContain('Synthetic hidden prompt');
      const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
      expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    }
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(pointed)).toBe('open');

    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${moved}/diff`))).body)).toEqual(['agents/secretive.md', 'kortix.yaml', 'prompts/secretive.md']);
  });

  test('the held kortix.yaml no longer compiles over the head (a file it imports is gone): the scoped manager sees the root manifest alone and the merge answers 404; the owner diffs every path', async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n', 'team.yaml': 'imports: []\n' });
    const crId = await hold(w, writers.ownerId, { 'kortix.yaml': `imports: [team.yaml]\n${SCOPED}`, 'docs/open.md': 'open v2\n' });
    // The head drops the file the held kortix.yaml imports: compiled over the head, it does not compile.
    await ownerSaves(w, {}, ['team.yaml']);
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [{ path: 'kortix.yaml', status: 'modified' }], files_changed: 1 } });
    expect(diff.body.patch).toContain('+imports: [team.yaml]');
    expect(diff.body.patch).not.toContain('open v2');
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);

    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['docs/open.md', 'kortix.yaml']);
  });

  test("a legacy root (kortix_version: 2) declares a skill by listing its folder, never reading SKILL.md: a held change that only adds skills/fresh/SKILL.md is hidden from a manager closed out of `fresh` (the diff names no skills/fresh path, the merge answers 404); the owner merges it", async () => {
    const LEGACY = 'kortix_version: 2\ndefault_agent: worker\nagents:\n  worker:\n    mode: primary\n';
    const { w, writers } = await fx.served({}, { 'kortix.yaml': LEGACY, 'agents/worker.md': '---\ndescription: a worker\n---\nDo the work.\n' });
    // Granted to the owner before any config declares it: closed to the manager once one does.
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'skill', resourceId: 'fresh', principalType: 'member', principalId: w.owner, grantedBy: w.owner });
    const manager = await fx.personWithout(w, []);
    const crId = await hold(w, writers.ownerId, { 'skills/fresh/SKILL.md': '---\nname: fresh\ndescription: Synthetic fresh skill.\n---\nSynthetic hidden skill body.\n' });
    const head = fx.headOf(w);
    const mark = fake.writes.length;

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect(diff).toMatchObject({ status: 200, body: { files: [], files_changed: 0, patch: '' } });
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    for (const body of [diff.body, refused.body]) expect(JSON.stringify(body)).not.toContain('skills/fresh');
    expect(fx.headOf(w)).toBe(head);
    expect(fx.commitsSince(mark)).toEqual([]);
    expect(await statusOf(crId)).toBe('open');

    expect(pathsOf((await call(w, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`))).body)).toEqual(['skills/fresh/SKILL.md']);
    expect((await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {})).status).toBe(200);
    // The merged version declares `fresh`: the file route hides it from the manager too.
    expect((await call(manager.bearer, 'GET', filePath(w, 'skills/fresh/SKILL.md'))).status).toBe(404);
  });
});

describe("the request's record names no file of a secret finding", () => {
  test("a secret in a hidden prompt file holds the change: the scoped manager's read and list of the request name neither the file nor its line, and the manager's merge answers 404, never the 409 that names the finding; the owner's merge names the finding", async () => {
    const { w, writers, manager } = await scopedWorkspace();
    const crId = await hold(w, writers.ownerId, { 'agents/secretive.md': `Synthetic prompt ${FAKE_TOKEN}\n` });

    const one = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}`));
    expect(one).toMatchObject({ status: 200, body: { change_request: { cr_id: crId, metadata: { held_change: { reason: 'config_secret_detected' } } } } });
    expect(String((one.body.change_request as { metadata: { held_change: { detail: unknown } } }).metadata.held_change.detail)).toContain('looks like a secret');
    const list = await call(manager.bearer, 'GET', fx.changeRequestsPath(w));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).toContain(crId);
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found' } });
    for (const body of [one.body, list.body, refused.body]) expect(JSON.stringify(body)).not.toContain('secretive');

    // A person whose scope shows every held file reads each finding at the merge.
    const merge = await call(w, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(merge).toMatchObject({ status: 409, body: { code: 'CR_SECRET_DETECTED', findings: [{ file: 'agents/secretive.md', line: 1 }] } });
    expect(await statusOf(crId)).toBe('open');
  });
});

describe('path_access on: a read config grant opens the diff of a hidden path, never its merge; a write grant opens the merge', () => {
  test("a manager scoped out of `secretive` with a read grant on its agent file sees its prompt in the diff and gets the scope's 404 on the merge; with a write grant the merge saves it; a /Config grant on the prompt opens nothing", async () => {
    const { w, writers, manager } = await scopedWorkspace({ 'docs/open.md': 'open v1\n' });
    // The `config` object type, as the migration that lets a share write config grants will add it. This suite's database is its own.
    await db.execute(sql`
      insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
      values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    const metadata = row!.metadata as { experimental?: Record<string, unknown> };
    await db.update(projects).set({ metadata: { ...metadata, experimental: { ...metadata.experimental, path_access: true } } }).where(eq(projects.projectId, w.projectId));
    // A prompt in the agents folder takes the access of its agent's file (`/Agents/secretive.yaml`), never a /Config path's.
    const grant = (level: 'reader' | 'writer', path = '/Agents/secretive.yaml') =>
      db.execute(sql`
        insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
        select ${w.accountId}, 'user', ${manager.userId}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
          from kortix.roles r where r.account_id is null and r.key = ${`folder-${level}`}`);
    await grant('writer', '/Config/agents/secretive.md');
    clearAuthorizeCaches();
    const crId = await hold(w, writers.ownerId, { 'agents/secretive.md': 'Synthetic hidden prompt v2.\n', 'docs/open.md': 'open v2\n' });
    const hidden = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect([hidden.status, (hidden.body.files as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, ['docs/open.md']]);
    await db.execute(sql`delete from kortix.role_assignments where account_id = ${w.accountId} and object_type = 'config' and principal_id = ${manager.userId}`);
    await grant('reader');
    clearAuthorizeCaches();

    const diff = await call(manager.bearer, 'GET', fx.changeRequestsPath(w, `/${crId}/diff`));
    expect([diff.status, (diff.body.files as Array<{ path: string }>).map((f) => f.path)]).toEqual([200, ['agents/secretive.md', 'docs/open.md']]);
    const base = fx.headOf(w);
    const mark = fake.writes.length;
    const refused = await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), {});
    expect(refused).toMatchObject({ status: 404, body: { code: 'config_file_not_found', error: 'File not found. Nothing was merged.' } });
    expect([fx.headOf(w), fx.commitsSince(mark), await statusOf(crId)]).toEqual([base, [], 'open']);

    await db.execute(sql`delete from kortix.role_assignments where account_id = ${w.accountId} and object_type = 'config' and principal_id = ${manager.userId}`);
    await grant('writer');
    clearAuthorizeCaches();
    // Held with path_access on: revision 1, which the merge names (the scope's 404 above came before that check).
    expect((await call(manager.bearer, 'POST', fx.changeRequestsPath(w, `/${crId}/merge`), { expected_revision: 1 })).status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/secretive.md')).toBe('Synthetic hidden prompt v2.\n');
    expect(await statusOf(crId)).toBe('merged');
  });
});
