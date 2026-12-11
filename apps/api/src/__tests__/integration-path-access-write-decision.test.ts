/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the write decision with `path_access`
 * on (Drive-style Access Plan PR4: A3.1, A3.2, A7.1, A2.4).
 *
 * A workspace already split (each agent in `agents/<name>.yaml`, the root
 * imports `agents/`), served from its config volume, `change_request_automerge`
 * and `path_access` on. Every change goes through
 * `POST /v1/projects/:id/config/changes` on the head it read. The level of
 * the writer on each changed path decides between a save (200) and a
 * suggestion (202, held whole, by the person or the session); a merge of a
 * suggestion needs write on every held path, by a person.
 *
 * Agents: `worker` (the sessions' agent: `project.agent.write`,
 * `project.file.write`), `alpha` (the edited agent), `narrow` (grants less
 * than `worker`), `wide` (a secret `worker` lacks), `gated` (grants less, but
 * holds a config grant of write on `/Skills`, which `worker` only reads).
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { agentFile, allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { and, eq, sql } = await import('drizzle-orm');
const { changeRequests, iamPolicies, iamRoleActions, iamRoles, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { writeProjectFeatureFlag } = await import('../feature-flags/write');
const { insertIntoView } = await import('./helpers/compat-views');
const { FAKE_GITHUB_TOKEN } = await import('./helpers/automerge-world');
const { upsertResourceGrant } = await import('../iam');
const { createAccountToken } = await import('../repositories/account-tokens');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('path-access-write-decision');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-path-write-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-write-decision');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const AGENT = 'project.agent.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';
const AUTOMERGE = 'project.config.automerge';
const READS = ['project.read', 'project.file.read'];
/** What every agent session reads with: the route asks `project.file.read`, the repository `project.gitops.read`. */
const AGENT_READS = ['project.file.read', 'project.gitops.read'];

const ROOT = ['default_agent: worker', 'imports:', '  - agents/', 'skills:', '  triage: skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, 'project:', '  name: Synthetic', ''].join('\n');
const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';

const CONFIG: Record<string, string> = {
  'kortix.yaml': ROOT,
  'agents/worker.yaml': agentFile('worker', 'The sessions agent.').replace('kortix_permissions: []', `kortix_permissions: [${AGENT}, ${FILE}]`),
  'agents/alpha.yaml': agentFile('alpha', 'Before.'),
  'agents/narrow.yaml': agentFile('narrow', 'Grants less.'),
  'agents/wide.yaml': agentFile('wide', 'A secret worker lacks.').replace('secrets: []', 'secrets: [WIDE_KEY]'),
  'agents/gated.yaml': agentFile('gated', 'Writes skills by a grant.'),
  'skills/triage/SKILL.md': SKILL_MD,
};

/** A workspace with `CONFIG` (and `extra`) on git and on its volume, automerge and `path_access` on. */
async function workspace(extra: Record<string, string> = {}): Promise<Workspace> {
  const files = { ...CONFIG, ...extra };
  const w = await fx.workspace('on', { main: files, volume: files });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: true } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

/** `POST /config/changes` as `token`, on the head. */
async function change(w: Workspace, token: string, files: Array<{ path: string; content: string }>, removes: string[] = []) {
  return call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: a change', files, removes });
}

/** The held change request a 202 names. */
async function heldRequest(w: Workspace, body: Record<string, unknown>) {
  const crId = (body.change_request as { cr_id: string }).cr_id;
  const [cr] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.crId, crId)));
  return cr!;
}

const edit = (name: string, description: string) => ({ path: `agents/${name}.yaml`, content: agentFile(name, description) });
/** An edit of `wide`'s description that keeps its secret: no permission line changes. */
const editWide = (description: string) => ({ path: 'agents/wide.yaml', content: agentFile('wide', description).replace('secrets: []', 'secrets: [WIDE_KEY]') });

describe('path_access on: the level decides between a save and a suggestion (A3.1)', () => {
  test('a person who reads: 202, their suggestion (keyed by the person, no session), never 403; a second change joins it', async () => {
    const w = await workspace();
    const head = fx.headOf(w);
    const viewer = await personWithId(w, { actions: READS }, 'reader');
    const first = await change(w, viewer.bearer, [edit('alpha', 'Suggested.')]);
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ status: 'held', reason: { code: 'config_level_insufficient' } });
    expect(String((first.body.reason as { text: string }).text)).toContain('needs write on /Agents/alpha.yaml; the writer has read');
    const cr = await heldRequest(w, first.body);
    expect([cr.headRef, cr.originSessionId, cr.createdBy, cr.status]).toEqual(['held:person', null, viewer.userId, 'open']);
    // The author reads their own suggestion.
    const read = await call({ ...w, token: viewer.bearer }, 'GET', `/v1/projects/${w.projectId}/change-requests/${cr.crId}`);
    expect(read.status).toBe(200);
    expect(fx.headOf(w)).toBe(head);
    // One open suggestion per person per workspace: the next change joins it.
    const second = await change(w, viewer.bearer, [{ path: 'workflows/reader.md', content: '# reader\n' }]);
    expect(second.status).toBe(202);
    expect((second.body.change_request as { cr_id: string }).cr_id).toBe(cr.crId);
    expect((await fx.heldFiles(cr.crId)).map((f) => f.path)).toEqual(['agents/alpha.yaml', 'workflows/reader.md']);
    // Another person's change of the same file is their own suggestion.
    const other = await personWithId(w, { actions: READS }, 'reader2');
    const theirs = await change(w, other.bearer, [edit('alpha', 'Another suggestion.')]);
    expect(theirs.status).toBe(202);
    const theirCr = await heldRequest(w, theirs.body);
    expect([theirCr.crId === cr.crId, theirCr.createdBy]).toEqual([false, other.userId]);
    expect(fx.headOf(w)).toBe(head);
  });

  test('a person who writes: 200; a config grant of write raises a person who reads', async () => {
    const w = await workspace();
    const writer = await personWithId(w, { actions: [...READS, AGENT] }, 'writer');
    const saved = await change(w, writer.bearer, [edit('alpha', 'Saved by a writer.')]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('Saved by a writer.');
    const granted = await personWithId(w, { actions: READS }, 'granted');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: granted.userId }, 'write');
    const byGrant = await change(w, granted.bearer, [edit('alpha', 'Saved by a grant.')]);
    expect([byGrant.status, byGrant.body.status]).toEqual([200, 'applied']);
  });

  test('an agent at write (its action, automerge): 200; without the action it reads: 202 on its session', async () => {
    const w = await workspace();
    const writes = await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, AUTOMERGE]);
    const saved = await change(w, writes.bearer.token, [edit('alpha', 'Saved by an agent.')]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    const reads = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE, AUTOMERGE]);
    const held = await change(w, reads.bearer.token, [edit('alpha', 'Suggested by an agent.')]);
    expect(held.status).toBe(202);
    expect(held.body).toMatchObject({ reason: { code: 'config_level_insufficient' } });
    expect((await heldRequest(w, held.body)).headRef).toBe(`held:${reads.sessionId}`);
  });

  test('mixed paths: one below write holds the whole change (AD8); nothing is saved', async () => {
    const w = await workspace();
    const head = fx.headOf(w);
    const filesOnly = await personWithId(w, { actions: [...READS, FILE] }, 'files');
    const mixed = await change(w, filesOnly.bearer, [{ path: 'workflows/files.md', content: '# files\n' }, edit('alpha', 'Mixed.')]);
    expect(mixed.status).toBe(202);
    expect(String((mixed.body.reason as { text: string }).text)).toContain('/Agents/alpha.yaml');
    expect(fx.headOf(w)).toBe(head);
    expect((await fx.heldFiles((await heldRequest(w, mixed.body)).crId)).map((f) => f.path)).toEqual(['agents/alpha.yaml', 'workflows/files.md']);
  });

  test('AD26: My Kortix acts as its person capped at read: always a suggestion, even for the owner', async () => {
    const w = await workspace();
    const { sessionId, bearer } = await fx.myKortixSession(w, w.owner);
    const held = await change(w, bearer.token, [edit('alpha', 'By My Kortix.')]);
    expect(held.status).toBe(202);
    expect(held.body).toMatchObject({ reason: { code: 'config_level_insufficient' } });
    expect((await heldRequest(w, held.body)).headRef).toBe(`held:${sessionId}`);
  });

  test('AD29: a root section edit by a member with only that section right: 200; the /Config level does not gate the root', async () => {
    const w = await workspace();
    const settings = await personWithId(w, { actions: [...READS, 'project.settings.write'] }, 'settings');
    const root = fx.fileAtHead(w, 'kortix.yaml')!.replace('  name: Synthetic\n', '  name: Renamed by settings\n');
    const saved = await change(w, settings.bearer, [{ path: 'kortix.yaml', content: root }]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    // The same member edits an agent file: they read it, so it is their suggestion.
    expect((await change(w, settings.bearer, [edit('alpha', 'By settings.')])).status).toBe(202);
  });
});

