// `kortix ship` on a workspace served from its config volume (Drive-style
// Access Plan A4.3): ship runs `kortix config push` on the folder `kortix
// config pull` wrote and never runs git. In that folder the target is
// --workspace or this machine's record of the pull (beside the CLI config),
// never a file in the folder: its state or .kortix/link.json only has to agree,
// or ship exits 1 before any request (outside git) or any write (in a checkout). The flag off, and the flag
// on before the volume serves (409 `config_volume_off`), keep today's git ship.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI = resolve(import.meta.dir, '../index.ts');
const WS = 'ws_volume';
/** A second workspace served from its config volume: the host default in the target tests. */
const OTHER = 'ws_other';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const MANIFEST = 'name: synthetic-workspace\n';
const BEFORE = 'agents:\n  a: {}\n';
const AFTER = 'agents:\n  a:\n    description: Edited.\n';

let root: string;
let cwd: string;
let bareRepo: string;
let configFile: string;
let server: ReturnType<typeof Bun.serve>;
let hits: string[];
let posted: Array<{ files: Array<{ path: string; content: string }>; removes: string[]; base: string; message: string }>;
/** The workspace's flag `config_volume` (`experimental.config_volume`). */
let flagOn: boolean;
/** The workspace's flag `path_access`: a pulled folder may hold only the files the person reads. */
let pathAccess: boolean;
/** The config routes serve the volume; false answers 409 `config_volume_off`. */
let served: boolean;
let answer: 'applied' | 'held' | 'overlap';
/** The saved host's default workspace; none when null. */
let hostDefault: string | null;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kortix-ship-volume-'));
  cwd = join(root, 'work');
  mkdirSync(cwd);
  bareRepo = join(root, 'remote.git');
  hits = [];
  posted = [];
  flagOn = true;
  pathAccess = false;
  served = true;
  answer = 'applied';
  hostDefault = null;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      hits.push(`${req.method} ${url.pathname}`);
      const ws = url.pathname.match(/^\/v1\/workspaces\/(ws_volume|ws_other)(\/.*)?$/);
      if (ws && !ws[2]) {
        return Response.json({
          project_id: ws[1],
          account_id: 'account_synthetic',
          name: 'Workspace',
          repo_url: bareRepo,
          default_branch: 'main',
          metadata: {},
          experimental: { config_volume: flagOn, path_access: pathAccess },
        });
      }
      if (ws && ws[2] === '/config/versions') {
        return served
          ? Response.json({ versions: [], next_cursor: null, head: 'vc_1' })
          : Response.json({ status: 'refused', http_status: 409, code: 'config_volume_off', error: 'This workspace keeps its config in git.' }, { status: 409 });
      }
      if (req.method === 'POST' && ws && ws[2] === '/config/changes') {
        posted.push(await req.json());
        if (answer === 'held') {
          return Response.json(
            {
              status: 'held',
              held: true,
              change_request: { cr_id: 'cr-1', number: 7, url: 'https://kortix.example.test/review?id=cr-1' },
              reason: { code: 'read_only_path', text: 'Saving this change needs write on /Agents/a.yaml; the writer has read there.' },
              message: 'Nothing was saved yet: a person must merge change request #7.',
            },
            { status: 202 },
          );
        }
        if (answer === 'overlap') {
          return Response.json(
            { error: 'Change request #4 holds another change of agents/a.yaml from this person, which this write was not built on.', code: 'held_change_overlap' },
            { status: 409 },
          );
        }
        return Response.json({ status: 'applied', version: { id: 'vc_2' }, noop: false });
      }
      if (ws && ws[2] === '/secrets') return Response.json({ items: [] });
      if (url.pathname.endsWith('/git-token')) return Response.json({ push_token: 'synthetic', repo_url: bareRepo });
      if (url.pathname.endsWith('/connectors/sync')) return Response.json({ ok: true });
      if (url.pathname.endsWith('/sandbox-templates/reconcile')) return Response.json({ error: 'Not found' }, { status: 404 });
      return Response.json({ error: 'unexpected request' }, { status: 500 });
    },
  });
  configFile = join(root, 'config.json');
  writeHosts();
});
/** The CLI config: one saved host, with `hostDefault` as its default workspace. */
function writeHosts(): void {
  writeFileSync(
    configFile,
    JSON.stringify({
      active: 'workspace',
      hosts: {
        workspace: {
          url: `http://127.0.0.1:${server.port}`,
          token: 'tok_workspace',
          user_id: 'user_synthetic',
          user_email: 'person@example.test',
          account_id: 'account_synthetic',
          logged_in_at: '2026-01-01T00:00:00Z',
          ...(hostDefault ? { default_project: { project_id: hostDefault, account_id: 'account_synthetic', name: 'Default' } } : {}),
        },
      },
    }),
  );
}
afterEach(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function cli(args: string[]) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    KORTIX_CONFIG_FILE: configFile,
    KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
    KORTIX_NO_UPDATE_CHECK: '1',
    NO_COLOR: '1',
    HOME: root,
  };
  for (const key of ['BASH_ENV', 'KORTIX_TOKEN', 'KORTIX_CLI_TOKEN', 'KORTIX_PROJECT_ID', 'KORTIX_API_URL']) delete env[key];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill(), 10_000);
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]).finally(() =>
    clearTimeout(timer),
  );
  return { code, stdout, stderr, all: `${stdout}\n${stderr}` };
}

