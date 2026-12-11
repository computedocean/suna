import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

// Black box: the real `kortix` process against a fake API of the config
// version routes (Config Volume Plan P4.7). The fake keeps the config volume's
// versions in memory; `config_conflict` is the server's rule: a change whose
// path another version changed since its base is refused. Synthetic ids only.

const CLI_ENTRY = join(resolve(import.meta.dir, '..', '..'), 'src', 'index.ts');
const PROJECT_ID = '5a1e0c0a-0000-4000-8000-00000000c0f1';
const ACCOUNT_ID = '5a1e0c0c-0000-4000-8000-00000000c0f2';
const SESSION_ID = '5a1e0c0b-0000-4000-8000-00000000c0f3';
const TOKEN = 'kortix_pat_synthetic_config_cli';
const V = (n: number) => `vc_${String(n).padStart(26, '0')}`;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

type Files = Record<string, string>;
let tmp: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let versions: Array<{ id: string; files: Files; message: string }>;
let mode: 'volume' | 'git' | 'held';
let posted: Array<{ path: string; body: Record<string, unknown> }>;
/** Every request the fake API answered: `METHOD /path`. */
let requests: string[];
let patch: string;
/** What `GET /v1/workspaces/:id` answers (the clone of a git-mode pull reads it); null answers 404. */
let workspaceSummary: Record<string, unknown> | null;
/** Fields the created change request carries besides the ones echoed from the request (`status: 'merged'`, `auto_merge`). */
let crFields: Record<string, unknown>;
/** A refusal `POST /change-requests` answers instead of creating the request. */
let crRefusal: { status: number; body: Record<string, unknown> } | null;
/** Paths the caller may not read now (`path_access` on, Config Volume A4.3): every version's detail and the raw route hide them, as the API does. */
let hidden: Set<string>;
/** Why a held push waits (`reason` of the held answer); none when null. */
let heldReason: { code: string; text: string } | null;

const head = () => versions.at(-1)!;
const workspacePath = `/v1/workspaces/${PROJECT_ID}`;

function changedBetween(from: string, to: string): Set<string> {
  const a = versions.find((v) => v.id === from)!.files;
  const b = versions.find((v) => v.id === to)!.files;
  return new Set([...Object.keys(a), ...Object.keys(b)].filter((path) => a[path] !== b[path]));
}

function save(files: Files, message: string) {
  versions.push({ id: V(versions.length + 1), files, message });
  return head();
}

function entry(v: { id: string; message: string }) {
  return { id: v.id, parent_id: null, author: { kind: 'person', id: 'user-1', label: 'Ada' }, message: v.message, created_at: '2026-12-06T00:00:00.000Z', paths: [] };
}

function startApi() {
  posted = [];
  requests = [];
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return Response.json({ error: 'unauthenticated' }, { status: 401 });
      if (url.pathname === '/v1/me') {
        return Response.json({ user_id: 'user-1', email: 'owner@example.test', token_context: { auth_type: 'pat', project_id: PROJECT_ID }, accounts: [{ account_id: ACCOUNT_ID, slug: 's', name: 'Synthetic', role: 'owner' }] });
      }
      const off = () => Response.json({ status: 'refused', http_status: 409, code: 'config_volume_off', error: 'This workspace keeps its config in git.' }, { status: 409 });
      if (req.method === 'GET' && url.pathname === workspacePath) {
        return workspaceSummary ? Response.json(workspaceSummary) : Response.json({ error: 'not found' }, { status: 404 });
      }
      if (req.method === 'GET' && url.pathname === `${workspacePath}/config/versions`) {
        if (mode === 'git') return off();
        const limit = Number(url.searchParams.get('limit') ?? 20);
        return Response.json({ versions: [...versions].reverse().slice(0, limit).map(entry), next_cursor: null, head: head().id });
      }
      const detail = url.pathname.match(new RegExp(`^${workspacePath}/config/versions/(vc_\\w+)$`));
      if (req.method === 'GET' && detail) {
        const v = versions.find((x) => x.id === detail[1]);
        if (!v) return Response.json({ status: 'refused', http_status: 404, code: 'config_version_not_found', error: 'no' }, { status: 404 });
        const files = Object.entries(v.files)
          .filter(([path]) => !hidden.has(path))
          .map(([path, text]) => ({ path, sha256: sha(text), size: text.length, mode: 0o644 }));
        return Response.json({ version: entry(v), files, files_truncated: false, diff: [{ path: 'kortix.yaml', status: 'changed', patch, patch_omitted: null }] });
      }
      if (req.method === 'GET' && url.pathname === `${workspacePath}/files/raw`) {
        const v = versions.find((x) => x.id === url.searchParams.get('ref'));
        const rawPath = url.searchParams.get('path') ?? '';
        const text = hidden.has(rawPath) ? undefined : v?.files[rawPath];
        return text === undefined ? Response.json({ error: 'File not found' }, { status: 404 }) : new Response(text);
      }
      if (req.method === 'POST' && url.pathname === `${workspacePath}/config/changes`) {
        const body = (await req.json()) as { files: Array<{ path: string; content: string }>; removes: string[]; base: string; message: string };
        posted.push({ path: url.pathname, body });
        if (mode === 'held') {
          return Response.json(
            { status: 'held', held: true, change_request: { cr_id: 'cr-1', number: 9, url: 'https://kortix.example.test/review?id=cr-1' }, ...(heldReason ? { reason: heldReason } : {}), message: 'Nothing was saved yet: a person must merge change request #9.' },
            { status: 202 },
          );
        }
        const moved = changedBetween(body.base, head().id);
        const conflicts = [...body.files.map((f) => f.path), ...body.removes].filter((path) => moved.has(path)).sort();
        if (conflicts.length) return Response.json({ status: 'refused', http_status: 409, code: 'config_conflict', error: 'Changed since base', files: conflicts }, { status: 409 });
        const files: Files = { ...head().files };
        for (const f of body.files) files[f.path] = f.content;
        for (const path of body.removes) delete files[path];
        const v = save(files, body.message);
        return Response.json({ status: 'applied', version: { id: v.id, author: entry(v).author, message: v.message, created_at: entry(v).created_at }, noop: false });
      }
      if (req.method === 'POST' && url.pathname === `${workspacePath}/config/restore`) {
        const body = (await req.json()) as { version: string; paths?: string[] };
        posted.push({ path: url.pathname, body });
        if (body.version === 'vc_refused') {
          // A refusal that quotes a member-written path, escape sequences included.
          const text = 'Cannot restore agents/\x1b]0;a title\x07w.md: it changed \x1b[2Jsince';
          return Response.json({ status: 'refused', http_status: 409, code: 'config_path_invalid', error: text, message: text, files: ['agents/\x1b[31mw.md'] }, { status: 409 });
        }
        const from = versions.find((x) => x.id === body.version)!.files;
        const files: Files = { ...head().files };
        for (const path of body.paths ?? Object.keys(from)) files[path] = from[path]!;
        const v = save(files, `Restore ${body.paths?.length ?? 'every'} path(s) to ${body.version}`);
        return Response.json({ status: 'applied', version: { id: v.id }, noop: false });
      }
      if (req.method === 'POST' && url.pathname === `${workspacePath}/change-requests`) {
        const body = (await req.json()) as Record<string, unknown>;
        posted.push({ path: url.pathname, body });
        if (crRefusal) return Response.json(crRefusal.body, { status: crRefusal.status });
        return Response.json(
          { cr_id: 'cr-2', number: 12, title: body.title, status: 'open', head_ref: body.head_ref, base_ref: 'main', auto_merge: null, ...crFields },
          { status: 201 },
        );
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });
}