describe('A7.1 (AD13): an agent\'s permission lines need manage on its file', () => {
  test('a writer of the file changes a permission line: 202; a manager (project.agent.write, or a manage grant): 200; the prompt alone: 200', async () => {
    const w = await workspace();
    const withSecret = { path: 'agents/alpha.yaml', content: agentFile('alpha', 'Before.').replace('secrets: []', 'secrets: [ALPHA_KEY]') };
    const writer = await personWithId(w, { actions: READS }, 'filewriter');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: writer.userId }, 'write');
    const lines = await change(w, writer.bearer, [withSecret]);
    expect(lines.status).toBe(202);
    expect(String((lines.body.reason as { text: string }).text)).toContain('needs manage on /Agents/alpha.yaml; the writer has write');
    expect((await change(w, writer.bearer, [edit('beta', 'x')])).status).toBe(202);
    const prompt = await personWithId(w, { actions: READS }, 'prompt');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: prompt.userId }, 'write');
    expect((await change(w, prompt.bearer, [edit('alpha', 'Only the description.')])).status).toBe(200);
    const manager = await personWithId(w, { actions: [...READS, AGENT] }, 'manager');
    expect((await change(w, manager.bearer, [{ ...withSecret, content: fx.fileAtHead(w, 'agents/alpha.yaml')!.replace('secrets: []', 'secrets: [ALPHA_KEY]') }])).status).toBe(200);
    const granted = await personWithId(w, { actions: READS }, 'grantmanager');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: granted.userId }, 'manage');
    const next = fx.fileAtHead(w, 'agents/alpha.yaml')!.replace('connectors: []', 'connectors: [gmail]');
    expect((await change(w, granted.bearer, [{ path: 'agents/alpha.yaml', content: next }])).status).toBe(200);
  });

  test('T5: a `connectors:` block smuggled into an agent file asks project.connector.write (a service account: 403 with that action)', async () => {
    const w = await workspace();
    const sa = await createServiceAccount({ accountId: w.accountId, name: `write-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `write-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
    // `project.gitops.push`: a service account saves directly through the version routes (it has no suggestion).
    await db.insert(iamRoleActions).values([...READS, 'project.gitops.push', AGENT].map((action) => ({ roleId, action })));
    await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
    clearAuthorizeCaches();
    const smuggled = `${agentFile('alpha', 'Smuggles a connector.')}connectors:\n  - slug: synthetic-crm\n    provider: mcp\n    url: https://crm.example.test/mcp\n`;
    const refused = await change(w, sa.secret, [{ path: 'agents/alpha.yaml', content: smuggled }]);
    expect([refused.status, refused.body.action]).toEqual([403, 'project.connector.write']);
    // The same file without the block: its level (manage by project.agent.write) saves it.
    expect((await change(w, sa.secret, [edit('alpha', 'No connector.')])).status).toBe(200);
  });
});

