/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): check 2 of `applyConfigChange` keys the
 * write right of a path by the config folders beside the root manifest, also
 * when the root is in a folder (`config/kortix.yaml`, a nested root).
 *
 * The workspace takes its nested root through `PATCH /v1/workspaces/:id`
 * (`manifest_path`), as a person or `kortix workspaces set --manifest` sets
 * it. Its agents are in `config/agents/` (the root imports them), its skill
 * in `config/skills/triage`. Custom project roles each add one or two config
 * write actions to the reads and the push the routes ask. Each change goes
 * through `POST /v1/projects/:id/config/changes`, and one edit through the
 * file editor (`PUT /v1/projects/:id/files/content`), which saves on the
 * volume through the same check. The answers are the same with `path_access`
 * off and on.
 *
 * - `config/agents/<n>.md` (an agent's prompt) needs `project.agent.write`,
 *   as `agents/<n>.md` does beside a root at the top.
 * - `config/skills/**` needs `project.skill.write`; a remove there also
 *   needs `project.agent.write` (the agents beside the root).
 * - `config/workflows/**` needs `project.file.write`.
 * - `agents/<n>.md`, outside the root's folder, keeps its answer of the
 *   repository's top `agents/`: `project.agent.write`.
 *
 * `manifest_path` on every route that writes it (`PATCH /v1/workspaces/:id`,
 * `PATCH /v1/projects/:id`, `POST /v1/projects`,
 * `POST /v1/projects/link-repository`): a path no config read can open, or a
 * manifest inside a fixed config folder, answers 400 `manifest_path_invalid`
 * with a one-line reason, before any write and before any GitHub call. A
 * leading `./` is removed; the file name is free. A path with a control
 * character is refused, as a config change path is.
 *
 * A PATCH that changes `manifest_path` makes another file the root, a
 * manifest no review saw: it needs every manifest write permission
 * (`MANIFEST_WRITE_ACTIONS`), and the first one missing answers 403 before
 * any write. The stored path sent again needs nothing more. So a top-level
 * `kortix.yaml` that file write alone could plant beside a root in
 * `config/` never becomes the root.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { KORTIX_AGENTS_RULE_ENTRY } = await import('./helpers/agent-boundary-rule');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, iamRoleActions, iamRoles, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');
const { resolveFeatureFlag } = await import('../feature-flags/registry');
const { clearAuthorizeCaches } = await import('../iam/authorize');
const { upsertResourceGrant } = await import('../iam');
const { createAccountToken } = await import('../repositories/account-tokens');
const { setNoticeBatchHoldForTests } = await import('../projects/session-notice-batch');
const { MANIFEST_WRITE_ACTIONS } = await import('../projects/change-request-policy');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('path-access-nested-root');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-path-nested-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
// The save retries wait 0.5 s and 1 s: a fake clock, no real sleep.
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-path-access-nested-root');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  setNoticeBatchHoldForTests(60_000);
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
const SETTINGS = 'project.settings.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';
/** What every custom role holds besides its config write actions: the reads and the push the routes ask. */
const BASE_ACTIONS = ['project.read', 'project.file.read', 'project.gitops.push'];

const ROOT_PATH = 'config/kortix.yaml';
const PROMPT = 'config/agents/worker.md';
const SKILL_MD = '---\nname: triage\ndescription: synthetic\n---\n\n# triage\n';

const ROOT = ['default_agent: worker', 'imports:', '  - config/agents/', 'skills:', '  triage: config/skills/triage', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n');

/** The config of the workspace: the root in `config/`, one split agent whose prompt is a file beside it. */
const CONFIG: Record<string, string> = {
  [ROOT_PATH]: ROOT,
  'config/agents/worker.yaml': [
    'agents:',
    '  worker:',
    '    description: The sessions agent.',
    `    prompt_file: ${PROMPT}`,
    '    tools: "*"',
    '    kortix_permissions: []',
    '    connectors: []',
    '    secrets: []',
    '',
  ].join('\n'),
  [PROMPT]: '# worker\n\nA synthetic prompt.\n',
  'config/skills/triage/SKILL.md': SKILL_MD,
  'config/skills/triage/notes.md': 'Synthetic notes.\n',
  'config/workflows/daily.md': '# daily\n\nA synthetic workflow.\n',
};

/**
 * A new account member of `w` with a custom project role of `BASE_ACTIONS`
 * and `writes`, and their bearer. IAM closes an agent to a member with no
 * grant of it, and the read scope then hides its prompt (404): each member
 * is granted `worker`, so check 2 decides.
 */
async function member(w: Workspace, writes: string[]): Promise<string> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`nested-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  const roleId = crypto.randomUUID();
  await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `nested-${roleId.slice(0, 8)}`, name: 'Synthetic role', scopeType: 'project' });
  await db.insert(iamRoleActions).values([...BASE_ACTIONS, ...writes].map((action) => ({ roleId, action })));
  await db.execute(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
    values (${w.accountId}, 'user', ${userId}, ${roleId}, 'project', ${w.projectId})`);
  await upsertResourceGrant({ accountId: w.accountId, projectId: w.projectId, resourceType: 'agent', resourceId: 'worker', principalType: 'member', principalId: userId, grantedBy: w.owner });
  clearAuthorizeCaches();
  return (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-nested-root' })).secretKey;
}

/** A workspace served from its volume with `CONFIG`, `path_access` as given, its root set to `config/kortix.yaml` through the workspace route. */
async function nestedWorkspace(pathAccess: boolean) {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, change_request_automerge: true, path_access: pathAccess } } })
    .where(eq(projects.projectId, w.projectId));
  const patched = await call(w, 'PATCH', `/v1/workspaces/${w.projectId}`, { manifest_path: ROOT_PATH });
  expect(patched.status).toBe(200);
  const [row] = await db.select({ metadata: projects.metadata, manifestPath: projects.manifestPath, defaultBranch: projects.defaultBranch }).from(projects).where(eq(projects.projectId, w.projectId));
  expect(row!.manifestPath).toBe(ROOT_PATH);
  expect(resolveFeatureFlag(row!.metadata, 'path_access')).toBe(pathAccess);
  const bearers = {
    file: await member(w, [FILE]),
    agent: await member(w, [AGENT]),
    skill: await member(w, [SKILL]),
    skillAgent: await member(w, [SKILL, AGENT]),
  };
  return { w, bearers, branch: row!.defaultBranch };
}