const SHIP = ['ship', '--no-verify', '--no-env', '--no-connect', '-y', '--workspace', WS];

/** The folder `kortix config pull` writes: the files and `.kortix/config-state.json` at vc_1. */
function pulledFolder(manifest = MANIFEST): void {
  mkdirSync(join(cwd, 'agents'));
  writeFileSync(join(cwd, 'kortix.yaml'), manifest);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), BEFORE);
  mkdirSync(join(cwd, '.kortix'));
  writeFileSync(
    join(cwd, '.kortix', 'config-state.json'),
    `${JSON.stringify({ workspace_id: WS, version: 'vc_1', files: { 'agents/a.yaml': sha(BEFORE), 'kortix.yaml': sha(manifest) } }, null, 2)}\n`,
  );
}
const state = () => JSON.parse(readFileSync(join(cwd, '.kortix', 'config-state.json'), 'utf8')) as { version: string; files: Record<string, string> };
/** This machine's record that `kortix config pull` wrote the folder: beside the CLI config, keyed by the folder's real path. */
function recordPull(workspace = WS): void {
  writeFileSync(join(root, 'config-folders.json'), JSON.stringify({ folders: { [realpathSync(cwd)]: { workspace_id: workspace, pulled_at: '2026-12-11T00:00:00.000Z' } } }));
}
const NO_RECORD = (folder: string) =>
  `This folder holds the config of workspace ${folder}, but kortix config pull did not write it on this machine: run kortix ship --workspace <id> to choose the workspace. Nothing was sent.`;

function git(...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(['git', ...args], { cwd, stdout: 'pipe', stderr: 'pipe' });
  return { code: r.exitCode, out: r.stdout.toString() };
}
/** A git checkout linked to the workspace, a bare repository at its repo_url, one uncommitted file. */
function linkedCheckout(): void {
  expect(Bun.spawnSync(['git', 'init', '--bare', bareRepo]).exitCode).toBe(0);
  git('init', '-b', 'main');
  git('config', 'user.name', 'Synthetic Person');
  git('config', 'user.email', 'person@example.test');
  for (const [key, value] of [['kortix.workspace', WS], ['kortix.account', 'account_synthetic'], ['kortix.host', 'workspace']]) git('config', '--local', key, value!);
  writeFileSync(join(cwd, 'kortix.yaml'), MANIFEST);
}
const remoteMain = () => Bun.spawnSync(['git', '--git-dir', bareRepo, 'show', 'main:kortix.yaml'], { stdout: 'pipe', stderr: 'pipe' });

test('config volume: ship --workspace in the pulled folder saves the changed files as one version and never runs git', async () => {
  pulledFolder();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli([...SHIP, '-m', 'Edit agent a']);
  expect(r.code, r.all).toBe(0);
  expect(posted).toEqual([{ files: [{ path: 'agents/a.yaml', content: AFTER }], removes: [], base: 'vc_1', message: 'Edit agent a' }]);
  expect(r.stdout).toContain('Saved version vc_2: 1 written, 0 removed.');
  expect(r.stdout).toContain('Shipped Workspace');
  expect(r.stdout).toContain('version  vc_2');
  expect(r.stdout).not.toContain('repo  ');
  expect(state().version).toBe('vc_2');
  expect(hits.filter((hit) => hit.includes('/git-token'))).toEqual([]);
  expect(existsSync(join(cwd, '.git'))).toBe(false);
  expect(hits).toEqual([
    `GET /v1/workspaces/${WS}`,
    `GET /v1/workspaces/${WS}/config/versions`,
    `POST /v1/workspaces/${WS}/config/changes`,
    `POST /v1/connectors/workspaces/${WS}/connectors/sync`,
  ]);
});