describe('A2.4 (AD20 + AD28): an agent writes another agent\'s file only when it holds at least that agent', () => {
  test('a wider agent: 202; a narrower one: 200; one with a config grant the writer does not reach: 202', async () => {
    const w = await workspace();
    const gated = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'gated' });
    await storeGrant(w, 'config', '/Skills', { type: 'service_account', id: gated }, 'write');
    const session = async () => (await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, AUTOMERGE])).bearer.token;
    const wide = await change(w, await session(), [editWide('Edited by worker.')]);
    expect(wide.status).toBe(202);
    expect(String((wide.body.reason as { text: string }).text)).toContain('does not hold every grant of agent "wide"');
    expect((await change(w, await session(), [edit('narrow', 'Edited by worker.')])).status).toBe(200);
    expect((await change(w, await session(), [edit('gated', 'Edited by worker.')])).status).toBe(202);
    // An agent that writes skills reaches `gated`'s grant.
    const skills = (await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, SKILL, AUTOMERGE])).bearer.token;
    expect((await change(w, skills, [edit('gated', 'Edited by a wider worker.')])).status).toBe(200);
    // People: no AD20 block.
    const manager = await personWithId(w, { actions: [...READS, AGENT] }, 'peoplemanager');
    expect((await change(w, manager.bearer, [editWide('Edited by a person.')])).status).toBe(200);
  });

  test('PR4 with PR6b: an agent\'s prompt is its agent\'s (`levelTreePath`): AD20 holds a wider agent\'s prompt; a /Config grant opens no prompt', async () => {
    const w = await workspace();
    const session = async () => (await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, AUTOMERGE])).bearer.token;
    const prompt = (name: string, text: string) => ({ path: `agents/${name}.md`, content: `${text}\n` });
    const wide = await change(w, await session(), [prompt('wide', 'A prompt by worker.')]);
    expect(wide.status).toBe(202);
    expect(String((wide.body.reason as { text: string }).text)).toContain('does not hold every grant of agent "wide"');
    expect((await change(w, await session(), [prompt('narrow', 'A prompt by worker.')])).status).toBe(200);
    // A person who writes files and reads agents: a /Config write grant saves a workflow, and holds an agent's prompt.
    const filer = await personWithId(w, { actions: READS }, 'configwriter');
    await storeGrant(w, 'config', '/Config', { type: 'user', id: filer.userId }, 'write');
    expect((await change(w, filer.bearer, [{ path: 'workflows/by-filer.md', content: '# filer\n' }])).status).toBe(200);
    const held = await change(w, filer.bearer, [prompt('narrow', 'A prompt by a /Config writer.')]);
    expect(held).toMatchObject({ status: 202, body: { held: true, reason: { code: 'config_level_insufficient' } } });
    expect(String((held.body.reason as { text: string }).text)).toContain('/Config/agents/narrow.md');
  });
});

describe("AD20 + AD28: a file named as an agent's `prompt_file` is that agent's, wherever it lives", () => {
  test("a prompt_file outside agents/: the worker's edit of a wider agent's prompt is held (202), of a narrower one's saves (200)", async () => {
    const promptFile = (name: string, file: string) => agentFile(name, `Prompt in ${file}.`).replace('    tools:', `    prompt_file: ${file}\n    tools:`);
    const w = await workspace({
      'agents/wide.yaml': promptFile('wide', 'prompts/wide.md').replace('secrets: []', 'secrets: [WIDE_KEY]'),
      'agents/narrow.yaml': promptFile('narrow', 'prompts/narrow.md'),
      'prompts/wide.md': 'The wide prompt.\n',
      'prompts/narrow.md': 'The narrow prompt.\n',
    });
    const session = async () => (await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE, AUTOMERGE])).bearer.token;
    const wide = await change(w, await session(), [{ path: 'prompts/wide.md', content: 'Rewritten by worker.\n' }]);
    expect(wide.status).toBe(202);
    expect(String((wide.body.reason as { text: string }).text)).toContain('does not hold every grant of agent "wide"');
    expect(fx.fileAtHead(w, 'prompts/wide.md')).toBe('The wide prompt.\n');
    expect((await change(w, await session(), [{ path: 'prompts/narrow.md', content: 'Rewritten by worker.\n' }])).status).toBe(200);
  });
});

describe('A3.2 (AD17): a person with write on every held path reads and merges a suggestion', () => {
  test('author, accepter (no project.members.manage, no project.gitops.merge) and manager read it; a reader, or a writer of one path only, gets 404 on detail, diff, merge and the list', async () => {
    const w = await workspace();
    const GIT_READ = [...READS, 'project.gitops.read'];
    const suggester = await personWithId(w, { actions: GIT_READ }, 'suggester');
    const held = await change(w, suggester.bearer, [edit('alpha', 'Suggested, then accepted.'), { path: 'workflows/suggested.md', content: '# suggested\n' }]);
    expect(held.status).toBe(202);
    const cr = await heldRequest(w, held.body);
    const base = `/v1/projects/${w.projectId}/change-requests`;
    const detail = (token: string) => call({ ...w, token }, 'GET', `${base}/${cr.crId}`);
    const diff = (token: string) => call({ ...w, token }, 'GET', `${base}/${cr.crId}/diff`);
    // With path_access on, an accept names the revision it read (here 1).
    const merge = (token: string) => call({ ...w, token }, 'POST', `${base}/${cr.crId}/merge`, { expected_revision: 1 });
    const listed = async (token: string) => {
      const r = await call({ ...w, token }, 'GET', `${base}?status=all`);
      expect(r.status).toBe(200);
      return (r.body.change_requests as Array<{ cr_id: string }>).some((row) => row.cr_id === cr.crId);
    };

    // The author reads it.
    expect([(await detail(suggester.bearer)).status, await listed(suggester.bearer)]).toEqual([200, true]);
    // A reader of its paths, and a person who writes agents but not workflows: 404 everywhere, absent from the list.
    for (const [label, actions] of [['reader', GIT_READ], ['agentwriter', [...GIT_READ, AGENT]]] as const) {
      const other = await personWithId(w, { actions: [...actions] }, label);
      expect([(await detail(other.bearer)).status, (await diff(other.bearer)).status, (await merge(other.bearer)).status, await listed(other.bearer)]).toEqual([404, 404, 404, false]);
    }
    // A manager reads every request; without write on its paths their merge is refused by the level.
    const manager = await personWithId(w, { actions: [...GIT_READ, 'project.members.manage'] }, 'manager');
    expect((await detail(manager.bearer)).status).toBe(200);
    const refused = await merge(manager.bearer);
    expect([refused.status, refused.body.code, refused.body.action]).toEqual([403, 'config_level_insufficient', AGENT]);
    // A session that reads the request (its launcher wrote it) and holds project.gitops.merge: no session merges a suggestion.
    const session = await fx.agentSession(w, suggester.userId, [...AGENT_READS, AGENT, FILE, AUTOMERGE, 'project.gitops.merge']);
    const bySession = await merge(session.bearer.token);
    expect([bySession.status, bySession.body.code]).toEqual([403, 'CR_HELD_NEEDS_PERSON']);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('Before.');
    // Config grants of write on both paths make an accepter too.
    const granted = await personWithId(w, { actions: GIT_READ }, 'granted');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: granted.userId }, 'write');
    await storeGrant(w, 'config', '/Config/workflows', { type: 'user', id: granted.userId }, 'write');
    expect([(await detail(granted.bearer)).status, await listed(granted.bearer)]).toEqual([200, true]);

    // A writer of every held path whose agent scope closes alpha: PR5's read scope hides agents/alpha.yaml, so 404 and not listed.
    const closed = await personWithId(w, { actions: [...GIT_READ, AGENT, FILE] }, 'closedaccepter');
    expect([(await detail(closed.bearer)).status, (await merge(closed.bearer)).status, await listed(closed.bearer)]).toEqual([404, 404, false]);

    // A writer of every held path who uses alpha, with neither project.members.manage nor project.gitops.merge: lists, reads, diffs and merges it.
    const writer = await personWithId(w, { actions: [...GIT_READ, AGENT, FILE] }, 'accepter');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'alpha', principalType: 'member', principalId: writer.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect([await listed(writer.bearer), (await detail(writer.bearer)).status]).toEqual([true, 200]);
    const changed = await diff(writer.bearer);
    expect(changed.status).toBe(200);
    expect((changed.body.files as Array<{ path: string }>).map((f) => f.path).sort()).toEqual(['agents/alpha.yaml', 'workflows/suggested.md']);
    const merged = await merge(writer.bearer);
    expect(merged.status).toBe(200);
    const versionId = (merged.body.merge as { merge_commit_sha: string }).merge_commit_sha;
    expect(fx.headOf(w)).toBe(versionId);
    expect(fx.fileAtHead(w, 'agents/alpha.yaml')).toContain('Suggested, then accepted.');
    expect(await fx.authorOf(w, versionId)).toMatchObject({ kind: 'person', id: suggester.userId });
    const [row] = await db.select().from(changeRequests).where(eq(changeRequests.crId, cr.crId));
    expect([row!.status, row!.mergedBy]).toEqual(['merged', writer.userId]);
    // Merged: its author and its merger still read it; a reader does not.
    expect([(await detail(writer.bearer)).status, await listed(writer.bearer), (await detail(suggester.bearer)).status]).toEqual([200, true, 200]);
    const reader = await personWithId(w, { actions: GIT_READ }, 'latereader');
    expect([(await detail(reader.bearer)).status, await listed(reader.bearer)]).toEqual([404, false]);
  });
});