async function runCli(args: string[], cwd = tmp, extraEnv: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    KORTIX_NO_UPDATE_CHECK: '1',
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_CONFIG_FILE: join(tmp, 'cli-config.json'),
    KORTIX_API_URL: `http://127.0.0.1:${server!.port}`,
    KORTIX_TOKEN: TOKEN,
    KORTIX_PROJECT_ID: PROJECT_ID,
    KORTIX_SESSION_ID: SESSION_ID,
    GIT_AUTHOR_NAME: 'Synthetic',
    GIT_AUTHOR_EMAIL: 'synthetic@example.test',
    GIT_COMMITTER_NAME: 'Synthetic',
    GIT_COMMITTER_EMAIL: 'synthetic@example.test',
    ...extraEnv,
  };
  // An undefined value unsets the variable.
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const proc = Bun.spawn({
    cmd: [process.execPath, CLI_ENTRY, ...args],
    cwd,
    env: env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

const at = (...parts: string[]) => join(tmp, 'cfg', ...parts);
const read = (...parts: string[]) => readFileSync(at(...parts), 'utf8');
const state = () => JSON.parse(readFileSync(at('.kortix', 'config-state.json'), 'utf8')) as { version: string; files: Record<string, string> };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kortix-config-cli-'));
  writeFileSync(join(tmp, 'cli-config.json'), JSON.stringify({ active: 'cloud', hosts: {} }));
  versions = [{ id: V(1), files: { 'kortix.yaml': 'a: 1\n', 'agents/w.md': 'W1\n', 'prompts/old.md': 'old\n' }, message: 'Import' }];
  mode = 'volume';
  patch = '-a\n+b\n';
  workspaceSummary = null;
  crFields = {};
  crRefusal = null;
  hidden = new Set();
  heldReason = null;
  server = startApi();
});
afterEach(() => {
  server?.stop(true);
  server = null;
  rmSync(tmp, { recursive: true, force: true });
});