type Who = keyof Awaited<ReturnType<typeof nestedWorkspace>>['bearers'];

/** What a write answered: the HTTP status, the outcome or the refused action. */
type Answer = [label: string, status: number, result: unknown];

/** One change through `POST /config/changes`, on the head. */
async function change(w: Workspace, token: string, label: string, files: string[], removes: string[] = []): Promise<Answer> {
  const r = await call({ ...w, token }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: `synthetic: ${label}`,
    files: files.map((path) => ({ path, content: `${fx.fileAtHead(w, path) ?? ''}\nAn edit: ${label}.\n` })),
    removes,
  });
  return [label, r.status, r.body.action ?? r.body.status ?? r.body.code ?? null];
}

/** One edit through the file editor, on the default branch: it saves on the volume through `applyConfigChange`. */
async function editorSave(w: Workspace, token: string, branch: string, label: string, path: string): Promise<Answer> {
  const current = fx.fileAtHead(w, path)!;
  const bytes = Buffer.from(current);
  const revision = createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
  const r = await call({ ...w, token }, 'PUT', `/v1/projects/${w.projectId}/files/content`, {
    path,
    ref: branch,
    content: `${current}\nAn edit: ${label}.\n`,
    expected_revision: revision,
  });
  return [label, r.status, r.body.action ?? (typeof r.body.commit_sha === 'string' && r.body.commit_sha.startsWith('vc_') ? 'saved' : r.body.code ?? null)];
}