/** The request's `metadata.held_change.revision`, as GET serves it to `token`. */
async function revisionOf(w: Workspace, token: string, crId: string): Promise<unknown> {
  const r = await call({ ...w, token }, 'GET', `/v1/projects/${w.projectId}/change-requests/${crId}`);
  expect(r.status).toBe(200);
  const cr = (r.body.change_request ?? r.body) as { metadata?: { held_change?: { revision?: unknown } } };
  return cr.metadata?.held_change?.revision;
}

/** A service account of `w` with a project role of `actions`. */
async function serviceAccountWith(w: Workspace, actions: string[]) {
  const sa = await createServiceAccount({ accountId: w.accountId, name: `merge-${crypto.randomUUID().slice(0, 8)}`, createdBy: w.owner });
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `merge-sa-${roleId.slice(0, 8)}`, name: 'Synthetic service role', scopeType: 'project' });
  await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  await insertIntoView(db, iamPolicies, { accountId: w.accountId, principalType: 'token', principalId: sa.serviceAccountId, roleId, scopeType: 'project', scopeId: w.projectId });
  clearAuthorizeCaches();
  return sa;
}

describe('security review 1 (AD13): an allowlist of content keys; every other key needs manage', () => {
  test('a writer of the file changes run, permission, subagents or space: 202; a key no schema knows: refused, nothing saved; the prompt and the description: 200', async () => {
    const w = await workspace();
    const head = fx.headOf(w);
    // A writer of the file, one per change: each suggestion is that person's own.
    const writer = async () => {
      const person = await personWithId(w, { actions: READS }, 'allowlist');
      await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: person.userId }, 'write');
      return person;
    };
    const withLine = (line: string) => ({ path: 'agents/alpha.yaml', content: `${agentFile('alpha', 'Before.')}    ${line}\n` });
    for (const line of ['run: ./synthetic-deploy.sh', 'permission:\n      bash: allow', 'subagents: all', 'space: synthetic-ops']) {
      const r = await change(w, (await writer()).bearer, [withLine(line)]);
      expect([line, r.status, String((r.body.reason as { text?: string } | undefined)?.text ?? r.body.error)]).toEqual([line, 202, expect.stringContaining('needs manage on /Agents/alpha.yaml')]);
    }
    const unknown = await change(w, (await writer()).bearer, [withLine('not_a_key_yet: 1')]);
    expect(unknown.status).toBe(422);
    expect(fx.headOf(w)).toBe(head);
    const content = await personWithId(w, { actions: READS }, 'content');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: content.userId }, 'write');
    const saved = await change(w, content.bearer, [{ path: 'agents/alpha.yaml', content: `${agentFile('alpha', 'Described again.')}    prompt: A synthetic prompt.\n` }]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
  });
});

describe('security review 2 (AD29): bytes outside the changed sections need write on /Config', () => {
  test('a member with only project.file.read edits a comment of kortix.yaml: 202, not 200; with project.file.write: 200', async () => {
    const w = await workspace();
    const head = fx.headOf(w);
    const root = fx.fileAtHead(w, 'kortix.yaml')!;
    const commented = `# A comment a reader adds.\n${root}`;
    const reader = await personWithId(w, { actions: READS }, 'commenter');
    const held = await change(w, reader.bearer, [{ path: 'kortix.yaml', content: commented }]);
    expect(held.status).toBe(202);
    expect(String((held.body.reason as { text: string }).text)).toContain('outside the sections it changes');
    expect(fx.headOf(w)).toBe(head);
    // A section right alone does not cover the comment either.
    const settings = await personWithId(w, { actions: [...READS, 'project.settings.write'] }, 'settingscomment');
    expect((await change(w, settings.bearer, [{ path: 'kortix.yaml', content: commented.replace('  name: Synthetic\n', '  name: Renamed\n') }])).status).toBe(202);
    const files = await personWithId(w, { actions: [...READS, FILE] }, 'filecomment');
    expect((await change(w, files.bearer, [{ path: 'kortix.yaml', content: commented }])).status).toBe(200);
  });
});