describe('kortix config on a config volume', () => {
  test('pull writes the head and its state; push sends only what changed, on the version pulled; a second push sends nothing', async () => {
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    expect([read('kortix.yaml'), read('agents', 'w.md'), read('prompts', 'old.md')]).toEqual(['a: 1\n', 'W1\n', 'old\n']);
    expect(state()).toEqual({ workspace_id: PROJECT_ID, version: V(1), files: { 'agents/w.md': sha('W1\n'), 'kortix.yaml': sha('a: 1\n'), 'prompts/old.md': sha('old\n') } } as never);

    writeFileSync(at('agents', 'w.md'), 'W2\n');
    mkdirSync(at('skills', 'notes'), { recursive: true });
    writeFileSync(at('skills', 'notes', 'SKILL.md'), 'notes\n');
    unlinkSync(at('prompts', 'old.md'));
    const pushed = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: three edits']);
    expect(pushed.code).toBe(0);
    expect(pushed.stdout).toContain(`Saved version ${V(2)}`);
    expect(posted).toEqual([
      {
        path: `${workspacePath}/config/changes`,
        body: { files: [{ path: 'agents/w.md', content: 'W2\n' }, { path: 'skills/notes/SKILL.md', content: 'notes\n' }], removes: ['prompts/old.md'], base: V(1), message: 'synthetic: three edits' },
      },
    ]);
    expect(head().files).toEqual({ 'kortix.yaml': 'a: 1\n', 'agents/w.md': 'W2\n', 'skills/notes/SKILL.md': 'notes\n' });
    expect(state().version).toBe(V(2));

    const again = await runCli(['config', 'push', 'cfg']);
    expect([again.code, again.stdout]).toEqual([0, `Nothing to push: the files equal version ${V(2)}.\n`]);
    expect(posted).toHaveLength(1);
  });

  test('a file both changed: push exits 1, keeps yours as .mine, writes the server\'s, refreshes an unchanged file that moved; after the merge, push saves', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    // Another writer changes agents/w.md and kortix.yaml on the server.
    save({ ...head().files, 'agents/w.md': 'W-server\n', 'kortix.yaml': 'a: 2\n' }, 'another writer');
    writeFileSync(at('agents', 'w.md'), 'W-mine\n');

    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toContain(`changed on the server since version ${V(1)}: agents/w.md`);
    expect([read('agents', 'w.md.mine'), read('agents', 'w.md'), read('kortix.yaml')]).toEqual(['W-mine\n', 'W-server\n', 'a: 2\n']);
    expect(state().version).toBe(V(2));
    expect(head().id).toBe(V(2));

    writeFileSync(at('agents', 'w.md'), 'W-merged\n');
    unlinkSync(at('agents', 'w.md.mine'));
    const merged = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: merged']);
    expect(merged.code).toBe(0);
    expect(posted.at(-1)!.body).toEqual({ files: [{ path: 'agents/w.md', content: 'W-merged\n' }], removes: [], base: V(2), message: 'synthetic: merged' });
    expect(head().files['agents/w.md']).toBe('W-merged\n');
  });

  test('an agent\'s change that waits for a person: exit 3, the change request printed, the local state unchanged', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    mode = 'held';
    writeFileSync(at('agents', 'w.md'), 'W2\n');
    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(3);
    expect(`${pushed.stdout}${pushed.stderr}`).toContain('#9');
    expect(state().version).toBe(V(1));
  });

  test('a path you may no longer read (path_access): pull keeps your file, never counts it removed, names it; push sends nothing for it', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    // Someone else edits kortix.yaml; the caller loses read on agents/w.md.
    save({ ...head().files, 'kortix.yaml': 'a: 2\n' }, 'another writer');
    hidden = new Set(['agents/w.md']);
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain(`Pulled version ${V(2)}: 1 written, 0 removed, 0 of your edits kept.`);
    expect(pulled.stderr).toContain('Not in the config you may read now, so left here as it was: agents/w.md');
    expect([read('kortix.yaml'), read('agents', 'w.md')]).toEqual(['a: 2\n', 'W1\n']);
    expect(state().files['agents/w.md']).toBe(sha('W1\n'));

    writeFileSync(at('kortix.yaml'), 'a: 3\n');
    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(0);
    expect(posted.at(-1)!.body).toMatchObject({ files: [{ path: 'kortix.yaml', content: 'a: 3\n' }], removes: [], base: V(2) });
    // The hidden file is still on the server, untouched.
    expect(head().files['agents/w.md']).toBe('W1\n');
  });

  test('a file removed on the server is still removed by pull, and counted', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    const { 'prompts/old.md': _gone, ...rest } = head().files;
    save(rest, 'remove old');
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain(`Pulled version ${V(2)}: 0 written, 1 removed, 0 of your edits kept.`);
    expect(pulled.stderr).not.toContain('Not in the config you may read now');
    expect(existsSync(at('prompts', 'old.md'))).toBe(false);
  });

  test('a push held whole as a suggestion (a read-only path, a removal from write): exit 3, why it waits, the change request', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    mode = 'held';
    heldReason = { code: 'removal_needs_manage', text: 'Removing agents/w.md needs manage: a person with manage accepts this change.' };
    writeFileSync(at('kortix.yaml'), 'a: 9\n');
    unlinkSync(at('agents', 'w.md'));
    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(3);
    expect(pushed.stdout).toContain('Nothing was saved yet. A person must merge change request #9 to apply this change.');
    expect(pushed.stdout).toContain(`Why: ${heldReason.text}`);
    // Held whole: one request with both paths, and the local state stays on the version pulled.
    expect(posted.at(-1)!.body).toMatchObject({ files: [{ path: 'kortix.yaml' }], removes: ['agents/w.md'] });
    expect(state().version).toBe(V(1));
  });

  test('status lists local edits with no network; restore saves a version and log lists it', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    writeFileSync(at('kortix.yaml'), 'a: 9\n');
    const listed = await runCli(['config', 'status', 'cfg']);
    expect([listed.code, listed.stdout]).toEqual([0, `Pulled at version ${V(1)}.\n  changed  kortix.yaml\n`]);

    save({ ...head().files, 'agents/w.md': 'W2\n' }, 'edit w');
    const restored = await runCli(['config', 'restore', V(1), 'agents/w.md', '-m', 'back']);
    expect(restored.code).toBe(0);
    expect(posted.at(-1)).toEqual({ path: `${workspacePath}/config/restore`, body: { version: V(1), paths: ['agents/w.md'], message: 'back' } });
    expect(head().files['agents/w.md']).toBe('W1\n');
    const log = await runCli(['config', 'log', '-n', '2']);
    expect(log.code).toBe(0);
    expect(log.stdout.split('\n')[0]).toStartWith(`${V(3)} (head)`);
  });

  test('push skips a .git folder at any depth and the CLI\'s own files, and keeps the config\'s .kortix/ files', async () => {
    save({ ...head().files, '.kortix/opencode/agents/old.md': 'legacy\n' }, 'a legacy agent');
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    expect(read('.kortix', 'opencode', 'agents', 'old.md')).toBe('legacy\n');
    mkdirSync(at('skills', 'vendored', '.git'), { recursive: true });
    writeFileSync(at('skills', 'vendored', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(at('skills', 'vendored', 'SKILL.md'), 'vendored\n');
    writeFileSync(at('.kortix', 'link.json'), '{}\n');

    const pushed = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: vendored skill']);
    expect(pushed.code).toBe(0);
    expect(posted.at(-1)!.body).toEqual({ files: [{ path: 'skills/vendored/SKILL.md', content: 'vendored\n' }], removes: [], base: V(2), message: 'synthetic: vendored skill' });
    expect(head().files['.kortix/opencode/agents/old.md']).toBe('legacy\n');
  });

  test('pull writes no server path the CLI refuses (.git and its aliases, .., its own files, .mine), names them, and keeps them out of the state', async () => {
    const hostile = ['.git/hooks/post-checkout', '.GIT. /config', 'skills/git~1/config', '../escape.txt', '.kortix/config-state.json', 'agents/w.md.mine'];
    save({ ...head().files, ...Object.fromEntries(hostile.map((path) => [path, 'hostile\n'])) }, 'hostile paths');
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    for (const path of hostile) expect(pulled.stderr).toContain(path);
    expect([existsSync(at('.git')), existsSync(at('.GIT. ')), existsSync(at('skills', 'git~1')), existsSync(join(tmp, 'escape.txt')), existsSync(at('agents', 'w.md.mine'))]).toEqual([false, false, false, false, false]);
    expect(state().version).toBe(V(2));
    expect(Object.keys(state().files).sort()).toEqual(['agents/w.md', 'kortix.yaml', 'prompts/old.md']);
    const again = await runCli(['config', 'push', 'cfg']);
    expect([again.code, again.stdout]).toEqual([0, `Nothing to push: the files equal version ${V(2)}.\n`]);
  });

  test('pull never writes through a symbolic link in the folder', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    const outside = join(tmp, 'outside');
    mkdirSync(outside);
    rmSync(at('agents'), { recursive: true });
    symlinkSync(outside, at('agents'));
    save({ ...head().files, 'agents/w.md': 'W2\n' }, 'another writer');
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    expect(pulled.stderr).toContain('agents/w.md');
    expect(existsSync(join(outside, 'w.md'))).toBe(false);
    expect(state().files['agents/w.md']).toBeUndefined();
  });

  test('a first pull writes only into an empty folder: a folder with files is left as it is', async () => {
    mkdirSync(at('agents'), { recursive: true });
    writeFileSync(at('agents', 'w.md'), 'a teammate\'s file\n');
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(1);
    expect(pulled.stderr).toContain('is not empty');
    expect(read('agents', 'w.md')).toBe('a teammate\'s file\n');
    expect(existsSync(at('.kortix', 'config-state.json'))).toBe(false);
  });

  test('under .kortix/ only .kortix/opencode/ is written; HFS+ and NTFS short-name spellings are skipped', async () => {
    const hostile = ['.kortix/li\u200cnk.json', '.KORTI~1/link.json', '.kortix/settings.json', 'agents/x.mi\u200cne', 'skills/GIT~1/config'];
    save({ ...head().files, '.kortix/opencode/agents/old.md': 'legacy\n', ...Object.fromEntries(hostile.map((path) => [path, 'hostile\n'])) }, 'aliases');
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    for (const path of hostile) expect(pulled.stderr).toContain(path);
    expect(read('.kortix', 'opencode', 'agents', 'old.md')).toBe('legacy\n');
    expect(hostile.map((path) => existsSync(at(...path.split('/'))))).toEqual(hostile.map(() => false));
    expect(existsSync(at('.kortix', 'link.json'))).toBe(false);
  });

  test('pull skips the CLI\'s own files and .mine names in any letter case', async () => {
    const hostile = ['.KORTIX/link.json', '.Kortix/Config-State.json', 'agents/w.md.MINE'];
    save({ ...head().files, ...Object.fromEntries(hostile.map((path) => [path, 'hostile\n'])) }, 'hostile names');
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    for (const path of hostile) expect(pulled.stderr).toContain(path);
    expect([existsSync(at('.KORTIX', 'link.json')), existsSync(at('agents', 'w.md.MINE'))]).toEqual([false, false]);
    expect(state().version).toBe(V(2));
  });

  test('an error line that names a local path prints it terminal-safe', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    writeFileSync(at('agents', 'evil\x1b[2Jname.md'), new Uint8Array([0xff, 0xfe, 0x00]));
    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toContain('is not UTF-8 text');
    expect(pushed.stderr).not.toContain('\x1b');
  });

  test('a conflict never writes the .mine copy through a link, a dangling one included', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    save({ ...head().files, 'agents/w.md': 'W-server\n' }, 'another writer');
    writeFileSync(at('agents', 'w.md'), 'W-mine\n');
    const outside = join(tmp, 'outside-mine');
    symlinkSync(outside, at('agents', 'w.md.mine'));
    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(1);
    expect(pushed.stderr).toContain('symbolic link');
    expect(existsSync(outside)).toBe(false);
  });

  test('pull skips a name Windows reads as another file: a trailing dot or space, a colon, a device name, a control character', async () => {
    const hostile = ['.kortix/link.json.', 'agents/x.md ', 'agents/a:b.md', 'agents/con.md', 'agents/NUL.txt', 'agents/\x1b[2Jx.md'];
    save({ ...head().files, ...Object.fromEntries(hostile.map((path) => [path, 'hostile\n'])) }, 'windows names');
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    for (const path of hostile.slice(0, 5)) expect(pulled.stderr).toContain(path);
    // The escape sequence leaves a mark in the name: agents/?x.md.
    expect(pulled.stderr).toContain('agents/?x.md');
    expect(pulled.stderr).not.toContain('\x1b');
    expect(hostile.map((path) => existsSync(at(...path.split('/'))))).toEqual(hostile.map(() => false));
    expect(Object.keys(state().files).sort()).toEqual(['agents/w.md', 'kortix.yaml', 'prompts/old.md']);
  });

  test('status prints a new file whose name holds a line break on one line', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    writeFileSync(at('x\n  removed  kortix.yaml'), 'x\n');
    const listed = await runCli(['config', 'status', 'cfg']);
    expect(listed.code).toBe(0);
    expect(listed.stdout.split('\n').filter((line) => line === '  removed  kortix.yaml')).toEqual([]);
    expect(listed.stdout).toContain('x?  removed  kortix.yaml');
  });

  test('status prints the pulled version terminal-safe, even from an edited state file', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    const edited = { ...state(), version: 'vc_\x1b]0;a title\x07evil' };
    writeFileSync(at('.kortix', 'config-state.json'), JSON.stringify(edited));
    const listed = await runCli(['config', 'status', 'cfg']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain('Pulled at version vc_');
    expect(listed.stdout).not.toContain('\x1b');
  });

  test('the default-workspace notice prints the workspace name terminal-safe', async () => {
    workspaceSummary = { project_id: PROJECT_ID, account_id: ACCOUNT_ID, name: 'synthetic \x1b]0;a title\x07workspace', repo_url: '', default_branch: 'main', manifest_path: 'kortix.yaml', status: 'active', metadata: {} };
    const log = await runCli(['config', 'log', '-n', '1'], tmp, { KORTIX_PROJECT_ID: undefined, KORTIX_WORKSPACE_ID: undefined });
    expect(log.code).toBe(0);
    expect(log.stderr).toContain('Default workspace: synthetic');
    expect(`${log.stdout}${log.stderr}`).not.toContain('\x1b');
  });

  test('a refusal prints the API text with no terminal escape sequence', async () => {
    const restored = await runCli(['config', 'restore', 'vc_refused', 'agents/w.md']);
    expect(restored.code).toBe(1);
    expect(restored.stderr).toContain('Cannot restore agents/');
    expect(restored.stderr).not.toContain('\x1b');
  });

  test('diff and log print the server\'s text with no terminal escape sequence', async () => {
    save({ ...head().files, 'kortix.yaml': 'a: 2\n' }, 'synthetic\x1b]0;a title\x07 edit\x1b[2J');
    patch = '-a: 1\n+a: 2\x1b[31m\x1b]8;;https://example.test\x07link\x1b]8;;\x07\n';
    const diff = await runCli(['config', 'diff', V(2)]);
    expect(diff.code).toBe(0);
    // Each sequence leaves a mark, so a reader sees that the text held one.
    expect(diff.stdout).toContain('+a: 2??link?');
    expect(diff.stdout).not.toContain('\x1b');
    const log = await runCli(['config', 'log', '-n', '1']);
    expect(log.code).toBe(0);
    expect(log.stdout).toContain('synthetic? edit?');
    expect(log.stdout).not.toContain('\x1b');
  });
});