describe('a root in a folder: its config folders take their own write right', () => {
  test('agents, skills and workflows beside config/kortix.yaml need the actions they need beside a root at the top; path_access on holds what off refuses, and agrees on everything else', async () => {
    const answers: Record<'off' | 'on', Answer[]> = { off: [], on: [] };
    for (const flag of ['off', 'on'] as const) {
      const { w, bearers, branch } = await nestedWorkspace(flag === 'on');
      const as = (who: Who) => bearers[who];
      const out = answers[flag];
      out.push(await change(w, as('file'), 'file role edits an agent prompt', [PROMPT]));
      out.push(await editorSave(w, as('file'), branch, 'file role edits an agent prompt in the editor', PROMPT));
      out.push(await change(w, as('file'), 'file role edits a skill file', ['config/skills/triage/SKILL.md']));
      out.push(await change(w, as('file'), 'file role edits a workflow', ['config/workflows/daily.md']));
      out.push(await change(w, as('file'), 'file role writes the top agents folder', ['agents/stray.md']));
      out.push(await change(w, as('agent'), 'agent role edits an agent prompt', [PROMPT]));
      out.push(await change(w, as('skill'), 'skill role edits a skill file', ['config/skills/triage/SKILL.md']));
      out.push(await change(w, as('skill'), 'skill role removes a skill file', [], ['config/skills/triage/notes.md']));
      out.push(await change(w, as('skillAgent'), 'skill and agent role removes a skill file', [], ['config/skills/triage/notes.md']));
    }
    // path_access on (PR4, AD2): the same rights decide; a write the role lacks keeps its read level, so it becomes a
    // suggestion (202 held) instead of a 403. The editor save overlaps the file role's suggestion on the same prompt
    // (409 held_change_overlap). Every other answer equals path_access off: nothing is looser.
    const editor = 'file role edits an agent prompt in the editor';
    expect(answers.on).toEqual(
      answers.off.map(([label, status, result]): Answer =>
        status !== 403 ? [label, status, result] : label === editor ? [label, 409, 'held_change_overlap'] : [label, 202, 'held'],
      ),
    );
    expect(answers.off).toEqual([
      ['file role edits an agent prompt', 403, AGENT],
      ['file role edits an agent prompt in the editor', 403, AGENT],
      ['file role edits a skill file', 403, SKILL],
      ['file role edits a workflow', 200, 'applied'],
      ['file role writes the top agents folder', 403, AGENT],
      ['agent role edits an agent prompt', 200, 'applied'],
      ['skill role edits a skill file', 200, 'applied'],
      ['skill role removes a skill file', 403, AGENT],
      ['skill and agent role removes a skill file', 200, 'applied'],
    ]);
  });
});