describe('security review 3 (AD17): a suggestion is read by who meets the requirements it stored', () => {
  const GIT_READ = [...READS, 'project.gitops.read'];
  const crPath = (w: Workspace, crId: string) => `/v1/projects/${w.projectId}/change-requests/${crId}`;
  const seen = async (w: Workspace, token: string, crId: string) => {
    const detail = await call({ ...w, token }, 'GET', crPath(w, crId));
    const list = await call({ ...w, token }, 'GET', `/v1/projects/${w.projectId}/change-requests?status=all`);
    return [detail.status, (list.body.change_requests as Array<{ cr_id: string }>).some((row) => row.cr_id === crId)];
  };

  test('a root connector section: a /Config writer without project.connector.write: 404; a section-only accepter reads and merges it', async () => {
    const w = await workspace();
    const suggester = await personWithId(w, { actions: GIT_READ }, 'rootsuggester');
    const root = fx.fileAtHead(w, 'kortix.yaml')!.replace('project:\n', '  - slug: synthetic-crm\n    provider: mcp\n    url: https://crm.example.test/mcp\nproject:\n');
    const held = await change(w, suggester.bearer, [{ path: 'kortix.yaml', content: root }]);
    expect(held.status).toBe(202);
    const cr = await heldRequest(w, held.body);
    const fileWriter = await personWithId(w, { actions: [...GIT_READ, FILE] }, 'configwriter');
    expect(await seen(w, fileWriter.bearer, cr.crId)).toEqual([404, false]);
    const sectionOnly = await personWithId(w, { actions: [...GIT_READ, 'project.connector.write'] }, 'connectoronly');
    expect(await seen(w, sectionOnly.bearer, cr.crId)).toEqual([200, true]);
    const merged = await call({ ...w, token: sectionOnly.bearer }, 'POST', `${crPath(w, cr.crId)}/merge`, { expected_revision: 1 });
    expect(merged.status).toBe(200);
    expect(fx.fileAtHead(w, 'kortix.yaml')).toContain('synthetic-crm');
  });

  test('a permission-line change: a writer of the file: 404; a manager of it (project.agent.write): 200', async () => {
    const w = await workspace();
    const suggester = await personWithId(w, { actions: GIT_READ }, 'linesuggester');
    const held = await change(w, suggester.bearer, [{ path: 'agents/alpha.yaml', content: agentFile('alpha', 'Before.').replace('secrets: []', 'secrets: [ALPHA_KEY]') }]);
    expect(held.status).toBe(202);
    const cr = await heldRequest(w, held.body);
    const writer = await personWithId(w, { actions: GIT_READ }, 'linewriter');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: writer.userId }, 'write');
    expect(await seen(w, writer.bearer, cr.crId)).toEqual([404, false]);
    expect((await call({ ...w, token: writer.bearer }, 'POST', `${crPath(w, cr.crId)}/merge`, {})).status).toBe(404);
    const manager = await personWithId(w, { actions: [...GIT_READ, AGENT] }, 'linemanager');
    // PR5's read scope: the manager reads agents/alpha.yaml only while alpha is open to them.
    expect(await seen(w, manager.bearer, cr.crId)).toEqual([404, false]);
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'alpha', principalType: 'member', principalId: manager.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    expect(await seen(w, manager.bearer, cr.crId)).toEqual([200, true]);
  });

  test('the agent and skill scope: an accepter whose scope closes the agent whose prompt file it writes: 404; one granted the agent: 200', async () => {
    const w = await workspace({
      'agents/secretive.yaml': `${agentFile('secretive', 'A closed agent.')}    prompt_file: prompts/secretive.md\n`,
      'prompts/secretive.md': 'Synthetic closed prompt v1.\n',
    });
    const suggester = await personWithId(w, { actions: GIT_READ }, 'scopesuggester');
    const granted = await personWithId(w, { actions: [...GIT_READ, FILE] }, 'scopegranted');
    const closed = await personWithId(w, { actions: [...GIT_READ, FILE] }, 'scopeclosed');
    for (const principalId of [w.owner, suggester.userId, granted.userId]) {
      await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'secretive', principalType: 'member', principalId, grantedBy: w.owner });
    }
    clearAuthorizeCaches();
    const held = await change(w, suggester.bearer, [{ path: 'prompts/secretive.md', content: 'Synthetic closed prompt v2.\n' }]);
    expect(held.status).toBe(202);
    const cr = await heldRequest(w, held.body);
    expect(await seen(w, closed.bearer, cr.crId)).toEqual([404, false]);
    expect(await seen(w, granted.bearer, cr.crId)).toEqual([200, true]);
  });
});

