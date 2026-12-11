import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

// Black box: the real `kortix` process against a fake change request API
// (Drive-style Access Plan A6.4, A3.2). `kortix cr ls --suggestions` lists the
// held config changes (suggestions): who suggested, why it waits, the level
// each path needs and the revision. `kortix cr merge <n> --revision <r>`
// accepts a person's suggestion at the revision the reviewer read
// (`expected_revision`), never one the merge fetched; with `path_access` on a
// merge without it is refused (exit 2). A refused accept prints one plain
// sentence. Synthetic ids and emails only.

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT_ID = '5a1e0c0a-0000-4000-8000-0000000c5001';
const TOKEN = 'kortix_pat_synthetic_cr_suggestions';
const SESSION_ID = '5a1e0c0a-0000-4000-8000-0000000c5002';
const PERSON_CR = '5a1e0c0a-0000-4000-8000-0000000c5003';
const SESSION_CR = '5a1e0c0a-0000-4000-8000-0000000c5004';
const GIT_CR = '5a1e0c0a-0000-4000-8000-0000000c5005';
const SESSION_REV_CR = '5a1e0c0a-0000-4000-8000-0000000c5006';
const SESSION_2 = '5a1e0c0a-0000-4000-8000-0000000c5007';
const workspacePath = `/v1/workspaces/${PROJECT_ID}`;

function cr(crId: string, number: number, title: string, fields: Record<string, unknown>) {
  return {
    cr_id: crId,
    account_id: 'a',
    project_id: PROJECT_ID,
    number,
    title,
    description: '',
    base_ref: 'main',
    status: 'open',
    head_commit_sha: null,
    base_commit_sha: null,
    created_by: 'user-1',
    merged_at: null,
    merged_by: null,
    merge_commit_sha: null,
    closed_at: null,
    closed_by: null,
    created_at: '2026-12-11T00:00:00.000Z',
    updated_at: '2026-12-11T00:00:00.000Z',
    metadata: {},
    ...fields,
  };
}

/** A person's suggestion (`held:person`): read on /Agents/scout.yaml, at revision 2. */
const PERSON = cr(PERSON_CR, 12, "Edit scout's prompt", {
  head_ref: 'held:person',
  origin_session_id: null,
  metadata: {
    held_change: {
      base: 'vc_00000000000000000000000001',
      author: { kind: 'person', id: 'user-2', label: 'ana@example.test' },
      reason: 'config_level_insufficient',
      detail: 'You may read /Agents/scout.yaml, not write it: a person with write accepts this change.',
      revision: 2,
      requires: { paths: [{ tree: '/Agents/scout.yaml', need: 'write' }, { tree: '/Agents/worker.yaml', need: 'manage' }], actions: [], agents: ['scout'], skills: [] },
    },
  },
});
/** An agent session's held change (`held:<session_id>`): it may not save alone. */
const SESSION = cr(SESSION_CR, 11, 'Add a nightly trigger', {
  head_ref: `held:${SESSION_ID}`,
  origin_session_id: SESSION_ID,
  metadata: { held_change: { base: 'vc_00000000000000000000000001', author: { kind: 'agent', id: 'sa-1', label: 'worker' }, reason: 'automerge' } },
});
/** An agent session's held change with `path_access` on: a revision too (3: two writes joined it). */
const SESSION_REV = cr(SESSION_REV_CR, 13, 'Widen the scout agent', {
  head_ref: `held:${SESSION_2}`,
  origin_session_id: SESSION_2,
  metadata: { held_change: { base: 'vc_00000000000000000000000001', author: { kind: 'agent', id: 'sa-2', label: 'scout' }, reason: 'config_level_insufficient', detail: 'The agent may read /Agents/worker.yaml, not write it.', revision: 3 } },
});
/** A change request from a git branch: no suggestion. */
const GIT = cr(GIT_CR, 10, 'Fix the README', { head_ref: 'session/abc', origin_session_id: SESSION_ID });

let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let lists: URLSearchParams[];
let merges: Array<{ crId: string; body: Record<string, unknown> }>;
/** The merge route's refusal, when set. */
let mergeRefusal: { status: number; body: Record<string, unknown> } | null;
/** The workspace's flag `path_access`, as `GET /workspaces/:id` answers it. */
let pathAccess: boolean;
let projectReads: number;
/** The diff route drops the patch (`patch_truncated`: over the server's diff limit), when set. */
let truncated: boolean;