describe('a pulled folder: the target is --workspace or this machine\'s record of the pull, never a file in the folder', () => {
  const OTHER = '5a1e0c0a-0000-4000-8000-00000000c0f9';
  const noRecord = (dir: string, sub: string) =>
    `${dir} holds the config of workspace ${PROJECT_ID}, but kortix config pull did not write it on this machine: run kortix config ${sub} --workspace <id> to choose the workspace. Nothing was sent.`;

  test('pull records the folder beside the CLI config (its real path → the workspace), never in the folder; push then needs no --workspace and no workspace in the environment', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    const record = JSON.parse(readFileSync(join(tmp, 'config-folders.json'), 'utf8')) as { folders: Record<string, { workspace_id: string }> };
    expect(record.folders[realpathSync(at())]?.workspace_id).toBe(PROJECT_ID);
    expect(readdirSync(at('.kortix'))).toEqual(['config-state.json']);
    writeFileSync(at('agents', 'w.md'), 'W2\n');
    const pushed = await runCli(['config', 'push', 'cfg'], tmp, { KORTIX_PROJECT_ID: undefined, KORTIX_WORKSPACE_ID: undefined });
    expect(pushed.code, pushed.stderr).toBe(0);
    expect(posted.map((p) => p.path)).toEqual([`${workspacePath}/config/changes`]);
  });

  test('a copy of a pulled folder (a zip, a shared drive: no record on this machine): push and pull without --workspace exit 1 naming --workspace, no request, though the environment names the same workspace', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    cpSync(at(), join(tmp, 'handed'), { recursive: true });
    writeFileSync(join(tmp, 'handed', 'agents', 'w.md'), 'W2\n');
    requests = [];
    const pushed = await runCli(['config', 'push', 'handed']);
    expect([pushed.code, pushed.stderr.trim()]).toEqual([1, `✗  ${noRecord('handed', 'push')}`]);
    const pulled = await runCli(['config', 'pull', 'handed']);
    expect([pulled.code, pulled.stderr.trim()]).toEqual([1, `✗  ${noRecord('handed', 'pull')}`]);
    expect(requests).toEqual([]);
    // Named explicitly, it saves.
    const named = await runCli(['config', 'push', 'handed', '--workspace', PROJECT_ID]);
    expect(named.code, named.stderr).toBe(0);
    expect(posted).toHaveLength(1);
  });

  test("--workspace naming another workspace than the folder's state: exit 1 naming both and --workspace, no request", async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    writeFileSync(at('agents', 'w.md'), 'W2\n');
    requests = [];
    const r = await runCli(['config', 'push', 'cfg', '--workspace', OTHER]);
    expect([r.code, r.stderr.trim()]).toEqual([
      1,
      `✗  cfg holds the config of workspace ${PROJECT_ID}, not of ${OTHER}, the workspace push targets: run kortix config push --workspace ${PROJECT_ID} to push it there.`,
    ]);
    expect(requests).toEqual([]);
  });

  test('a .kortix/link.json in the folder naming another workspace than the record: exit 1 naming both, no request; run inside the folder, the same', async () => {
    expect((await runCli(['config', 'pull', 'cfg'])).code).toBe(0);
    writeFileSync(at('.kortix', 'link.json'), JSON.stringify({ project_id: OTHER, account_id: ACCOUNT_ID, linked_at: '2026-12-11T00:00:00.000Z' }));
    writeFileSync(at('agents', 'w.md'), 'W2\n');
    requests = [];
    const line = (dir: string) => `✗  ${dir} is linked to workspace ${OTHER} (.kortix/link.json), not to ${PROJECT_ID}, the workspace push targets: run kortix config push --workspace ${OTHER} to push it there.`;
    const r = await runCli(['config', 'push', 'cfg']);
    expect([r.code, r.stderr.trim()]).toEqual([1, line('cfg')]);
    const inside = await runCli(['config', 'push'], at());
    expect([inside.code, inside.stderr.trim()]).toEqual([1, line('.')]);
    expect(requests).toEqual([]);
  });
});