describe('security review 4: a join is a new revision; with path_access on, a merge names the revision it read', () => {
  test('revision 1, a join makes 2; a merge that names 1: 409 suggestion_changed; one that names none: 400 expected_revision_required; both save nothing; one that names 2: 200; path_access off: none is not refused', async () => {
    const w = await workspace();
    const GIT_READ = [...READS, 'project.gitops.read'];
    const suggester = await personWithId(w, { actions: GIT_READ }, 'revsuggester');
    const first = await change(w, suggester.bearer, [{ path: 'workflows/rev.md', content: '# v1\n' }]);
    const cr = await heldRequest(w, first.body);
    expect(await revisionOf(w, suggester.bearer, cr.crId)).toBe(1);
    const joined = await change(w, suggester.bearer, [{ path: 'workflows/rev-after-review.md', content: '# added after review\n' }]);
    expect([joined.status, (joined.body.change_request as { cr_id: string }).cr_id]).toEqual([202, cr.crId]);
    expect(await revisionOf(w, suggester.bearer, cr.crId)).toBe(2);
    const accepter = await personWithId(w, { actions: [...GIT_READ, FILE] }, 'revaccepter');
    const listed = await call({ ...w, token: accepter.bearer }, 'GET', `/v1/projects/${w.projectId}/change-requests?status=all`);
    const row = (listed.body.change_requests as Array<{ cr_id: string; metadata: { held_change: { revision: number } } }>).find((r) => r.cr_id === cr.crId);
    expect(row?.metadata.held_change.revision).toBe(2);
    const head = fx.headOf(w);
    const stale = await call({ ...w, token: accepter.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${cr.crId}/merge`, { expected_revision: 1 });
    expect([stale.status, stale.body.code, stale.body.revision]).toEqual([409, 'suggestion_changed', 2]);
    expect(fx.headOf(w)).toBe(head);
    // No client skips the check: without `expected_revision`, 400 with the revision it is at; nothing saved, still open.
    const unnamed = await call({ ...w, token: accepter.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${cr.crId}/merge`, {});
    expect([unnamed.status, unnamed.body.code, unnamed.body.revision]).toEqual([400, 'expected_revision_required', 2]);
    expect(fx.headOf(w)).toBe(head);
    expect(await revisionOf(w, accepter.bearer, cr.crId)).toBe(2);
    const merged = await call({ ...w, token: accepter.bearer }, 'POST', `/v1/projects/${w.projectId}/change-requests/${cr.crId}/merge`, { expected_revision: 2 });
    expect(merged.status).toBe(200);
    expect(fx.fileAtHead(w, 'workflows/rev-after-review.md')).toBe('# added after review\n');
    // path_access off: a suggestion held while it was on merges without `expected_revision`, as before this rule.
    const other = await personWithId(w, { actions: GIT_READ }, 'revother');
    const next = await heldRequest(w, (await change(w, other.bearer, [{ path: 'workflows/rev2.md', content: '# x\n' }])).body);
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: false } } }).where(eq(projects.projectId, w.projectId));
    clearAuthorizeCaches();
    // The owner reads and merges every change request with the flag off.
    const offMerge = await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${next.crId}/merge`, {});
    expect([offMerge.status, offMerge.body.code]).toEqual([200, undefined]);
  });
});

describe("security review 8: a session's held change has a revision too; with path_access on, its merge names it", () => {
  test('a session hold is revision 1, a join makes 2; a merge that names 1: 409 suggestion_changed; none: 400 expected_revision_required; both save nothing; 2: 200', async () => {
    const w = await workspace();
    const reads = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE, AUTOMERGE]);
    const first = await change(w, reads.bearer.token, [edit('alpha', 'Suggested by an agent.')]);
    expect(first.status).toBe(202);
    const cr = await heldRequest(w, first.body);
    expect(cr.headRef).toBe(`held:${reads.sessionId}`);
    expect(await revisionOf(w, w.token, cr.crId)).toBe(1);
    // A write of the same session after the review joins the request: a new revision.
    const joined = await change(w, reads.bearer.token, [edit('narrow', 'Joined after the review.')]);
    expect([joined.status, (joined.body.change_request as { cr_id: string }).cr_id]).toEqual([202, cr.crId]);
    expect(await revisionOf(w, w.token, cr.crId)).toBe(2);
    const head = fx.headOf(w);
    const merge = (body: Record<string, unknown>) => call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${cr.crId}/merge`, body);
    const stale = await merge({ expected_revision: 1 });
    expect([stale.status, stale.body.code, stale.body.revision]).toEqual([409, 'suggestion_changed', 2]);
    expect(fx.headOf(w)).toBe(head);
    const unnamed = await merge({});
    expect([unnamed.status, unnamed.body.code, unnamed.body.revision]).toEqual([400, 'expected_revision_required', 2]);
    expect(fx.headOf(w)).toBe(head);
    const merged = await merge({ expected_revision: 2 });
    expect(merged.status).toBe(200);
    expect(fx.fileAtHead(w, 'agents/narrow.yaml')).toBe(agentFile('narrow', 'Joined after the review.'));
  });

  test('path_access off: a session hold records no revision and merges without one, as before; turning path_access on stamps revision 1 on an open one, whose merge then names it', async () => {
    const w = await workspace();
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: false } } }).where(eq(projects.projectId, w.projectId));
    clearAuthorizeCaches();
    // No automerge right: the change waits for a person (flag off: no level decides).
    const agent = await fx.agentSession(w, w.owner, [...AGENT_READS, AGENT, FILE]);
    const before = await heldRequest(w, (await change(w, agent.bearer.token, [edit('alpha', 'Held with the flag off.')])).body);
    expect(Object.keys((before.metadata as { held_change: Record<string, unknown> }).held_change)).not.toContain('revision');
    expect((await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${before.crId}/merge`, {})).status).toBe(200);
    const open = await heldRequest(w, (await change(w, agent.bearer.token, [edit('narrow', 'Held before the switch.')])).body);
    expect(await revisionOf(w, w.token, open.crId)).toBeUndefined();
    await writeProjectFeatureFlag(w.projectId, 'path_access', true);
    clearAuthorizeCaches();
    expect(await revisionOf(w, w.token, open.crId)).toBe(1);
    const unnamed = await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${open.crId}/merge`, {});
    expect([unnamed.status, unnamed.body.code, unnamed.body.revision]).toEqual([400, 'expected_revision_required', 1]);
    expect((await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${open.crId}/merge`, { expected_revision: 1 })).status).toBe(200);
  });
});

describe('security review 5: a write that joins a suggestion runs the checks of a fresh write; only access holds', () => {
  test('a join built on the held copy with a secret: 422 config_secret_detected, nothing stored; a fresh suggestion with a secret: 422 too', async () => {
    const w = await workspace();
    const suggester = await personWithId(w, { actions: READS }, 'secretjoiner');
    await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'alpha', principalType: 'member', principalId: suggester.userId, grantedBy: w.owner });
    clearAuthorizeCaches();
    const agentConfig = `/v1/projects/${w.projectId}/agents/alpha/config`;
    const first = await call({ ...w, token: suggester.bearer }, 'PUT', agentConfig, { behavior: { description: 'Suggested first.' } });
    expect(first.status).toBe(202);
    const cr = await heldRequest(w, first.body);
    const heldText = async () => (await fx.heldFiles(cr.crId)).map((f) => [f.path, f.content === null ? null : Buffer.from(f.content).toString('utf8')]);
    const before = await heldText();
    // The route reads the person's held copy of agents/alpha.yaml: this write joins the suggestion.
    const joined = await call({ ...w, token: suggester.bearer }, 'PUT', agentConfig, { behavior: { description: 'Suggested first.', prompt: `token: ${FAKE_GITHUB_TOKEN}` } });
    expect([joined.status, joined.body.code]).toEqual([422, 'config_secret_detected']);
    expect(await heldText()).toEqual(before);
    expect(await revisionOf(w, suggester.bearer, cr.crId)).toBe(1);
    const fresh = await personWithId(w, { actions: READS }, 'secretfresh');
    const refused = await change(w, fresh.bearer, [{ path: 'workflows/fresh.md', content: `token: ${FAKE_GITHUB_TOKEN}\n` }]);
    expect([refused.status, refused.body.code]).toEqual([422, 'config_secret_detected']);
    const [open] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.createdBy, fresh.userId)));
    expect(open).toBeUndefined();
  });
});

describe('security review 6: only a person accepts a person\'s suggestion', () => {
  test('a service account bearer with project.gitops.merge and project.members.manage: 403 CR_HELD_NEEDS_PERSON, nothing saved', async () => {
    const w = await workspace();
    const suggester = await personWithId(w, { actions: READS }, 'sasuggester');
    const cr = await heldRequest(w, (await change(w, suggester.bearer, [edit('alpha', 'Suggested to a service account.')])).body);
    const sa = await serviceAccountWith(w, [...READS, 'project.gitops.read', 'project.gitops.merge', 'project.members.manage', AGENT, FILE]);
    const head = fx.headOf(w);
    const r = await call({ ...w, token: sa.secret }, 'POST', `/v1/projects/${w.projectId}/change-requests/${cr.crId}/merge`, {});
    expect([r.status, r.body.code]).toEqual([403, 'CR_HELD_NEEDS_PERSON']);
    expect(fx.headOf(w)).toBe(head);
  });
});

describe('security review 7a: with path_access on, an agent file declares exactly its own agent', () => {
  test('another agent, or two: 422 config_agent_file_invalid; a file that already declares another agent: 422 on edit and remove; flag off: saved as today', async () => {
    const odd = `agents:\n  oddity:\n    description: Declared in another agent's file.\n    tools: "*"\n    kortix_permissions: []\n    connectors: []\n    secrets: []\n`;
    const w = await workspace({ 'agents/odd.yaml': odd });
    const head = fx.headOf(w);
    const manager = await personWithId(w, { actions: [...READS, AGENT, FILE] }, 'declares');
    const other = await change(w, manager.bearer, [{ path: 'agents/beta.yaml', content: agentFile('gamma', 'Declared in beta.') }]);
    expect([other.status, other.body.code]).toEqual([422, 'config_agent_file_invalid']);
    const two = await change(w, manager.bearer, [{ path: 'agents/beta.yaml', content: `${agentFile('beta', 'Beta.')}${agentFile('gamma', 'Gamma.').replace('agents:\n', '')}` }]);
    expect([two.status, two.body.code]).toEqual([422, 'config_agent_file_invalid']);
    expect((await change(w, manager.bearer, [{ path: 'agents/odd.yaml', content: odd.replace('Declared in', 'Edited in') }])).status).toBe(422);
    expect((await change(w, manager.bearer, [], ['agents/odd.yaml'])).status).toBe(422);
    expect(fx.headOf(w)).toBe(head);
    await db.update(projects).set({ metadata: { experimental: { config_volume: true, change_request_automerge: true } } }).where(eq(projects.projectId, w.projectId));
    const owner = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: flag off', files: [{ path: 'agents/odd.yaml', content: odd.replace('Declared in', 'Edited in') }], removes: [] });
    expect(owner.status).toBe(200);
  });
});