test('config volume: a change that waits for a person exits 3 with why it waits and its change request; nothing after it runs', async () => {
  pulledFolder();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  answer = 'held';
  const r = await cli(SHIP);
  expect(r.code, r.all).toBe(3);
  expect(r.stdout).toContain('Nothing was saved yet');
  expect(r.stdout).toContain('Why: Saving this change needs write on /Agents/a.yaml; the writer has read there.');
  expect(r.stdout).toContain('#7');
  expect(r.stdout).not.toContain('Shipped');
  expect(state().version).toBe('vc_1');
  expect(hits.filter((hit) => hit.includes('/connectors/sync') || hit.includes('/git-token'))).toEqual([]);
});

test("config volume: a refused save prints the API's sentence and exits 1", async () => {
  pulledFolder();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  answer = 'overlap';
  const r = await cli(SHIP);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain('Change request #4 holds another change of agents/a.yaml from this person');
  expect(r.stdout).not.toContain('Shipped');
  expect(state().version).toBe('vc_1');
});

test('config volume: --dry-run names the save and sends nothing', async () => {
  pulledFolder();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli([...SHIP, '--dry-run']);
  expect(r.code, r.all).toBe(0);
  expect(r.stdout).toContain('[dry-run] would: save the files changed since version vc_1 as one config version (kortix config push); git is not pushed');
  expect(posted).toEqual([]);
});

test('config volume: --no-commit is refused, nothing is sent', async () => {
  pulledFolder();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli([...SHIP, '--no-commit']);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain('--no-commit is for a workspace whose config is in git');
  expect(posted).toEqual([]);
});

test('config volume: a linked git checkout with no pulled config commits and pushes nothing, and names the folder to ship from', async () => {
  linkedCheckout();
  const r = await cli(SHIP);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain('Workspace keeps its config in its config volume, so ship never pushes git there.');
  expect(r.stderr).toContain('kortix config pull');
  expect(posted).toEqual([]);
  expect(hits.filter((hit) => hit.includes('/git-token'))).toEqual([]);
  expect(git('rev-parse', '--verify', 'HEAD').code).not.toBe(0);
  expect(git('remote').out).toBe('');
  expect(remoteMain().exitCode).not.toBe(0);
});

test('config_volume on before the volume serves (409 config_volume_off): ship commits and pushes git as today', async () => {
  served = false;
  linkedCheckout();
  const r = await cli(SHIP);
  expect(r.code, r.all).toBe(0);
  expect(r.stdout).toContain('repo  ');
  expect(remoteMain().stdout.toString()).toBe(MANIFEST);
  expect(hits).toContain(`GET /v1/workspaces/${WS}/config/versions`);
  expect(posted).toEqual([]);
});

test('flag off: ship sends no config request and pushes git as today', async () => {
  flagOn = false;
  linkedCheckout();
  const r = await cli(SHIP);
  expect(r.code, r.all).toBe(0);
  expect(remoteMain().stdout.toString()).toBe(MANIFEST);
  expect(hits.filter((hit) => hit.includes('/config/'))).toEqual([]);
});

test("flag off: a pulled folder that is no git checkout gets today's git refusal", async () => {
  flagOn = false;
  pulledFolder();
  const r = await cli(SHIP);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain('Not inside a git repository.');
  expect(posted).toEqual([]);
});

/** A root that names an agent whose file the folder lacks: with path_access on, one the person may not read. */
const NAMES_HIDDEN = 'project:\n  name: synthetic\ndefault_agent: ghost\n';
const CHECKED = ['ship', '--no-env', '--no-connect', '-y', '--workspace', WS];

test('config volume, path_access on: a check error in the pulled folder warns, and the save (which checks the whole config) runs', async () => {
  pathAccess = true;
  pulledFolder(NAMES_HIDDEN);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli(CHECKED);
  expect(r.code, r.all).toBe(0);
  expect(r.stdout).toContain('kortix.yaml has 1 error in the files here; the save checks the whole config, which can hold files you may not read:');
  expect(r.stdout).toContain('"ghost" is not a declared agent.');
  expect(posted).toHaveLength(1);
  expect(r.stdout).toContain('Saved version vc_2');
});

test('config volume, path_access off: the folder is the whole config, so a check error blocks as today and nothing is sent', async () => {
  pulledFolder(NAMES_HIDDEN);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli(CHECKED);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain('kortix.yaml has 1 error:');
  expect(r.stderr).toContain('"ghost" is not a declared agent.');
  expect(r.stderr).toContain('Fix them, or bypass with --no-verify.');
  expect(posted).toEqual([]);
});