describe('kortix config on a workspace whose config is in git', () => {
  test('push commits every change, pushes the session branch and opens a change request', async () => {
    mode = 'git';
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    const seed = join(tmp, 'seed');
    execFileSync('git', ['clone', bare, seed]);
    writeFileSync(join(seed, 'kortix.yaml'), 'a: 1\n');
    execFileSync('git', ['-C', seed, '-c', 'user.name=S', '-c', 'user.email=s@example.test', 'add', '-A']);
    execFileSync('git', ['-C', seed, '-c', 'user.name=S', '-c', 'user.email=s@example.test', 'commit', '-m', 'seed']);
    execFileSync('git', ['-C', seed, 'push', 'origin', 'main']);
    execFileSync('git', ['clone', bare, at()]);
    writeFileSync(at('kortix.yaml'), 'a: 2\n');

    const pushed = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: git edit']);
    expect(pushed.code).toBe(0);
    // The request `kortix cr open` sends, and what it prints: the request and the line that says what happens next.
    expect(pushed.stdout).toContain('Opened CR #12: synthetic: git edit');
    expect(pushed.stdout).toContain('Waits for a person to review and merge it.');
    expect(execFileSync('git', ['--git-dir', bare, 'show', `${SESSION_ID}:kortix.yaml`]).toString()).toBe('a: 2\n');
    expect(posted).toEqual([{ path: `${workspacePath}/change-requests`, body: { head_ref: SESSION_ID, title: 'synthetic: git edit', session_id: SESSION_ID } }]);
    expect(existsSync(at('.kortix', 'config-state.json'))).toBe(false);
  });

  /** A bare `main` holding `files`, and the folder `cfg` cloned from it; `as(dir)` runs git there as a synthetic author. */
  function gitWorkspace(files: Files) {
    mode = 'git';
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare]);
    const seed = join(tmp, 'seed');
    const as = (dir: string) => ['-C', dir, '-c', 'user.name=S', '-c', 'user.email=s@example.test'];
    execFileSync('git', ['clone', '-q', bare, seed], { stdio: 'ignore' });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(seed, path, '..'), { recursive: true });
      writeFileSync(join(seed, path), text);
    }
    execFileSync('git', [...as(seed), 'add', '-A']);
    execFileSync('git', [...as(seed), 'commit', '-q', '-m', 'seed']);
    execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'main'], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', bare, at()], { stdio: 'ignore' });
    /** A teammate's change that lands on `main` after the clone. */
    const landOnMain = (path: string, text: string) => {
      mkdirSync(join(seed, path, '..'), { recursive: true });
      writeFileSync(join(seed, path), text);
      execFileSync('git', [...as(seed), 'add', '-A']);
      execFileSync('git', [...as(seed), 'commit', '-q', '-m', `a teammate changes ${path}`]);
      execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'main'], { stdio: 'ignore' });
    };
    return { bare, as, landOnMain };
  }

  test('push names the session branch KORTIX_BRANCH_NAME names, before KORTIX_SESSION_ID, as kortix cr open does', async () => {
    const { bare } = gitWorkspace({ 'kortix.yaml': 'a: 1\n' });
    writeFileSync(at('kortix.yaml'), 'a: 2\n');

    const pushed = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: named branch'], tmp, { KORTIX_BRANCH_NAME: 'session-named' });
    expect(pushed.code).toBe(0);
    expect(execFileSync('git', ['--git-dir', bare, 'show', 'session-named:kortix.yaml']).toString()).toBe('a: 2\n');
    expect(posted.map((p) => p.body.head_ref)).toEqual(['session-named']);
  });

  test('push prints the line kortix cr open prints for what happens next: merged automatically, or why it waits', async () => {
    gitWorkspace({ 'kortix.yaml': 'a: 1\n' });
    writeFileSync(at('kortix.yaml'), 'a: 2\n');
    crFields = { status: 'merged', merge_mode: 'auto' };
    const merged = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: lands']);
    expect(merged.code).toBe(0);
    expect(merged.stdout).toContain('Merged automatically into main.');

    writeFileSync(at('kortix.yaml'), 'a: 3\n');
    crFields = { auto_merge: { status: 'held', code: 'CR_AUTOMERGE_NOT_PERMITTED', reason: 'The agent may not merge on its own.' } };
    const held = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: waits']);
    expect(held.code).toBe(0);
    expect(held.stdout).toContain('Waits for a person to review and merge it. The agent may not merge on its own.');
  });

  test('a change request the API refuses (409 MERGE_CONFLICT) fails the push and names the refusal', async () => {
    gitWorkspace({ 'kortix.yaml': 'a: 1\n' });
    writeFileSync(at('kortix.yaml'), 'a: 2\n');
    crRefusal = { status: 409, body: { error: 'The branch conflicts with main in kortix.yaml.', code: 'MERGE_CONFLICT', files: ['kortix.yaml'] } };

    const pushed = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: conflict']);
    expect(pushed.code).toBe(1);
    expect(`${pushed.stdout}${pushed.stderr}`).toContain('conflicts with main');
    expect(pushed.stdout).not.toContain('Pushed');
  });

  test('pull in a clone on its session branch brings in what landed on the default branch, keeps its commits and unsaved edits, and stays on the branch', async () => {
    const { as, landOnMain } = gitWorkspace({ 'kortix.yaml': 'a: 1\n', 'agents/w.md': 'W1\n' });
    // A session's clone: its own branch, no upstream (kortix workspaces clone in a new session).
    execFileSync('git', ['-C', at(), 'checkout', '-q', '-b', 'session-x']);
    writeFileSync(at('kortix.yaml'), 'a: 2\n');
    execFileSync('git', [...as(at()), 'commit', '-q', '-am', 'my committed change']);
    writeFileSync(at('agents', 'w.md'), 'mine\n');
    landOnMain('prompts/new.md', 'new\n');

    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    expect(read('prompts', 'new.md')).toBe('new\n');
    expect(read('kortix.yaml')).toBe('a: 2\n');
    expect(read('agents', 'w.md')).toBe('mine\n');
    expect(execFileSync('git', ['-C', at(), 'branch', '--show-current']).toString().trim()).toBe('session-x');
  });

  test('status in a clone lists what push commits, terminal-safe, with no network', async () => {
    gitWorkspace({ 'kortix.yaml': 'a: 1\n', 'agents/w.md': 'W1\n', 'prompts/old.md': 'old\n' });
    // No network: an API call would fail on this port.
    const offline = { KORTIX_API_URL: 'http://127.0.0.1:9' };
    const clean = await runCli(['config', 'status', 'cfg'], tmp, offline);
    expect([clean.code, clean.stdout]).toEqual([0, 'Git clone on branch main.\nNo local changes.\n']);

    writeFileSync(at('kortix.yaml'), 'a: 2\n');
    mkdirSync(at('skills', 'hi'), { recursive: true });
    writeFileSync(at('skills', 'hi', 'SKILL.md'), 'hi\n');
    unlinkSync(at('prompts', 'old.md'));
    writeFileSync(at('evil\x1b]0;a title\x07name.md'), 'x\n');
    const listed = await runCli(['config', 'status', 'cfg'], tmp, offline);
    expect(listed.code).toBe(0);
    expect(listed.stdout).not.toContain('\x1b');
    expect(listed.stdout).not.toContain('\x07');
    expect(listed.stdout.split('\n')).toEqual(
      expect.arrayContaining(['Git clone on branch main.', '  changed  kortix.yaml', '  added    skills/hi/SKILL.md', '  removed  prompts/old.md']),
    );
    expect(listed.stdout).toContain('name.md');
    // A name with a line break starts no line of its own.
    rmSync(at('evil\x1b]0;a title\x07name.md'));
    writeFileSync(at('x\n  removed  kortix.yaml'), 'x\n');
    const forged = await runCli(['config', 'status', 'cfg'], tmp, offline);
    expect(forged.stdout.split('\n').filter((line) => line === '  removed  kortix.yaml')).toEqual([]);
    expect(forged.stdout).toContain('x?  removed  kortix.yaml');
  });

  test('push with nothing to commit pushes the commits the default branch lacks, titled by the newest; with none, it opens nothing', async () => {
    const { bare, as } = gitWorkspace({ 'kortix.yaml': 'a: 1\n' });
    const none = await runCli(['config', 'push', 'cfg']);
    expect(none.code).toBe(0);
    expect(none.stdout).toContain('Nothing to push: no changes to commit.');
    expect(posted).toEqual([]);

    // A commit made by hand, or a push that failed after its commit: the next push delivers it.
    writeFileSync(at('kortix.yaml'), 'a: 2\n');
    execFileSync('git', [...as(at()), 'commit', '-q', '-am', 'synthetic: committed by hand']);
    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(0);
    expect(pushed.stdout).toContain('Opened CR #12: synthetic: committed by hand');
    expect(execFileSync('git', ['--git-dir', bare, 'show', `${SESSION_ID}:kortix.yaml`]).toString()).toBe('a: 2\n');
    expect(posted).toEqual([
      { path: `${workspacePath}/change-requests`, body: { head_ref: SESSION_ID, title: 'synthetic: committed by hand', session_id: SESSION_ID } },
    ]);
  });

  test('a commit subject that titles the change request is sent and printed terminal-safe: anyone may write it', async () => {
    const { as } = gitWorkspace({ 'kortix.yaml': 'a: 1\n' });
    writeFileSync(at('kortix.yaml'), 'a: 2\n');
    execFileSync('git', [...as(at()), 'commit', '-q', '-am', 'synthetic \x1b]0;a title\x07subject \x1b[31mred']);
    const pushed = await runCli(['config', 'push', 'cfg']);
    expect(pushed.code).toBe(0);
    // Each sequence leaves a mark: a reader sees that the subject held one.
    expect(pushed.stdout).toContain('Opened CR #12: synthetic ?subject ?red');
    expect(pushed.stdout).not.toContain('\x1b');
    expect(posted.at(-1)?.body.title).toBe('synthetic ?subject ?red');
  });

  test('pull in a clone prints git\'s output terminal-safe, file names included', async () => {
    mode = 'git';
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare]);
    const seed = join(tmp, 'seed');
    const as = (dir: string) => ['-C', dir, '-c', 'user.name=S', '-c', 'user.email=s@example.test'];
    execFileSync('git', ['clone', '-q', bare, seed]);
    writeFileSync(join(seed, 'kortix.yaml'), 'a: 1\n');
    execFileSync('git', [...as(seed), 'add', '-A']);
    execFileSync('git', [...as(seed), 'commit', '-q', '-m', 'seed']);
    execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'main']);
    execFileSync('git', ['clone', '-q', bare, at()]);
    writeFileSync(join(seed, 'evil\x1b]0;a title\x07name.md'), 'x\n');
    execFileSync('git', [...as(seed), 'add', '-A']);
    execFileSync('git', [...as(seed), 'commit', '-q', '-m', 'a teammate\'s file']);
    execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'main']);
    // git quotes such a name by default; a person's core.quotePath=false prints it raw.
    const pulled = await runCli(['config', 'pull', 'cfg'], tmp, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.quotePath', GIT_CONFIG_VALUE_0: 'false' });
    expect(pulled.code).toBe(0);
    expect(`${pulled.stdout}${pulled.stderr}`).toContain('name.md');
    expect(`${pulled.stdout}${pulled.stderr}`).not.toContain('\x1b');
  });

  test('push prints the remote\'s message terminal-safe: a hook can print escape sequences', async () => {
    mode = 'git';
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare]);
    // git passes a remote's message through as it comes ("remote: ..."), escape sequences included.
    writeFileSync(join(bare, 'hooks', 'post-receive'), '#!/bin/sh\nprintf "hook \\033]0;a title\\007 says hi\\n" >&2\n', { mode: 0o755 });
    const seed = join(tmp, 'seed');
    execFileSync('git', ['clone', '-q', bare, seed]);
    writeFileSync(join(seed, 'kortix.yaml'), 'a: 1\n');
    execFileSync('git', ['-C', seed, '-c', 'user.name=S', '-c', 'user.email=s@example.test', 'add', '-A']);
    execFileSync('git', ['-C', seed, '-c', 'user.name=S', '-c', 'user.email=s@example.test', 'commit', '-q', '-m', 'seed']);
    execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'main'], { stdio: 'ignore' });
    execFileSync('git', ['clone', '-q', bare, at()]);
    writeFileSync(at('kortix.yaml'), 'a: 2\n');
    const pushed = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: hook']);
    expect(pushed.code).toBe(0);
    expect(`${pushed.stdout}${pushed.stderr}`).toContain('says hi');
    expect(`${pushed.stdout}${pushed.stderr}`).not.toContain('\x1b');
  });

  test('pull into a new folder clones it and prints the workspace name and git\'s output terminal-safe', async () => {
    mode = 'git';
    const bare = join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', bare]);
    const seed = join(tmp, 'seed');
    execFileSync('git', ['clone', '-q', bare, seed]);
    writeFileSync(join(seed, 'kortix.yaml'), 'a: 1\n');
    execFileSync('git', ['-C', seed, '-c', 'user.name=S', '-c', 'user.email=s@example.test', 'add', '-A']);
    execFileSync('git', ['-C', seed, '-c', 'user.name=S', '-c', 'user.email=s@example.test', 'commit', '-q', '-m', 'seed']);
    execFileSync('git', ['-C', seed, 'push', '-q', 'origin', 'main']);
    workspaceSummary = { project_id: PROJECT_ID, account_id: ACCOUNT_ID, name: 'synthetic \x1b]0;a title\x07workspace', repo_url: bare, default_branch: 'main', manifest_path: 'kortix.yaml', status: 'active', metadata: {} };
    const pulled = await runCli(['config', 'pull', 'cfg']);
    expect(pulled.code).toBe(0);
    expect(pulled.stdout).toContain('Cloned synthetic');
    expect(`${pulled.stdout}${pulled.stderr}`).not.toContain('\x1b');
    expect(read('kortix.yaml')).toBe('a: 1\n');
  });

  test('log and diff in a git workspace print commit text with no terminal escape sequence', async () => {
    mode = 'git';
    const repo = at();
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'kortix.yaml'), 'a: 1\n');
    const as = ['-C', repo, '-c', 'user.name=S', '-c', 'user.email=s@example.test'];
    execFileSync('git', [...as, 'add', '-A']);
    execFileSync('git', [...as, 'commit', '-q', '-m', 'synthetic \x1b]0;a title\x07 subject \x1b[2J']);
    writeFileSync(join(repo, 'kortix.yaml'), 'a: 2 \x1b[31mred\n');
    const log = await runCli(['config', 'log'], repo);
    expect(log.code).toBe(0);
    expect(log.stdout).toContain('synthetic');
    expect(log.stdout).not.toContain('\x1b');
    const diff = await runCli(['config', 'diff'], repo);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toContain('+a: 2');
    expect(diff.stdout).not.toContain('\x1b');
  });

  test('push never hands the CLI\'s token to the remote a clone names, even one whose path has /v1/git/', async () => {
    mode = 'git';
    const seen: Array<string | null> = [];
    const remote = Bun.serve({ port: 0, fetch: (req) => (seen.push(req.headers.get('authorization')), new Response('not found', { status: 404 })) });
    try {
      const bare = join(tmp, 'remote.git');
      execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
      execFileSync('git', ['clone', bare, at()]);
      execFileSync('git', ['-C', at(), 'remote', 'set-url', 'origin', `http://127.0.0.1:${remote.port}/v1/git/${PROJECT_ID}.git`]);
      writeFileSync(at('kortix.yaml'), 'a: 2\n');

      const pushed = await runCli(['config', 'push', 'cfg', '-m', 'synthetic: elsewhere'], tmp, { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
      expect(pushed.code).toBe(1);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).toEqual(seen.map(() => null));
      expect(posted).toEqual([]);
    } finally {
      remote.stop(true);
    }
  });
});