describe('security review 7b: a token scope refusal is never a suggestion', () => {
  test('a workspace key whose scope leaves out project.agent.write: 403 key_scope_insufficient at the route and at the save; the same person\'s full key suggests', async () => {
    const w = await workspace();
    const person = await personWithId(w, { actions: READS }, 'scopedkey');
    await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: person.userId }, 'write');
    const scoped = (await createAccountToken({ accountId: w.accountId, userId: person.userId, name: 'synthetic-scoped-key', projectId: w.projectId, scopes: { permissions: ['project.file.read', 'project.trigger.create'] } })).secretKey;
    const route = await call({ ...w, token: scoped }, 'PUT', `/v1/projects/${w.projectId}/agents/alpha/config`, { behavior: { description: 'By a scoped key.' } });
    expect([route.status, route.body.code]).toEqual([403, 'key_scope_insufficient']);
    const save = await change(w, scoped, [edit('alpha', 'By a scoped key.')]);
    expect([save.status, save.body.code]).toEqual([403, 'key_scope_insufficient']);
    const [open] = await db.select().from(changeRequests).where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.createdBy, person.userId)));
    expect(open).toBeUndefined();
    // The same person's full key: the grant saves it.
    expect((await change(w, person.bearer, [edit('alpha', 'By the full key.')])).status).toBe(200);
  });
});

describe('A2.11: the write gate asks the level first; a refusal no level lifts stands on every action of the gate', () => {
  test("a key whose scope holds project.file.write but not project.gitops.push: PUT files/content 403 key_scope_insufficient, nothing held; the same person's full key suggests (202)", async () => {
    const w = await workspace({ 'workflows/daily.md': '# daily\n' });
    const person = await personWithId(w, { actions: READS }, 'pushless');
    const scopes = { permissions: ['project.read', 'project.file.read', 'project.file.write'] };
    const pushless = (await createAccountToken({ accountId: w.accountId, userId: person.userId, name: 'synthetic-pushless-key', projectId: w.projectId, scopes })).secretKey;
    // The save names the revision it replaces: git's blob id of the head's text.
    const read = await call(w, 'GET', `/v1/projects/${w.projectId}/files/content?path=workflows/daily.md`);
    const revision = new Bun.CryptoHasher('sha1').update(`blob ${Buffer.byteLength(String(read.body.content))}\0${read.body.content}`).digest('hex');
    const [row] = await db.select({ defaultBranch: projects.defaultBranch }).from(projects).where(eq(projects.projectId, w.projectId));
    const put = (token: string) =>
      call({ ...w, token }, 'PUT', `/v1/projects/${w.projectId}/files/content`, { path: 'workflows/daily.md', content: '# edited\n', ref: row!.defaultBranch, expected_revision: revision });
    // The person reads /Config (project.file.read): the level opens the gate. The key's scope still leaves out the push.
    const refused = await put(pushless);
    expect([refused.status, refused.body.code]).toEqual([403, 'key_scope_insufficient']);
    const held = () => db.select().from(changeRequests).where(and(eq(changeRequests.projectId, w.projectId), eq(changeRequests.createdBy, person.userId)));
    expect(await held()).toEqual([]);
    // The same person's full key: the level reads, the role refusals lift, the save suggests.
    const suggested = await put(person.bearer);
    expect([suggested.status, suggested.body.held]).toEqual([202, true]);
    expect((await held()).length).toBe(1);
  });
});