function startApi() {
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return Response.json({ error: 'unauthenticated' }, { status: 401 });
      if (req.method === 'GET' && url.pathname === `${workspacePath}/change-requests`) {
        lists.push(url.searchParams);
        const held = url.searchParams.get('held');
        const from = held === 'person' ? [PERSON] : held === 'session' ? [SESSION, SESSION_REV] : held === 'any' ? [PERSON, SESSION] : [PERSON, SESSION, GIT, SESSION_REV];
        const path = url.searchParams.get('path');
        const rows = path ? from.filter((row) => row === PERSON && path === '/Agents') : from;
        return Response.json({ change_requests: rows, next_cursor: null });
      }
      if (req.method === 'GET' && url.pathname === workspacePath) {
        projectReads += 1;
        return Response.json({ project_id: PROJECT_ID, account_id: 'a', name: 'Synthetic', repo_url: 'https://git.example.test/w.git', default_branch: 'main', experimental: { config_volume: true, path_access: pathAccess } });
      }
      const one = url.pathname.match(new RegExp(`^${workspacePath}/change-requests/([0-9a-f-]+)$`));
      if (req.method === 'GET' && one) {
        const row = [PERSON, SESSION, GIT, SESSION_REV].find((x) => x.cr_id === one[1]);
        return row ? Response.json({ change_request: row }) : Response.json({ error: 'not found' }, { status: 404 });
      }
      const diff = url.pathname.match(new RegExp(`^${workspacePath}/change-requests/([0-9a-f-]+)/diff$`));
      if (req.method === 'GET' && diff) {
        // Over the server's diff limit: the files are listed, the patch is ''.
        if (truncated) {
          return Response.json({ files: [{ path: 'agents/scout.yaml', status: 'modified', additions: 900, deletions: 1 }], files_changed: 1, additions: 900, deletions: 1, patch: '', patch_truncated: true });
        }
        return Response.json({
          files: [{ path: 'agents/scout.yaml', status: 'modified', additions: 1, deletions: 1 }],
          files_changed: 1,
          additions: 1,
          deletions: 1,
          patch: '--- a/agents/scout.yaml\n+++ b/agents/scout.yaml\n@@ -1 +1 @@\n-old\n+new\n',
        });
      }
      const merge = url.pathname.match(new RegExp(`^${workspacePath}/change-requests/([0-9a-f-]+)/merge$`));
      if (req.method === 'POST' && merge) {
        const body = (await req.json()) as Record<string, unknown>;
        merges.push({ crId: merge[1]!, body });
        if (mergeRefusal) return Response.json(mergeRefusal.body, { status: mergeRefusal.status });
        // The API's rule for a person's suggestion (at revision 2): another revision, 409; none with path_access on, 400.
        if (merge[1] === PERSON_CR && body.expected_revision !== undefined && body.expected_revision !== 2) {
          return Response.json({ error: 'Change request #12 changed since revision 1: it is at revision 2.', code: 'suggestion_changed', revision: 2 }, { status: 409 });
        }
        if (merge[1] === SESSION_REV_CR && body.expected_revision === undefined && pathAccess) {
          return Response.json({ error: 'Change request #13 is a suggestion at revision 3: name the revision you read.', code: 'expected_revision_required', revision: 3 }, { status: 400 });
        }
        if (merge[1] === PERSON_CR && body.expected_revision === undefined && pathAccess) {
          return Response.json({ error: 'Change request #12 is a suggestion at revision 2: name the revision you read.', code: 'expected_revision_required', revision: 2 }, { status: 400 });
        }
        const row = [PERSON, SESSION, GIT, SESSION_REV].find((x) => x.cr_id === merge[1])!;
        return Response.json({
          change_request: { ...row, status: 'merged' },
          merge: { merge_commit_sha: 'vc_00000000000000000000000002', fast_forward: true, base_sha_before: 'a', base_sha_after: 'b' },
          also_merged: [],
        });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
}

async function runCli(args: string[]) {
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    cwd: tmp,
    env: {
      ...process.env,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      KORTIX_NO_UPDATE_CHECK: '1',
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_CONFIG_FILE: join(tmp, 'cli-config.json'),
      KORTIX_API_URL: `http://127.0.0.1:${server!.port}`,
      KORTIX_TOKEN: TOKEN,
      KORTIX_PROJECT_ID: PROJECT_ID,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

/** The CLI's error lines: stderr without the host notice an env token prints first. */
const errors = (stderr: string) => stderr.split('\n').filter((line) => line.includes('✗')).map((line) => line.trim()).join('\n');

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-cr-suggestions-'));
  writeFileSync(join(tmp, 'cli-config.json'), JSON.stringify({ active: 'cloud', hosts: {} }));
  lists = [];
  merges = [];
  mergeRefusal = null;
  pathAccess = false;
  projectReads = 0;
  truncated = false;
  server = startApi();
});

afterEach(() => {
  server?.stop(true);
  server = null;
  rmSync(tmp, { recursive: true, force: true });
});

describe('kortix cr ls --suggestions', () => {
  test('lists the open suggestions: who suggested, why it waits, and the level each path needs; no git change request', async () => {
    const run = await runCli(['cr', 'ls', '--suggestions']);
    expect(run.code).toBe(0);
    expect(lists.map((q) => [q.get('status'), q.get('held'), q.get('path')])).toEqual([['open', 'any', null]]);
    expect(run.stdout.split('\n').map((line) => line.trimEnd())).toEqual([
      '',
      "  #12  Edit scout's prompt",
      '       From ana@example.test (person)',
      '       Why: You may read /Agents/scout.yaml, not write it: a person with write accepts this change.',
      '       Needs: write on /Agents/scout.yaml, manage on /Agents/worker.yaml',
      '       Revision 2: review it with kortix cr diff 12, which prints the revision to merge',
      '',
      '  #11  Add a nightly trigger',
      '       From worker (agent session)',
      '       Why: The agent may not apply config changes on its own.',
      '',
      "  2 suggestions. Review one with kortix cr diff <n> and accept it with kortix cr merge <n> (one with a revision: add the --revision cr diff prints); reject it with kortix cr close <n>.",
      '',
      '',
    ]);
  });

  test('--from person and --path filter on the API; --json prints the suggestions and next_cursor', async () => {
    const run = await runCli(['cr', 'ls', '--suggestions', '--from', 'person', '--path', 'Agents', '--json']);
    expect(run.code).toBe(0);
    expect(lists.map((q) => [q.get('status'), q.get('held'), q.get('path')])).toEqual([['open', 'person', '/Agents']]);
    const parsed = JSON.parse(run.stdout) as { suggestions: Array<{ change_request: { number: number }; held: { from: string; revision: number } }>; next_cursor: null };
    expect(parsed.suggestions.map((s) => [s.change_request.number, s.held.from, s.held.revision])).toEqual([[12, 'person', 2]]);
    expect(parsed.next_cursor).toBeNull();
  });

  test('--from or --path without --suggestions, --from with another value, --limit over 500: exit 2, no call', async () => {
    const without = await runCli(['cr', 'ls', '--from', 'person']);
    expect([without.code, errors(without.stderr)]).toEqual([2, '✗  --from and --path list suggestions: add --suggestions. Run `kortix cr --help`.']);
    const other = await runCli(['cr', 'ls', '--suggestions', '--from', 'bot']);
    expect([other.code, errors(other.stderr)]).toEqual([2, '✗  --from must be person|session. Run `kortix cr --help`.']);
    const big = await runCli(['cr', 'ls', '--suggestions', '--limit', '501']);
    expect([big.code, errors(big.stderr)]).toEqual([2, '✗  --limit with --suggestions is at most 500. Run `kortix cr --help`.']);
    expect(lists).toEqual([]);
  });

  test("--from session: an agent session's held change with a revision (path_access on) prints it as information too", async () => {
    const run = await runCli(['cr', 'ls', '--suggestions', '--from', 'session']);
    expect(run.code).toBe(0);
    const lines = run.stdout.split('\n').map((line) => line.trimEnd());
    const at = lines.indexOf('  #13  Widen the scout agent');
    expect(lines.slice(at, at + 4)).toEqual([
      '  #13  Widen the scout agent',
      '       From scout (agent session)',
      '       Why: The agent may read /Agents/worker.yaml, not write it.',
      '       Revision 3: review it with kortix cr diff 13, which prints the revision to merge',
    ]);
    expect(lines.filter((line) => line.includes('Revision'))).toHaveLength(1);
  });

  test('plain cr ls is unchanged: no held filter', async () => {
    const run = await runCli(['cr', 'ls', '--json']);
    expect(run.code).toBe(0);
    expect(lists.map((q) => q.get('held'))).toEqual([null]);
  });
});

describe('kortix cr show and cr diff of a suggestion', () => {
  test('cr diff prints the revision it read before the diff, and the merge with it', async () => {
    const run = await runCli(['cr', 'diff', '12', '--no-color']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Revision 2: accept what you read with kortix cr merge 12 --revision 2');
    expect(run.stdout).toContain('+new');
  });

  test("an agent session's held change with a revision: cr diff prints it with the merge; cr show as information", async () => {
    const diff = await runCli(['cr', 'diff', '13', '--no-color']);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toContain('Revision 3: accept what you read with kortix cr merge 13 --revision 3');
    const show = await runCli(['cr', 'show', '13']);
    expect(show.code).toBe(0);
    expect(show.stdout).toContain('Revision 3: review it with kortix cr diff 13, which prints the revision to merge');
    expect(show.stdout).not.toContain('--revision');
  });

  test('a diff the server could not show (patch_truncated, patch empty): the files and the revision, never the merge; it says why and points to the web review; exit 0', async () => {
    truncated = true;
    const run = await runCli(['cr', 'diff', '12', '--no-color']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('agents/scout.yaml');
    expect(run.stdout).not.toContain('accept what you read');
    expect(run.stdout).not.toContain('--revision');
    const line = run.stdout.split('\n').find((l) => l.includes('Revision 2')) ?? '';
    expect(line.trim()).toMatch(/^Revision 2: the file bodies are over the server's diff size limit, so cr diff shows none and names no merge\. Review it in the web app: http\S+\/review\?\S+$/);
  });

  test("cr show prints the revision as information and points to cr diff, never the merge (it shows no held file); a git change request shows none", async () => {
    const run = await runCli(['cr', 'show', '12']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Revision 2: review it with kortix cr diff 12, which prints the revision to merge');
    expect(run.stdout).not.toContain('--revision');
    const git = await runCli(['cr', 'show', '10']);
    expect(git.code).toBe(0);
    expect(git.stdout).not.toContain('Revision');
  });
});

describe('kortix cr merge of a suggestion', () => {
  test("--revision 2, the revision the reviewer read: sent as expected_revision; merged", async () => {
    pathAccess = true;
    const run = await runCli(['cr', 'merge', '12', '--revision', '2']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Merged CR #12');
    expect(merges).toEqual([{ crId: PERSON_CR, body: { expected_revision: 2 } }]);
  });

  test('a suggestion appended after review: --revision 1 (the old one) is refused, suggestion_changed, exit 1, nothing merged', async () => {
    pathAccess = true;
    const run = await runCli(['cr', 'merge', '12', '--revision', '1']);
    expect(run.code).toBe(1);
    expect(errors(run.stderr)).toBe('✗  #12 changed since you read it (now revision 2): review it again with kortix cr diff 12, then merge it with the revision it prints.');
    expect(merges).toEqual([{ crId: PERSON_CR, body: { expected_revision: 1 } }]);
    expect(run.stdout).not.toContain('Merged');
  });

  test("path_access on, a person's suggestion, no --revision: exit 2, one sentence, no merge sent (never a revision the merge fetched)", async () => {
    pathAccess = true;
    const run = await runCli(['cr', 'merge', '12']);
    expect(run.code).toBe(2);
    expect(errors(run.stderr)).toBe('✗  Merge #12 with the revision you reviewed: review it with kortix cr diff 12, which prints the revision, then run kortix cr merge 12 --revision <revision>.');
    expect(merges).toEqual([]);
  });

  test("path_access off, no --revision: the merge sends no revision, as before", async () => {
    const run = await runCli(['cr', 'merge', '12']);
    expect(run.code).toBe(0);
    expect(merges).toEqual([{ crId: PERSON_CR, body: {} }]);
  });

  test("the API's 400 expected_revision_required: exit 2, the same sentence", async () => {
    mergeRefusal = { status: 400, body: { error: 'Change request #12 is a suggestion at revision 2.', code: 'expected_revision_required', revision: 2 } };
    const run = await runCli(['cr', 'merge', '12']);
    expect(run.code).toBe(2);
    expect(errors(run.stderr)).toBe('✗  Merge #12 with the revision you reviewed: review it with kortix cr diff 12, which prints the revision, then run kortix cr merge 12 --revision <revision>.');
  });

  test('--revision on a change request with no revision, or a revision that is no number: exit 2, no merge', async () => {
    const git = await runCli(['cr', 'merge', '10', '--revision', '1']);
    expect([git.code, errors(git.stderr)]).toEqual([2, '✗  #10 has no revision: merge it without --revision. Run `kortix cr --help`.']);
    const bad = await runCli(['cr', 'merge', '12', '--revision', 'two']);
    expect([bad.code, errors(bad.stderr)]).toEqual([2, '✗  --revision takes the revision number kortix cr diff prints. Run `kortix cr --help`.']);
    expect(merges).toEqual([]);
  });

  test("an agent session's held change with a revision (path_access on): no --revision, exit 2, nothing sent; --revision 3 is sent", async () => {
    pathAccess = true;
    const none = await runCli(['cr', 'merge', '13']);
    expect([none.code, errors(none.stderr)]).toEqual([2, '✗  Merge #13 with the revision you reviewed: review it with kortix cr diff 13, which prints the revision, then run kortix cr merge 13 --revision <revision>.']);
    expect(merges).toEqual([]);
    const named = await runCli(['cr', 'merge', '13', '--revision', '3']);
    expect(named.code).toBe(0);
    expect(merges).toEqual([{ crId: SESSION_REV_CR, body: { expected_revision: 3 } }]);
  });

  test("an agent session's held change with no revision (path_access off) and a git change request send no revision", async () => {
    expect((await runCli(['cr', 'merge', SESSION_CR])).code).toBe(0);
    expect((await runCli(['cr', 'merge', GIT_CR, '-m', 'ship it'])).code).toBe(0);
    expect(merges).toEqual([
      { crId: SESSION_CR, body: {} },
      { crId: GIT_CR, body: { message: 'ship it' } },
    ]);
  });

  const refusals: Array<[string, number, Record<string, unknown>, string]> = [
    [
      'config_level_insufficient',
      403,
      { action: 'project.agent.write', error: 'Accepting this suggestion needs write on /Agents/scout.yaml; the merging person has read there.' },
      'You may not accept #12: it needs write on every path it changes. Accepting this suggestion needs write on /Agents/scout.yaml; the merging person has read there.',
    ],
    [
      'removal_needs_manage',
      403,
      { action: 'project.agent.write', error: 'Removing /Agents/scout.yaml needs manage: others are shared it.' },
      'You may not accept #12: it removes what others are shared, which needs manage there. Removing /Agents/scout.yaml needs manage: others are shared it.',
    ],
    [
      'skill_not_readable',
      403,
      { action: 'project.file.read', error: 'Accepting this suggestion needs read on /Skills/vault; the merging person has none there. It adds that skill to an agent.' },
      'You may not accept #12: it adds a skill you do not read to an agent. Accepting this suggestion needs read on /Skills/vault; the merging person has none there. It adds that skill to an agent.',
    ],
    ['suggestion_changed', 409, { revision: 3, error: 'Change request #12 changed since revision 2.' }, '#12 changed since you read it (now revision 3): review it again with kortix cr diff 12, then merge it with the revision it prints.'],
    ['CR_HELD_NEEDS_PERSON', 403, { error: "Change request #12 holds a person's suggestion. A person accepts it." }, 'Only a person accepts #12: a session, a service account or a key never does.'],
  ];
  for (const [code, httpStatus, body, line] of refusals) {
    test(`a refused accept (${httpStatus} ${code}): one plain sentence, exit 1, never a merge line`, async () => {
      mergeRefusal = { status: httpStatus, body: { message: body.error, status: httpStatus, code, ...body } };
      const run = await runCli(['cr', 'merge', '12']);
      expect(run.code).toBe(1);
      expect(errors(run.stderr)).toBe(`✗  ${line}`);
      expect(run.stdout).not.toContain('Merged');
    });
  }
});