describe('manifest_path: every route that writes it refuses a path that breaks the config or loosens a write right', () => {
  const INVALID = 'manifest_path_invalid';
  const ABSOLUTE = 'manifest_path is relative to the repository root: it does not start with "/".';
  const CONTROL = 'manifest_path holds no control character.';
  const IN_FOLDER = (folder: string) => `manifest_path is inside the config folder "${folder}/": put the manifest at the repository root or in a folder that is not a config folder.`;
  /** Each refused value and the one-line reason the 400 names. */
  const REFUSED: Array<[sent: string, reason: string]> = [
    ['/config/kortix.yaml', ABSOLUTE],
    ['config\\kortix.yaml', 'manifest_path separates folders with "/", never "\\".'],
    ['config/\u0000kortix.yaml', CONTROL],
    ['config/\tkortix.yaml', CONTROL],
    ['config\n/kortix.yaml', CONTROL],
    ['config/kortix\u0007.yaml', CONTROL],
    ['config/kortix\u0085.yaml', CONTROL],
    ['../kortix.yaml', 'manifest_path holds no "..".'],
    ['config/../kortix.yaml', 'manifest_path holds no "..".'],
    ['config/', 'manifest_path names a file: it does not end with "/".'],
    ['config//kortix.yaml', 'manifest_path holds no empty or "." segment.'],
    ['config/./kortix.yaml', 'manifest_path holds no empty or "." segment.'],
    ['.', 'manifest_path holds no empty or "." segment.'],
    ['agents/kortix.yaml', IN_FOLDER('agents')],
    ['agents/sub/kortix.yaml', IN_FOLDER('agents')],
    ['skills/kortix.yaml', IN_FOLDER('skills')],
    ['prompts/kortix.yaml', IN_FOLDER('prompts')],
    ['./prompts/kortix.yaml', IN_FOLDER('prompts')],
    ['harnesses/opencode/kortix.yaml', IN_FOLDER('harnesses/opencode')],
    ['.kortix/opencode/kortix.yaml', IN_FOLDER('.kortix/opencode')],
  ];
  /** Each accepted value and what the row then holds: a leading `./` is removed; the file name is free. */
  const ACCEPTED: Array<[sent: string, stored: string]> = [
    ['config/kortix.yaml', 'config/kortix.yaml'],
    ['kortix.toml', 'kortix.toml'],
    ['./config/kortix.yaml', 'config/kortix.yaml'],
    ['harnesses/kortix.yaml', 'harnesses/kortix.yaml'],
    ['agentsmith/kortix.yaml', 'agentsmith/kortix.yaml'],
    ['team.kortix.yml', 'team.kortix.yml'],
  ];

  const storedPath = async (projectId: string) => (await db.select({ manifestPath: projects.manifestPath }).from(projects).where(eq(projects.projectId, projectId)))[0]!.manifestPath;

  test('PATCH /v1/workspaces/:id and /v1/projects/:id: 400 manifest_path_invalid with the reason, the row unchanged; a valid path is stored', async () => {
    const w = await fx.workspace('off');
    const before = await storedPath(w.projectId);
    for (const route of [`/v1/workspaces/${w.projectId}`, `/v1/projects/${w.projectId}`]) {
      for (const [sent, reason] of REFUSED) {
        const r = await call(w, 'PATCH', route, { manifest_path: sent });
        expect([route, sent, r.status, r.body]).toEqual([route, sent, 400, { error: reason, code: INVALID }]);
        expect([route, sent, await storedPath(w.projectId)]).toEqual([route, sent, before]);
      }
    }
    for (const [sent, stored] of ACCEPTED) {
      const r = await call(w, 'PATCH', `/v1/workspaces/${w.projectId}`, { manifest_path: sent });
      expect([sent, r.status]).toEqual([sent, 200]);
      expect([sent, await storedPath(w.projectId)]).toEqual([sent, stored]);
    }
  });

  test('POST /v1/projects and POST /v1/projects/link-repository: 400 before any GitHub call, and no project is created', async () => {
    const w = await fx.workspace('off');
    const outbound: string[] = [];
    const inner = globalThis.fetch;
    // A GitHub call would mean the route went past the check: record it and answer as GitHub does for no repository.
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname.endsWith('github.com')) {
        outbound.push(url.hostname);
        return new Response('{"message":"Not Found"}', { status: 404, headers: { 'content-type': 'application/json' } });
      }
      return inner(input, init);
    }) as typeof fetch;
    try {
      const count = async () => (await db.select({ projectId: projects.projectId }).from(projects)).length;
      const before = await count();
      const created = await call(w, 'POST', '/v1/projects', { repo_url: 'https://github.com/example-org/synthetic-repo', manifest_path: 'prompts/kortix.yaml' });
      const linked = await call(w, 'POST', '/v1/projects/link-repository', { repo_full_name: 'example-org/synthetic-repo', github_token: 'synthetic-token', manifest_path: '/kortix.yaml' });
      expect([created.status, created.body]).toEqual([400, { error: IN_FOLDER('prompts'), code: INVALID }]);
      expect([linked.status, linked.body]).toEqual([400, { error: ABSOLUTE, code: INVALID }]);
      expect(outbound).toEqual([]);
      expect(await count()).toBe(before);
    } finally {
      globalThis.fetch = inner;
    }
  });
});