/** Activate service account `serviceAccountId` of `w`: bind it a project role of `actions`, so IAM authorizes its sessions as it. */
async function activate(w: Workspace, serviceAccountId: string, actions: string[]) {
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `activated-${roleId.slice(0, 8)}`, name: 'Synthetic agent role', scopeType: 'project' });
  await db.insert(iamRoleActions).values(actions.map((action) => ({ roleId, action })));
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
    values (${w.accountId}, 'service_account', ${serviceAccountId}, ${roleId}, 'project', ${w.projectId}, 'manual')`);
  clearAuthorizeCaches();
}

/** A session of agent `worker` on `w` whose token names its service account and no agent grant (ungoverned), launched by `launcher`. */
async function ungovernedSession(w: Workspace, launcher: string, serviceAccountId: string) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: w.accountId, projectId: w.projectId, branchName: `session-${sessionId.slice(0, 8)}`, agentName: 'worker', createdBy: launcher });
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: w.accountId, projectId: w.projectId, status: 'active', externalId: `act-${sessionId.slice(0, 8)}` });
  const token = await createAccountToken({ accountId: w.accountId, userId: launcher, projectId: w.projectId, sessionId, name: 'synthetic-activated-session', serviceAccountId });
  return { sessionId, bearer: { ...w, token: token.secretKey } };
}

describe('decision on AD26: an activated agent session acts as its agent, not as its person', () => {
  test('the same write grant and actions: an activated session saves (200) and is held below its level (202 on its session), as a governed one; My Kortix of the same person: 202', async () => {
    const w = await workspace();
    const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    // The role of an activated session is all it holds: `project.read` loads the workspace (a governed grant has it implicitly).
    await activate(w, worker, ['project.read', ...AGENT_READS, FILE]);
    await storeGrant(w, 'config', '/Config/workflows', { type: 'service_account', id: worker }, 'write');
    const governed = await fx.agentSession(w, w.owner, [...AGENT_READS, FILE]);
    const activated = await ungovernedSession(w, w.owner, worker);
    for (const [label, session] of [['governed', governed], ['activated', activated]] as const) {
      // The service account's write grant on /Config/workflows: saved.
      const saved = await change(w, session.bearer.token, [{ path: `workflows/${label}.md`, content: `# by the ${label} session\n` }]);
      expect([label, saved.status, saved.body.status]).toEqual([label, 200, 'applied']);
      expect(fx.fileAtHead(w, `workflows/${label}.md`)).toBe(`# by the ${label} session\n`);
      // No grant and no project.agent.write on /Agents/alpha.yaml: read, so its hold rule holds it on its session.
      const held = await change(w, session.bearer.token, [edit('alpha', `Held for the ${label} session.`)]);
      expect([label, held.status]).toEqual([label, 202]);
      expect(held.body).toMatchObject({ reason: { code: 'config_level_insufficient' } });
      expect((await heldRequest(w, held.body)).headRef).toBe(`held:${session.sessionId}`);
    }
    // The person's My Kortix session stays capped at read (AD26), even for a path the owner writes.
    const mine = await fx.myKortixSession(w, w.owner);
    const capped = await change(w, mine.bearer.token, [{ path: 'workflows/my-kortix.md', content: '# by My Kortix\n' }]);
    expect(capped.status).toBe(202);
    expect(fx.fileAtHead(w, 'workflows/my-kortix.md')).toBeNull();
  });
});

describe('AD20 and AD28, fail closed: an activated session with no agent grant holds no other agent', () => {
  test("a write grant on /Agents/beta.yaml: 202, never 200, reason names beta; a write grant on its own /Agents/worker.yaml: 200 by the normal rule", async () => {
    const w = await workspace({ 'agents/beta.yaml': agentFile('beta', 'Another agent.') });
    const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    await activate(w, worker, ['project.read', ...AGENT_READS, FILE]);
    await storeGrant(w, 'config', '/Agents/beta.yaml', { type: 'service_account', id: worker }, 'write');
    await storeGrant(w, 'config', '/Agents/worker.yaml', { type: 'service_account', id: worker }, 'write');
    const session = await ungovernedSession(w, w.owner, worker);
    const head = fx.headOf(w);
    const other = await change(w, session.bearer.token, [edit('beta', 'Edited by the session of worker.')]);
    expect(other.status).toBe(202);
    expect(other.body).toMatchObject({ reason: { code: 'config_level_insufficient' } });
    expect(String((other.body.reason as { text: string }).text)).toContain('holds no grant of agent "beta"');
    expect(fx.headOf(w)).toBe(head);
    expect((await heldRequest(w, other.body)).headRef).toBe(`held:${session.sessionId}`);
    // Its own agent's file, permission lines unchanged: the write grant saves it.
    const own = fx.fileAtHead(w, 'agents/worker.yaml')!.replace('The sessions agent.', 'Edited by its own session.');
    const second = await ungovernedSession(w, w.owner, worker);
    const saved = await change(w, second.bearer.token, [{ path: 'agents/worker.yaml', content: own }]);
    expect([saved.status, saved.body.status]).toEqual([200, 'applied']);
    expect(fx.fileAtHead(w, 'agents/worker.yaml')).toContain('Edited by its own session.');
  });

  test("another agent's prompt, in the agents folder or a prompt_file, with write on that agent's file and on /Config: 202, never 200; the reason names the agent (Strix 2)", async () => {
    const w = await workspace({
      'agents/beta.yaml': agentFile('beta', 'Another agent.'),
      'agents/beta.md': 'The beta prompt.\n',
      'agents/gamma.yaml': agentFile('gamma', 'A third agent.').replace('    tools:', '    prompt_file: prompts/gamma.md\n    tools:'),
      'prompts/gamma.md': 'The gamma prompt.\n',
    });
    const worker = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'worker' });
    await activate(w, worker, ['project.read', ...AGENT_READS, FILE]);
    for (const path of ['/Agents/beta.yaml', '/Agents/gamma.yaml', '/Config']) await storeGrant(w, 'config', path, { type: 'service_account', id: worker }, 'write');
    const head = fx.headOf(w);
    for (const [agent, path] of [
      ['beta', 'agents/beta.md'],
      ['gamma', 'prompts/gamma.md'],
    ] as const) {
      const session = await ungovernedSession(w, w.owner, worker);
      const held = await change(w, session.bearer.token, [{ path, content: 'Rewritten by the session of worker.\n' }]);
      expect([path, held.status]).toEqual([path, 202]);
      expect(held.body).toMatchObject({ reason: { code: 'config_level_insufficient' } });
      expect(String((held.body.reason as { text: string }).text)).toContain(`holds no grant of agent "${agent}"`);
      expect((await heldRequest(w, held.body)).headRef).toBe(`held:${session.sessionId}`);
    }
    expect(fx.headOf(w)).toBe(head);
    expect(fx.fileAtHead(w, 'agents/beta.md')).toBe('The beta prompt.\n');
    expect(fx.fileAtHead(w, 'prompts/gamma.md')).toBe('The gamma prompt.\n');
  });
});