/** A root that declares an env secret: an env step would read the workspace's secrets. */
const WITH_ENV = 'name: synthetic-workspace\nenv:\n  required: [SYNTHETIC_KEY]\n';
const NO_TARGET = ['ship', '--no-verify', '--no-connect', '-y'];

test('the target: a handed folder (its state, no record of a pull on this machine, no --workspace): exit 1 naming --workspace, no request', async () => {
  pulledFolder(WITH_ENV);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli(NO_TARGET);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain(NO_RECORD(WS));
  expect(hits).toEqual([]);
  expect(state().version).toBe('vc_1');
});

test('the target: the host default never names a pulled folder\'s workspace outside git: no record → exit 1, no request', async () => {
  hostDefault = WS;
  writeHosts();
  pulledFolder(WITH_ENV);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli(NO_TARGET);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain(NO_RECORD(WS));
  expect(hits).toEqual([]);
});

test("the target: --workspace names another workspace than the folder's state: exit 1 naming both and --workspace, no request", async () => {
  pulledFolder(WITH_ENV);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli([...NO_TARGET, '--workspace', OTHER]);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain(`This folder holds the config of workspace ${WS}, not of ws_other, the workspace ship targets: run kortix ship --workspace ${WS} to ship it there.`);
  expect(hits).toEqual([]);
});

test('the target: the record of the pull names the folder: ship with no --workspace saves there; the host default does not override it', async () => {
  hostDefault = OTHER;
  writeHosts();
  pulledFolder();
  recordPull();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli([...NO_TARGET, '--no-env']);
  expect(r.code, r.all).toBe(0);
  expect(posted).toHaveLength(1);
  expect(hits).toContain(`POST /v1/workspaces/${WS}/config/changes`);
  expect(hits.filter((hit) => hit.includes(OTHER))).toEqual([]);
});

test("the target: the record names another workspace than the folder's state (a folder replaced at that path): exit 1, no request", async () => {
  pulledFolder(WITH_ENV);
  recordPull(OTHER);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli(NO_TARGET);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain(`This folder holds the config of workspace ${WS}, not of ws_other, the workspace ship targets`);
  expect(hits).toEqual([]);
});

test('the target: a .kortix/link.json in the folder naming another workspace than the record: exit 1 naming both, no request', async () => {
  pulledFolder(WITH_ENV);
  recordPull();
  writeFileSync(join(cwd, '.kortix', 'link.json'), JSON.stringify({ project_id: OTHER, account_id: 'account_synthetic', host: 'workspace', linked_at: '2026-12-11T00:00:00.000Z' }));
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli(NO_TARGET);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain(`This folder is linked to workspace ws_other (.kortix/link.json), not to ${WS}, the workspace ship targets: run kortix ship --workspace ws_other to ship it there.`);
  expect(hits).toEqual([]);
});

test('the target in a git checkout: a pulled folder there needs the record or --workspace too; without, exit 1 before the env step or any write', async () => {
  linkedCheckout();
  pulledFolder(WITH_ENV);
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli(NO_TARGET);
  expect(r.code, r.all).toBe(1);
  expect(r.stderr).toContain(NO_RECORD(WS));
  expect(posted).toEqual([]);
  expect(hits).toEqual([`GET /v1/workspaces/${WS}`, `GET /v1/workspaces/${WS}/config/versions`]);
  expect(git('rev-parse', '--verify', 'HEAD').code).not.toBe(0);
});

test('the target in a git checkout: with the record of the pull, ship saves there and pushes no git', async () => {
  linkedCheckout();
  pulledFolder();
  recordPull();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli([...NO_TARGET, '--no-env']);
  expect(r.code, r.all).toBe(0);
  expect(posted).toHaveLength(1);
  expect(remoteMain().exitCode).not.toBe(0);
});

test("the target: --workspace equal to the folder's workspace saves; the host default does not override it", async () => {
  hostDefault = OTHER;
  writeHosts();
  pulledFolder();
  writeFileSync(join(cwd, 'agents', 'a.yaml'), AFTER);
  const r = await cli([...NO_TARGET, '--no-env', '--workspace', WS]);
  expect(r.code, r.all).toBe(0);
  expect(posted).toHaveLength(1);
  expect(hits).toContain(`POST /v1/workspaces/${WS}/config/changes`);
});