describe('a change of manifest_path needs every manifest write permission: the new root lands with no review', () => {
  const row = async (projectId: string) => (await db.select({ manifestPath: projects.manifestPath, name: projects.name }).from(projects).where(eq(projects.projectId, projectId)))[0]!;
  const patch = (w: Workspace, token: string, route: string, body: Record<string, unknown>) => call({ ...w, token }, 'PATCH', route.replace(':id', w.projectId), body);
  const ROUTES = ['/v1/workspaces/:id', '/v1/projects/:id'];
  /** The code of the 403 when the caller's project role lacks the action. */
  const DENIED = 'project_role_insufficient';

  test('settings and file write, no agent write: a new path answers 403 naming project.agent.write before any write; the stored path re-sent answers 200; every manifest action moves the root', async () => {
    const { w } = await nestedWorkspace(false);
    const before = await row(w.projectId);
    const settingsFile = await member(w, [SETTINGS, FILE]);
    const allButSecret = await member(w, MANIFEST_WRITE_ACTIONS.filter((action) => action !== 'project.secret.write'));
    const every = await member(w, [FILE, ...MANIFEST_WRITE_ACTIONS]);
    const answers: unknown[] = [];
    for (const route of ROUTES) {
      for (const body of [{ manifest_path: 'kortix.yaml' }, { manifest_path: 'ops/kortix.yaml' }, { name: 'Synthetic rename', manifest_path: 'kortix.yaml' }]) {
        const r = await patch(w, settingsFile, route, body);
        answers.push([route, body, r.status, r.body.code, r.body.action]);
      }
      const r = await patch(w, allButSecret, route, { manifest_path: 'kortix.yaml' });
      answers.push([route, 'all but secret write', r.status, r.body.code, r.body.action]);
    }
    expect(answers).toEqual(
      ROUTES.flatMap((route) => [
        [route, { manifest_path: 'kortix.yaml' }, 403, DENIED, AGENT],
        [route, { manifest_path: 'ops/kortix.yaml' }, 403, DENIED, AGENT],
        [route, { name: 'Synthetic rename', manifest_path: 'kortix.yaml' }, 403, DENIED, AGENT],
        [route, 'all but secret write', 403, DENIED, 'project.secret.write'],
      ]),
    );
    // Nothing was written: no rename commit, no new root.
    expect(await row(w.projectId)).toEqual(before);
    for (const route of ROUTES) {
      for (const sent of [ROOT_PATH, `./${ROOT_PATH}`]) {
        const r = await patch(w, settingsFile, route, { manifest_path: sent });
        expect([route, sent, r.status, r.body.manifest_path]).toEqual([route, sent, 200, ROOT_PATH]);
      }
    }
    expect(await row(w.projectId)).toEqual(before);
    const moved = await patch(w, every, '/v1/workspaces/:id', { manifest_path: 'kortix.yaml' });
    expect([moved.status, moved.body.manifest_path]).toEqual([200, 'kortix.yaml']);
    expect((await row(w.projectId)).manifestPath).toBe('kortix.yaml');
  });

  test('a top-level kortix.yaml planted with file write alone never becomes the root through manifest_path', async () => {
    const { w } = await nestedWorkspace(false);
    const settingsFile = await member(w, [SETTINGS, FILE]);
    // Check 2 asks file write for it: under config/kortix.yaml it is not the compiled manifest, so check 3 never reads it.
    const planted = await call({ ...w, token: settingsFile }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w),
      message: 'synthetic: plant a top-level manifest',
      files: [{ path: 'kortix.yaml', content: ['default_agent: worker', 'imports:', '  - config/agents/', 'connectors:', KORTIX_AGENTS_RULE_ENTRY, ''].join('\n') }],
      removes: [],
    });
    expect([planted.status, planted.body.status]).toEqual([200, 'applied']);
    const switched = await call({ ...w, token: settingsFile }, 'PATCH', `/v1/workspaces/${w.projectId}`, { manifest_path: 'kortix.yaml' });
    expect([switched.status, switched.body.code, switched.body.action]).toEqual([403, DENIED, AGENT]);
    expect((await row(w.projectId)).manifestPath).toBe(ROOT_PATH);
  });
});

describe('a root in a folder with path_access on: /Skills is the skills folder beside it (PR6b with #14151)', () => {
  test('removing the last skill beside config/kortix.yaml takes the skill\'s config grants and keeps the /Skills grant', async () => {
    const { w } = await nestedWorkspace(true);
    await db.execute(sql`
      insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
      select ${w.accountId}, 'user', ${w.owner}, r.role_id, 'project', ${w.projectId}, 'config', p.path, 'manual'
        from kortix.roles r, (values ('/Skills'), ('/Skills/triage')) as p(path)
       where r.account_id is null and r.key = 'folder-writer'`);
    const r = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w),
      message: 'synthetic: the last skill goes',
      files: [{ path: ROOT_PATH, content: ROOT.replace('skills:\n  triage: config/skills/triage\n', '') }],
      removes: ['config/skills/triage/SKILL.md', 'config/skills/triage/notes.md'],
    });
    expect([r.status, r.body.status]).toEqual([200, 'applied']);
    const rows = await db.execute<{ path: string }>(sql`
      select object_id as path from kortix.role_assignments
       where scope_id = ${w.projectId} and object_type = 'config' order by object_id`);
    expect(rows.map((row) => row.path)).toEqual(['/Skills']);
  });
});
