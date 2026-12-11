/**
 * The config release builder against real Git repositories and real archives.
 * No mocked Git: the properties under test (tree IDs, blob IDs, archive bytes)
 * are Git's.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, chmodSync, existsSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { refreshMirror } from '../projects/git/mirror';
import type { GitBackedProject } from '../projects/git/types';
import { buildMyKortixConfig } from '../projects/lib/my-kortix-agent';
import {
  __clearConfigReleaseCachesForTests,
  archiveQueryVariant,
  buildConfigArchive,
  buildConfigRelease,
  ConfigArchiveTooLargeError,
  configReleaseId,
  isTreeObject,
  listConfigFiles,
  storeConfigArchive,
  toDescriptor,
  volumeArchiveRoute,
} from './builder';
import { serveConfigArchive } from './serve-archive';
import { configArchiveKey } from './store';
import { MemoryConfigArchiveStore } from './__tests__/fakes';

let root = '';
let work = '';
let remote = '';
let project: GitBackedProject;
let store: MemoryConfigArchiveStore;
const previousCache = process.env.KORTIX_GIT_CACHE_DIR;

function run(cmd: string, args: string[], cwd: string, input?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', input });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
const git = (...args: string[]) => run('git', args, work);

function write(files: Record<string, string | Buffer>) {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(work, rel.split('/').slice(0, -1).join('/') || '.'), { recursive: true });
    writeFileSync(join(work, rel), body);
  }
}

function commit(files: Record<string, string | Buffer>, message: string): string {
  write(files);
  git('add', '-A');
  git('commit', '-qm', message);
  git('push', '-q', 'origin', 'main');
  return git('rev-parse', 'HEAD');
}

const MANIFEST = (description: string) =>
  [
    'project:',
    '  name: builder-test',
    'default_agent: kortix',
    'agents:',
    '  kortix:',
    '    mode: primary',
    '    prompt_file: agents/kortix.md',
    '    tools: all',
    // `skills` is manifest governance: it changes the compiled config.
    `    skills: ${description === 'second' ? 'none' : 'all'}`,
    '  reviewer:',
    '    description: reviews',
    '    prompt_file: agents/reviewer.md',
    '    tools: all',
    '',
  ].join('\n');

const AGENT = 'You are the main agent.\n';

/** Extract a tar.gz with the system tar and return the directory. */
function extract(archive: Buffer): string {
  const dir = mkdtempSync(join(root, 'extract-'));
  const tarball = join(dir, '..', `${crypto.randomUUID()}.tar.gz`);
  writeFileSync(tarball, archive);
  run('tar', ['-xzf', tarball, '-C', dir], root);
  return dir;
}

function blobOf(path: string): string {
  // Resolve the entry in one call: readlink fails with EINVAL on a regular
  // file, so no separate lstat can race the read (CodeQL js/file-system-race).
  let content: string;
  try {
    content = readlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EINVAL') throw error;
    content = readFileSync(path).toString('binary');
  }
  const bytes = Buffer.from(content, 'binary');
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
    .digest('hex');
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'kortix-config-release-'));
  process.env.KORTIX_GIT_CACHE_DIR = join(root, 'git-cache');
});

afterAll(() => {
  if (previousCache === undefined) delete process.env.KORTIX_GIT_CACHE_DIR;
  else process.env.KORTIX_GIT_CACHE_DIR = previousCache;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  __clearConfigReleaseCachesForTests();
  const id = crypto.randomUUID();
  work = join(root, `work-${id}`);
  remote = join(root, `remote-${id}.git`);
  run('git', ['init', '-q', '--bare', '--initial-branch=main', remote], root);
  run('git', ['init', '-q', '--initial-branch=main', work], root);
  git('config', 'user.email', 't@kortix.invalid');
  git('config', 'user.name', 'T');
  git('remote', 'add', 'origin', remote);
  project = {
    projectId: id,
    repoUrl: remote,
    defaultBranch: 'main',
    manifestPath: 'kortix.yaml',
    gitAuthToken: 'local-test',
  };
  store = new MemoryConfigArchiveStore();
});

function seed(): string {
  const sha = commit(
    {
      'kortix.yaml': MANIFEST('first'),
      'agents/kortix.md': AGENT,
      'agents/reviewer.md': 'Review.\n',
      'skills/demo/SKILL.md': '---\nname: demo\n---\nDemo skill.\n',
      'tools/hello.ts': 'export default {}\n',
      'src/app.ts': 'console.log(1)\n',
    },
    'seed',
  );
  return sha;
}

const ROOT_MANIFEST = [
  'project:',
  '  name: builder-test',
  'default_agent: kortix',
  'agents:',
  '  kortix:',
  '    prompt_file: agents/kortix.md',
  '    tools: all',
  '    skills: all',
  '',
].join('\n');

/** The project layout: agents/, skills/ and tools/ at the root. */
function seedRootLayout(extra: Record<string, string> = {}): string {
  return commit(
    {
      'kortix.yaml': ROOT_MANIFEST,
      'agents/kortix.md': AGENT,
      'skills/demo/SKILL.md': '---\nname: demo\n---\nDemo skill.\n',
      'skills/demo/reference.md': 'More.\n',
      // No SKILL.md anywhere under it: not a skill, never part of a release.
      'skills/notes/readme.txt': 'not a skill\n',
      'tools/hello.ts': 'export default {}\n',
      ...extra,
    },
    'seed root layout',
  );
}

describe('buildConfigRelease on the root project layout', () => {
  test('releases the whole commit tree, at the paths the repository uses, and the archive holds exactly the listed files', async () => {
    const sha = seedRootLayout();
    const release = await buildConfigRelease(project, sha, 'project', { store });
    const mirror = await refreshMirror(project);

    expect(release.reason).toBeNull();
    expect(release.config_dir).toBeNull();
    // The commit's own root tree: the same files a checkout holds in /workspace.
    expect(release.config_tree_id).toBe(run('git', ['rev-parse', `${sha}^{tree}`], mirror));
    expect(release.archive?.url).toBe(`/v1/projects/${project.projectId}/config-archives/${release.config_tree_id}`);
    expect(release.files?.map(([path]) => path)).toEqual(run('git', ['ls-tree', '-r', '--name-only', sha], mirror).split('\n').sort());
    expect(release.files?.map(([path]) => path)).toEqual([
      'agents/kortix.md',
      'kortix.yaml',
      'skills/demo/SKILL.md',
      'skills/demo/reference.md',
      'skills/notes/readme.txt',
      'tools/hello.ts',
    ]);

    const archive = store.objects.get(configArchiveKey(project.projectId, release.config_tree_id!));
    expect(release.archive?.bytes).toBe(archive!.length);
    const dir = extract(archive!);
    for (const [path, , blob] of release.files!) expect(blobOf(join(dir, path))).toBe(blob);
    const listed = run('find', ['.', '-type', 'f'], dir)
      .split('\n')
      .map((p) => p.replace(/^\.\//, ''))
      .sort();
    expect(listed).toEqual(release.files!.map(([path]) => path));
  });

  test('the composed tree and its archive are deterministic', async () => {
    const sha = seedRootLayout();
    const first = await buildConfigRelease(project, sha, 'project', { store, noCache: true });
    const firstBytes = store.objects.get(configArchiveKey(project.projectId, first.config_tree_id!))!;
    __clearConfigReleaseCachesForTests();
    const again = new MemoryConfigArchiveStore();
    const second = await buildConfigRelease(project, sha, 'project', { store: again, noCache: true });
    expect(second.config_tree_id).toBe(first.config_tree_id);
    expect(second.release_id).toBe(first.release_id);
    expect(again.objects.get(configArchiveKey(project.projectId, second.config_tree_id!))!.equals(firstBytes)).toBe(true);
  });

  test('a composed release whose archive bytes are already cached does not build the archive again', async () => {
    const sha = seedRootLayout();
    const first = await buildConfigRelease(project, sha, 'project', { store });
    expect(first.archive?.bytes).toBeGreaterThan(0);

    // Count gzip runs: the archive pipeline is `git archive` piped through
    // `gzip -n`, so a gzip run under a PATH shim means the archive was built.
    const shimDir = join(root, 'gzip-shim');
    mkdirSync(shimDir, { recursive: true });
    const counter = join(root, 'gzip-runs');
    const gzips = () => (existsSync(counter) ? readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length : 0);
    const realGzip = run('which', ['gzip'], root);
    writeFileSync(join(shimDir, 'gzip'), `#!/bin/sh\necho run >> '${counter}'\nexec '${realGzip}' "$@"\n`);
    chmodSync(join(shimDir, 'gzip'), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${previousPath}`;
    try {
      const again = new MemoryConfigArchiveStore();
      const second = await buildConfigRelease(project, sha, 'project', { store: again, noCache: true });
      expect(second.release_id).toBe(first.release_id);
      expect(second.archive?.bytes).toBe(first.archive?.bytes);
      // The size cache already held the tree's key: the second build runs no
      // archive pipeline (the first build ran before the shim, so 0 is the
      // count of shims-era gzip runs), and nothing is published again.
      expect(gzips()).toBe(0);
      expect(again.puts).toBe(0);
    } finally {
      process.env.PATH = previousPath;
    }
  });

  test('every file keeps its repository path, folders of a retired layout included', async () => {
    const sha = seedRootLayout({
      'harnesses/pi/extensions/guard.ts': 'export default () => {}\n',
      'harnesses/pi/skills/native/SKILL.md': '---\nname: native\n---\nA pi skill.\n',
      'team/pi/prompts/review.md': 'Review.\n',
      'shared/helper.ts': 'export const HELPER = 1\n',
      'AGENTS.md': 'Project rules.\n',
    });
    const release = await buildConfigRelease(project, sha, 'project', { store });
    const paths = release.files!.map(([path]) => path);
    for (const path of ['harnesses/pi/extensions/guard.ts', 'harnesses/pi/skills/native/SKILL.md', 'team/pi/prompts/review.md', 'shared/helper.ts', 'AGENTS.md']) {
      expect(paths).toContain(path);
    }
    expect(paths.some((path) => path.startsWith('pi/'))).toBe(false);
  });

  // No session reads a harness config folder: a leftover OpenCode config file
  // would make the release look like one a harness reads.
  test('a leftover OpenCode config file is left out of the release; every other file ships', async () => {
    const sha = seedRootLayout({
      '.kortix/opencode/opencode.jsonc': '{}\n',
      'harnesses/opencode/opencode.json': '{}\n',
      'harnesses/opencode/plugins/audit.ts': 'export default {}\n',
    });
    const release = await buildConfigRelease(project, sha, 'project', { store });
    const mirror = await refreshMirror(project);
    const paths = release.files!.map(([path]) => path);
    expect(release.config_dir).toBeNull();
    expect(paths).toContain('harnesses/opencode/plugins/audit.ts');
    expect(paths.filter((path) => /opencode\.jsonc?$/.test(path))).toEqual([]);
    // A composed tree: the commit's own tree holds the files left out.
    expect(release.config_tree_id).not.toBe(run('git', ['rev-parse', `${sha}^{tree}`], mirror));
    const dir = extract(store.objects.get(configArchiveKey(project.projectId, release.config_tree_id!))!);
    expect(existsSync(join(dir, 'harnesses/opencode/opencode.json'))).toBe(false);
    expect(existsSync(join(dir, '.kortix/opencode/opencode.jsonc'))).toBe(false);
    for (const [path, , blob] of release.files!) expect(blobOf(join(dir, path))).toBe(blob);
  });

  test('any change to a tracked file moves the release', async () => {
    const base = seedRootLayout();
    const first = await buildConfigRelease(project, base, 'project', { store });
    const changed = commit({ 'src/app.ts': 'console.log(2)\n' }, 'code only');
    const second = await buildConfigRelease(project, changed, 'project', { store });
    expect(second.release_id).not.toBe(first.release_id);
    expect(second.files!.map(([path]) => path)).toContain('src/app.ts');
  });
});

describe('buildConfigRelease', () => {
  test('returns a descriptor whose files match the archive blob for blob', async () => {
    const sha = seed();
    const release = await buildConfigRelease(project, sha, 'project', { store });
    const mirror = await refreshMirror(project);
    const tree = run('git', ['rev-parse', `${sha}^{tree}`], mirror);

    expect(release.source_commit).toBe(sha);
    expect(release.config_dir).toBeNull();
    expect(release.config_tree_id).toBe(tree);
    expect(release.reason).toBeNull();
    expect(release.compiled_governance).not.toBeNull();
    expect(release.compiled_governance_etag).toMatch(/^[0-9a-f]{16}$/);
    expect(release.release_id).toBe(configReleaseId(tree, release.compiled_governance_etag));
    expect(release.release_id).toBe(
      createHash('sha256').update(`${tree}:${release.compiled_governance_etag}`).digest('hex'),
    );
    expect(release.archive?.url).toBe(`/v1/projects/${project.projectId}/config-archives/${tree}`);
    expect(release.files?.map(([path]) => path)).toEqual([
      'agents/kortix.md',
      'agents/reviewer.md',
      'kortix.yaml',
      'skills/demo/SKILL.md',
      'src/app.ts',
      'tools/hello.ts',
    ]);

    const key = configArchiveKey(project.projectId, tree);
    const stored = store.objects.get(key);
    expect(stored).toBeDefined();
    expect(release.archive?.bytes).toBe(stored!.length);

    // Every file in the archive is in `files`, with its exact blob ID, and the
    // paths are relative to the repository root.
    const dir = extract(stored!);
    for (const [path, mode, blob] of release.files!) {
      expect(mode).toBe('100644');
      expect(blobOf(join(dir, path))).toBe(blob);
    }
    const listed = run('find', ['.', '-type', 'f'], dir)
      .split('\n')
      .map((p) => p.replace(/^\.\//, ''))
      .sort();
    expect(listed).toEqual(release.files!.map(([path]) => path));
  });

  test('keeps symlinks and skips submodule entries', async () => {
    seed();
    symlinkSync('kortix.md', join(work, 'agents/linked.md'));
    git('add', '-A');
    // A `commit` tree entry: a submodule pointer with no module content.
    git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},vendor`);
    git('commit', '-qm', 'symlink and submodule');
    git('push', '-q', 'origin', 'main');
    const sha = git('rev-parse', 'HEAD');

    const release = await buildConfigRelease(project, sha, 'project', { store });
    const linked = release.files!.find(([path]) => path === 'agents/linked.md');
    expect(linked?.[1]).toBe('120000');
    expect(release.files!.some(([path]) => path === 'vendor')).toBe(false);

    const dir = extract(store.objects.get(configArchiveKey(project.projectId, release.config_tree_id!))!);
    expect(lstatSync(join(dir, 'agents/linked.md')).isSymbolicLink()).toBe(true);
    expect(blobOf(join(dir, 'agents/linked.md'))).toBe(linked![2]);
  });

  test('one config tree gives identical archive bytes on every build', async () => {
    const sha = seed();
    const mirror = await refreshMirror(project);
    const tree = run('git', ['rev-parse', `${sha}:agents`], mirror);
    const first = await buildConfigArchive(mirror, tree);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = await buildConfigArchive(mirror, tree);
    expect(second.equals(first)).toBe(true);
    // gzip header: no name flag, mtime 0.
    expect(first[3]! & 0x08).toBe(0);
    expect(first.readUInt32LE(4)).toBe(0);
    expect(gunzipSync(first).length).toBeGreaterThan(0);
  });

  test('export-subst in .gitattributes is neutralised, and the mirror gets no writes', async () => {
    seed();
    const sha = commit(
      {
        'notes/.gitattributes': 'version.txt export-subst\n',
        'notes/version.txt': 'commit $Format:%H$\n',
      },
      'attributes',
    );
    const mirror = await refreshMirror(project);
    const objectsBefore = run('git', ['count-objects', '-v'], mirror);
    const release = await buildConfigRelease(project, sha, 'project', { store });
    expect(run('git', ['count-objects', '-v'], mirror)).toBe(objectsBefore);

    const archive = store.objects.get(configArchiveKey(project.projectId, release.config_tree_id!))!;
    const dir = extract(archive);
    expect(readFileSync(join(dir, 'notes/version.txt'), 'utf8')).toBe('commit $Format:%H$\n');
    for (const [path, , blob] of release.files!) expect(blobOf(join(dir, path))).toBe(blob);
    expect(release.files!.map(([path]) => path)).toContain('notes/version.txt');

    const again = await buildConfigArchive(mirror, release.config_tree_id!);
    expect(again.equals(archive)).toBe(true);
  });

  // KRTX-1728: the too-large reason, the docs and `kortix validate` tell an
  // owner to mark big paths export-ignore. The release used to ship them
  // anyway, so the remedy changed nothing and the repository stayed over the cap.
  test('a path the repository marks export-ignore is left out of the release; the manifest always ships', async () => {
    seed();
    const sha = commit(
      {
        '.gitattributes': 'assets/** export-ignore\nfixtures export-ignore\nkortix.yaml export-ignore\n',
        // Random bytes do not compress: each stays over the 32 KiB test cap.
        'assets/hero.bin': randomBytes(48 * 1024),
        'assets/deep/clip.bin': randomBytes(48 * 1024),
        'fixtures/big.json': randomBytes(48 * 1024),
      },
      'export-ignored assets',
    );
    const release = await buildConfigRelease(project, sha, 'project', { store, archiveLimit: 32 * 1024 });
    expect(release.reason ?? null).toBeNull();
    expect(release.release_id).not.toBeNull();

    const paths = release.files!.map(([path]) => path);
    expect(paths.filter((path) => path.startsWith('assets/') || path.startsWith('fixtures/'))).toEqual([]);
    expect(paths).toEqual(expect.arrayContaining(['.gitattributes', 'src/app.ts', 'kortix.yaml']));

    const dir = extract(store.objects.get(configArchiveKey(project.projectId, release.config_tree_id!))!);
    expect(existsSync(join(dir, 'assets'))).toBe(false);
    expect(existsSync(join(dir, 'fixtures'))).toBe(false);
    expect(existsSync(join(dir, 'kortix.yaml'))).toBe(true);
    // On-box blob verification: every listed file is in the archive, byte for byte.
    for (const [path, , blob] of release.files!) expect(blobOf(join(dir, path))).toBe(blob);
  });

  test('a code-only commit and a governance-only commit each move the release', async () => {
    const first = seed();
    const a = await buildConfigRelease(project, first, 'project', { store });

    const unrelated = commit({ 'src/app.ts': 'console.log(2)\n' }, 'app only');
    const b = await buildConfigRelease(project, unrelated, 'project', { store });
    expect(b.config_tree_id).not.toBe(a.config_tree_id);
    expect(b.release_id).not.toBe(a.release_id);
    expect(b.compiled_governance_etag).toBe(a.compiled_governance_etag);

    const governance = commit({ 'kortix.yaml': MANIFEST('second') }, 'governance only');
    const c = await buildConfigRelease(project, governance, 'project', { store });
    expect(c.compiled_governance_etag).not.toBe(b.compiled_governance_etag);
    expect(c.release_id).not.toBe(b.release_id);
    expect(store.objects.size).toBe(3);
  });

  test('the agent variant compiles one agent and, with no project tool, ships no tree', async () => {
    const sha = seed();
    const whole = await buildConfigRelease(project, sha, 'project', { store });
    const one = await buildConfigRelease(project, sha, 'agent:reviewer', { store });
    expect(one.config_tree_id).toBeNull();
    expect(one.files).toBeNull();
    expect(one.archive).toBeNull();
    expect(one.release_id).toBe(configReleaseId(null, one.compiled_governance_etag));
    expect(one.compiled_governance_etag).not.toBe(whole.compiled_governance_etag);
    const agents = Object.keys(JSON.parse(one.compiled_governance!).agent ?? {});
    expect(agents).toContain('reviewer');
    expect(agents).not.toContain('kortix');
  });

  // A customer's locked-down agent (no repository access) declared project
  // tools, and the box logged "this session has no project checkout to load it from".
  test('the agent variant ships exactly the modules of the project tools its agent may call', async () => {
    const sha = commit(
      {
        'kortix.yaml': [
          'project:',
          '  name: builder-test',
          'default_agent: kortix',
          'tools:',
          '  lookup_order: tools/lookup_order.ts',
          '  refund_order: tools/refund_order.ts',
          '  hidden_tool: tools/hidden.ts',
          'agents:',
          '  kortix:',
          '    prompt: You are the main agent.',
          '    tools: all',
          '  support:',
          '    description: support',
          '    prompt: Help.',
          '    workspace:',
          '      project_repository: false',
          '    tools:',
          '      exclude: [hidden_tool]',
          '',
        ].join('\n'),
        // A relative import without an extension, a `./x.js` that names `x.ts`,
        // a `../` import, a JSON import, a type-only import, and a package import.
        'tools/lookup_order.ts': [
          "import { client } from './lib/client'",
          "import type { Order } from './lib/types'",
          "import data from '../data/regions.json'",
          "import zod from 'zod'",
          'export default { description: "d", parameters: { type: "object" }, execute: () => client(data) }',
          '',
        ].join('\n'),
        'tools/refund_order.ts': "import { client } from './lib/client.js'\nexport default { description: 'r', parameters: { type: 'object' }, execute: () => client() }\n",
        'tools/lib/client.ts': "import { sign } from './sign/index'\nexport const client = (x?: unknown) => sign(x)\n",
        'tools/lib/sign/index.ts': 'export const sign = (x: unknown) => x\n',
        'tools/lib/types.ts': 'export type Order = { id: string }\n',
        'tools/lib/unused.ts': 'export const secret = 1\n',
        'tools/hidden.ts': 'export default {}\n',
        'data/regions.json': '["eu"]\n',
        'src/app.ts': 'console.log(1)\n',
      },
      'tools',
    );
    const release = await buildConfigRelease(project, sha, 'agent:support', { store });
    expect(release.reason).toBeNull();
    expect(release.tools_only).toBe(true);
    expect(release.config_dir).toBeNull();
    expect(release.files?.map(([path]) => path)).toEqual([
      'data/regions.json',
      'tools/lib/client.ts',
      'tools/lib/sign/index.ts',
      'tools/lookup_order.ts',
      'tools/refund_order.ts',
    ]);
    expect(release.archive?.url).toBe(
      `/v1/projects/${project.projectId}/config-archives/${release.config_tree_id}?commit=${sha}&agent=support`,
    );
    const archive = store.objects.get(configArchiveKey(project.projectId, release.config_tree_id!));
    const dir = extract(archive!);
    expect(run('find', ['.', '-type', 'f'], dir).split('\n').map((path) => path.slice(2)).sort()).toEqual(release.files!.map(([path]) => path));
    for (const [path, , blob] of release.files!) expect(blobOf(join(dir, path))).toBe(blob);

    const descriptor = toDescriptor(release, { repositoryAccess: false });
    expect(descriptor.files).toEqual(release.files);
    expect(descriptor.archive).toEqual(release.archive);
    expect(descriptor.config_tree_id).toBe(release.config_tree_id);
    expect(descriptor.release_id).toBe(configReleaseId(release.config_tree_id, release.compiled_governance_etag));
    expect(descriptor.reason).toBeNull();
    expect('tools_only' in descriptor).toBe(false);

    // A change to a module the agent loads moves the release; any other file does not.
    const moved = await buildConfigRelease(project, commit({ 'tools/lib/client.ts': 'export const client = () => 2\n' }, 'client'), 'agent:support', { store });
    expect(moved.release_id).not.toBe(release.release_id);
    const still = await buildConfigRelease(project, commit({ 'src/app.ts': 'console.log(2)\n' }, 'app'), 'agent:support', { store });
    expect(still.release_id).toBe(moved.release_id);
  });

  // 2026-11-10: a Software Factory agent (no repository access, `skills: "*"`)
  // listed only the managed kortix-* skills. Its release was governance only:
  // the registered skill folders never reached the box.
  test('the agent variant ships the folders of the project skills its agent is granted, and no other skill', async () => {
    const sha = commit(
      {
        'kortix.yaml': [
          'project:',
          '  name: builder-test',
          'default_agent: kortix',
          'skills:',
          '  dev-environment: .kortix/skills/dev-environment',
          '  release-notes: .kortix/skills/release-notes',
          'agents:',
          '  kortix:',
          '    prompt: You are the main agent.',
          '  builder:',
          '    description: builds',
          '    prompt: Build.',
          '    skills: "*"',
          '  writer:',
          '    description: writes',
          '    prompt: Write.',
          '    skills: [release-notes]',
          '  locked:',
          '    description: no skills',
          '    prompt: Nothing.',
          '',
        ].join('\n'),
        '.kortix/skills/dev-environment/SKILL.md': '---\nname: dev-environment\ndescription: Start the app.\n---\nRun npm start.\n',
        '.kortix/skills/dev-environment/references/ports.md': 'Port 3000.\n',
        '.kortix/skills/release-notes/SKILL.md': '---\nname: release-notes\ndescription: Notes.\n---\nWrite notes.\n',
        '.kortix/skills-old/SKILL.md': '---\nname: old\n---\nNot registered.\n',
        'src/app.ts': 'console.log(1)\n',
      },
      'skills',
    );
    const builder = await buildConfigRelease(project, sha, 'agent:builder', { store });
    expect(builder.reason).toBeNull();
    expect(builder.tools_only).toBe(true);
    expect(builder.files?.map(([path]) => path)).toEqual([
      '.kortix/skills/dev-environment/SKILL.md',
      '.kortix/skills/dev-environment/references/ports.md',
      '.kortix/skills/release-notes/SKILL.md',
    ]);
    const archive = store.objects.get(configArchiveKey(project.projectId, builder.config_tree_id!));
    const dir = extract(archive!);
    expect(run('find', ['.', '-type', 'f'], dir).split('\n').map((path) => path.slice(2)).sort()).toEqual(builder.files!.map(([path]) => path));
    for (const [path, , blob] of builder.files!) expect(blobOf(join(dir, path))).toBe(blob);
    // The box resolves `compiled.skills` against the release root.
    expect(JSON.parse(builder.compiled_governance!).skills).toEqual({
      'dev-environment': '.kortix/skills/dev-environment',
      'release-notes': '.kortix/skills/release-notes',
    });
    const descriptor = toDescriptor(builder, { repositoryAccess: false });
    expect(descriptor.files).toEqual(builder.files);
    expect(descriptor.reason).toBeNull();

    const writer = await buildConfigRelease(project, sha, 'agent:writer', { store });
    expect(writer.files?.map(([path]) => path)).toEqual(['.kortix/skills/release-notes/SKILL.md']);

    const locked = await buildConfigRelease(project, sha, 'agent:locked', { store });
    expect(locked.files).toBeNull();
    expect(locked.release_id).toBe(configReleaseId(null, locked.compiled_governance_etag));

    // A change inside a granted skill folder moves the release; any other file does not.
    const moved = await buildConfigRelease(
      project,
      commit({ '.kortix/skills/dev-environment/SKILL.md': '---\nname: dev-environment\ndescription: Start the app.\n---\nRun npm run dev.\n' }, 'skill'),
      'agent:builder',
      { store },
    );
    expect(moved.release_id).not.toBe(builder.release_id);
    const still = await buildConfigRelease(project, commit({ 'src/app.ts': 'console.log(2)\n' }, 'app'), 'agent:builder', { store });
    expect(still.release_id).toBe(moved.release_id);
  });

  // D3 of the per-agent config release plan: pi reads the root AGENTS.md and
  // the agent's local pi packages from the release, so an agent without
  // repository access receives them too.
  test('the agent variant ships the root AGENTS.md and the local pi packages its agents enable, and nothing beside its tools', async () => {
    const sha = commit(
      {
        'kortix.yaml': [
          'project:',
          '  name: builder-test',
          'default_agent: kortix',
          'tools:',
          '  lookup: tools/lookup.ts',
          'extensions:',
          '  audit:',
          '    pi: extensions/audit/index.ts',
          '  other:',
          '    pi: extensions/other',
          '  web:',
          '    pi: npm:pi-web-access@0.30.0',
          'agents:',
          '  kortix:',
          '    prompt: You are the main agent.',
          '  support:',
          '    description: support',
          '    prompt: Help.',
          '    tools: [lookup]',
          '    extensions: [audit, web]',
          '',
        ].join('\n'),
        'AGENTS.md': 'Project rules.\n',
        'CLAUDE.md': 'Same rules.\n',
        'extensions/audit/index.ts': 'export default () => {}\n',
        'extensions/audit/package.json': '{"name":"audit"}\n',
        'extensions/other/index.ts': 'export default () => {}\n',
        'tools/lookup.ts': 'export default { description: "d", parameters: { type: "object" }, execute: () => 1 }\n',
        'tools/sibling.ts': 'export const secret = 1\n',
        'src/app.ts': 'console.log(1)\n',
      },
      'packages',
    );
    const release = await buildConfigRelease(project, sha, 'agent:support', { store });
    expect(release.reason).toBeNull();
    expect(release.tools_only).toBe(true);
    expect(release.files?.map(([path]) => path)).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
      'extensions/audit/index.ts',
      'extensions/audit/package.json',
      'tools/lookup.ts',
    ]);
    expect(release.archive?.url).toBe(`/v1/projects/${project.projectId}/config-archives/${release.config_tree_id}?commit=${sha}&agent=support`);
  });

  // The per-agent release of a session WITH repository access: whole folders
  // around the agent's own tools (never another agent's), the module-resolution config above them, the
  // root manifest, and every path a skill links to. #9197 replaced a release
  // that dropped such files.
  test('the repo-agent variant ships what its agents use with whole tool folders, and nothing the agents do not name', async () => {
    const sha = commit(
      {
        'kortix.yaml': [
          'project:',
          '  name: builder-test',
          'default_agent: kortix',
          'tools:',
          '  report: ops/tools/report.ts',
          '  scan: research/scan.ts',
          '  root_tool: root-tool.ts',
          '  unused: unused/tool.ts',
          'skills:',
          '  writing: skills/writing',
          '  other: skills/other',
          'agents:',
          '  kortix:',
          '    prompt: You are the main agent.',
          '  ops:',
          '    description: ops',
          '    prompt: Operate.',
          '    tools: [report, root_tool]',
          '    skills: [writing]',
          '  researcher:',
          '    description: researches',
          '    mode: subagent',
          '    prompt: Research.',
          '    tools: [scan]',
          '    skills: none',
          '',
        ].join('\n'),
        '.gitattributes': 'ops/tools/fixtures/** export-ignore\n',
        'AGENTS.md': 'Project rules.\n',
        'package.json': '{"name":"root"}\n',
        'tsconfig.json': '{}\n',
        'ops/package.json': '{"name":"ops"}\n',
        // Read at run time by path, not imported: only the folder rule keeps it.
        'ops/tools/report.ts': "import { format } from '../lib/format'\nimport { readFileSync } from 'node:fs'\nexport default { description: 'r', parameters: { type: 'object' }, execute: () => format(readFileSync(new URL('./template.md', import.meta.url), 'utf8')) }\n",
        'ops/tools/template.md': '# Report\n',
        'ops/tools/fixtures/big.json': '{}\n',
        'ops/lib/format.ts': 'export const format = (x: string) => x\n',
        'ops/lib/queries.sql': 'select 1;\n',
        'ops/docs/readme.md': 'Not a tool folder.\n',
        'research/scan.ts': 'export default { description: "s", parameters: { type: "object" }, execute: () => 1 }\n',
        'research/notes.txt': 'beside the subagent tool\n',
        'root-tool.ts': 'export default { description: "t", parameters: { type: "object" }, execute: () => 1 }\n',
        'unused/tool.ts': 'export default {}\n',
        'skills/writing/SKILL.md': '---\nname: writing\ndescription: Write.\n---\nFollow [the style](../../shared/style.md), see [assets](../../shared/assets/) and `./examples/a.md`. Not [a site](https://example.com/x.md) nor [the repo](../../).\n',
        'skills/writing/examples/a.md': 'Example.\n',
        'skills/other/SKILL.md': '---\nname: other\ndescription: Other.\n---\nOther.\n',
        'shared/style.md': 'Style.\n',
        'shared/assets/logo.svg': '<svg/>\n',
        'shared/unlinked.md': 'Nobody links here.\n',
        'src/app.ts': 'console.log(1)\n',
      },
      'repo agent',
    );
    const release = await buildConfigRelease(project, sha, 'repo-agent:ops', { store });
    expect(release.reason).toBeNull();
    expect('tools_only' in release).toBe(false);
    expect(release.files?.map(([path]) => path)).toEqual([
      'AGENTS.md',
      'kortix.yaml',
      'ops/lib/format.ts',
      'ops/lib/queries.sql',
      'ops/package.json',
      'ops/tools/report.ts',
      'ops/tools/template.md',
      'package.json',
      'root-tool.ts',
      'shared/assets/logo.svg',
      'shared/style.md',
      'skills/writing/SKILL.md',
      'skills/writing/examples/a.md',
      'tsconfig.json',
    ]);
    expect(release.archive?.url).toBe(
      `/v1/projects/${project.projectId}/config-archives/${release.config_tree_id}?commit=${sha}&agent=ops&scope=repo`,
    );
    const archive = store.objects.get(configArchiveKey(project.projectId, release.config_tree_id!));
    const dir = extract(archive!);
    expect(run('find', ['.', '-type', 'f'], dir).split('\n').map((path) => path.slice(2)).sort()).toEqual(release.files!.map(([path]) => path));
    for (const [path, , blob] of release.files!) expect(blobOf(join(dir, path))).toBe(blob);
    const agents = Object.entries(JSON.parse(release.compiled_governance!).agent).filter(([, agent]) => !(agent as { disable?: boolean }).disable).map(([name]) => name);
    // Only the session's agent: another agent it calls runs in its own session with its own release.
    expect(agents.sort()).toEqual(['ops']);

    // A file the agent does not use leaves the release as it is; a file beside its tool moves it.
    const still = await buildConfigRelease(project, commit({ 'src/app.ts': 'console.log(2)\n', 'shared/unlinked.md': 'Edited.\n' }, 'unrelated'), 'repo-agent:ops', { store });
    expect(still.release_id).toBe(release.release_id);
    const moved = await buildConfigRelease(project, commit({ 'ops/tools/template.md': '# Report v2\n' }, 'template'), 'repo-agent:ops', { store });
    expect(moved.release_id).not.toBe(release.release_id);

    // The archive route rebuilds the tree from the URL's commit, agent and scope when the store misses it.
    const mirror = await refreshMirror(project);
    const url = new URL(release.archive!.url, 'http://api.invalid');
    const variant = archiveQueryVariant(url.searchParams.get('agent'), url.searchParams.get('scope'));
    expect(variant).toBe('repo-agent:ops');
    const served = await serveConfigArchive(project, release.config_tree_id!, async () => mirror, async () => mirror, { store: new MemoryConfigArchiveStore(), publicOverride: null }, url.searchParams.get('commit'), variant);
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer()).equals(archive!)).toBe(true);
    // The same agent's `exact` release is another tree: the URL without its scope names nothing.
    const unscoped = await serveConfigArchive(project, release.config_tree_id!, async () => mirror, async () => mirror, { store: new MemoryConfigArchiveStore(), publicOverride: null }, url.searchParams.get('commit'), archiveQueryVariant('ops', null));
    expect(unscoped.status).toBe(404);
  });

  test('an unknown selected agent produces no release and names the reason', async () => {
    const sha = seed();
    const release = await buildConfigRelease(project, sha, 'agent:ghost', { store });
    expect(release.release_id).toBeNull();
    expect(release.archive).toBeNull();
    expect(release.reason).toContain('compiled governance failed');
  });

  // 2026-10-05: a pi project with no OpenCode config dir got a governance-only
  // release, and pi lost its root skills.
  test('a commit releases its whole tree, with no config dir named', async () => {
    const sha = commit(
      {
        'kortix.yaml': MANIFEST('first'),
        'skills/demo/SKILL.md': '---\nname: demo\n---\nDemo skill.\n',
        'harnesses/pi/skills/native/SKILL.md': '---\nname: native\n---\nA pi skill.\n',
      },
      'pi only',
    );
    const release = await buildConfigRelease(project, sha, 'project', { store });
    expect(release.reason).toBeNull();
    expect(release.release_id).toMatch(/^[0-9a-f]{64}$/);
    expect(release.archive).not.toBeNull();
    expect(release.config_dir).toBeNull();
    expect(release.files!.map(([path]) => path)).toEqual(['harnesses/pi/skills/native/SKILL.md', 'kortix.yaml', 'skills/demo/SKILL.md']);
  });

  // Prod 2026-10-02: the meta coordinator's box has no project checkout and its
  // image has no `bun`. It was assigned the `project` release, could not install
  // the tool dependencies, and its failures quarantined that release for every
  // session of the project.
  test('the meta variant is the platform governance alone, whatever the tree holds', async () => {
    const first = await buildConfigRelease(project, seed(), 'mykortix', { store });
    expect(first.compiled_governance).toBe(buildMyKortixConfig());
    expect(first.release_id).toBe(configReleaseId(null, first.compiled_governance_etag));
    expect(first.config_dir).toBeNull();
    expect(first.config_tree_id).toBeNull();
    expect(first.archive).toBeNull();
    expect(first.files).toBeNull();
    expect(first.reason).toBeNull();
    expect(toDescriptor(first, { repositoryAccess: true }).archive).toBeNull();

    const moved = commit({ 'tools/hello.ts': 'export default { changed: true }\n' }, 'tool change');
    expect((await buildConfigRelease(project, moved, 'mykortix', { store })).release_id).toBe(first.release_id);
  });

  test('a repository over the archive limit keeps its release; only the archive is withheld', async () => {
    const sha = commit(
      {
        'kortix.yaml': MANIFEST('first'),
        // Random bytes do not compress: 64 KiB stays over the 32 KiB test cap.
        'data/blob.bin': randomBytes(64 * 1024),
      },
      'huge',
    );
    const release = await buildConfigRelease(project, sha, 'project', { store, archiveLimit: 32 * 1024 });
    const mirror = await refreshMirror(project);
    const tree = run('git', ['rev-parse', `${sha}^{tree}`], mirror);
    expect(release.config_tree_id).toBe(tree);
    expect(release.release_id).toBe(configReleaseId(tree, release.compiled_governance_etag));
    expect(release.archive).toBeNull();
    expect(release.reason).toBeNull();
    expect(release.files!.map(([path]) => path)).toContain('data/blob.bin');
    expect(release.archive_reason).toContain(`exceeds the ${32 * 1024}-byte config archive limit`);
    expect(release.archive_reason).toContain('`kortix validate` lists the largest files');
    expect(store.objects.size).toBe(0);
    // The answer is a fact of the commit: every box's descriptor request (one
    // per minute per box) must not rebuild and gzip the whole tree again.
    expect(await buildConfigRelease(project, sha, 'project', { store, archiveLimit: 32 * 1024 })).toBe(release);

    // v3: the release, no archive. v2: no release and the reason, because a v2
    // daemon reads `archive: null` as governance only.
    const v3 = toDescriptor(release, { repositoryAccess: true, format: 'config-release-v3' });
    expect(v3).toMatchObject({ format: 'config-release-v3', release_id: release.release_id, archive: null, reason: null });
    expect(v3.files).toEqual(release.files);
    expect('archive_reason' in v3).toBe(false);
    const v2 = toDescriptor(release, { repositoryAccess: true, format: 'config-release-v2' });
    expect(v2).toMatchObject({ format: 'config-release-v2', release_id: null, files: null, archive: null });
    expect(v2.reason).toBe(release.archive_reason!);

    await expect(buildConfigArchive(mirror, release.config_tree_id!, 1024)).rejects.toBeInstanceOf(
      ConfigArchiveTooLargeError,
    );
  });

  test('an agent variant over the archive limit lists its composed tree', async () => {
    const sha = commit(
      {
        'kortix.yaml': MANIFEST('first'),
        'data/blob.bin': randomBytes(64 * 1024),
        '.gitattributes': 'assets/** export-ignore\n',
        'assets/skip.bin': randomBytes(1024),
      },
      'huge composed',
    );
    const release = await buildConfigRelease(project, sha, 'project', { store, archiveLimit: 32 * 1024 });
    const paths = release.files!.map(([path]) => path);
    expect(release.archive).toBeNull();
    expect(paths).toContain('data/blob.bin');
    expect(paths.some((path) => path.startsWith('assets/'))).toBe(false);
    expect(release.release_id).toBe(configReleaseId(release.config_tree_id!, release.compiled_governance_etag));
  });

  test('a store failure still returns a complete descriptor', async () => {
    const sha = seed();
    store.failWith = new Error('store down');
    const release = await buildConfigRelease(project, sha, 'project', { store });
    expect(release.release_id).toMatch(/^[0-9a-f]{64}$/);
    expect(release.archive?.bytes).toBeGreaterThan(0);
    expect(release.files?.length).toBe(6);
  });

  test('caches by (project, commit, variant)', async () => {
    const sha = seed();
    const first = await buildConfigRelease(project, sha, 'project', { store });
    const second = await buildConfigRelease(project, sha, 'project', { store });
    expect(second).toBe(first);
    expect(store.puts).toBe(1);
    const other = await buildConfigRelease(project, sha, 'agent:kortix', { store });
    expect(other).not.toBe(first);
  });

  test('every descriptor follows the base branch and carries its archive', async () => {
    // There is no second mode. A session that edited its own config under
    // /workspace still receives the base branch's release; its edits reach the
    // box only once they are pushed to the base branch.
    const sha = seed();
    const release = await buildConfigRelease(project, sha, 'project', { store });
    const descriptor = toDescriptor(release);
    expect(descriptor.mode).toBe('follow-base');
    expect(descriptor.archive).toEqual(release.archive);
    expect(descriptor.files).toEqual(release.files);
    expect(descriptor.compiled_governance).toBe(release.compiled_governance);
  });

  test('a session without repository access and no project tool gets governance and no archive', async () => {
    const sha = seed();
    const release = await buildConfigRelease(project, sha, 'agent:reviewer', { store });
    const descriptor = toDescriptor(release, { repositoryAccess: false });
    expect(descriptor.archive).toBeNull();
    expect(descriptor.files).toBeNull();
    expect(descriptor.config_tree_id).toBeNull();
    expect(descriptor.release_id).toBe(configReleaseId(null, release.compiled_governance_etag));
    expect(descriptor.reason).toBe('repository access withheld');
    expect(descriptor.compiled_governance).toBe(release.compiled_governance);
    expect(descriptor.compiled_governance_etag).toBe(release.compiled_governance_etag);
  });

  test('a release that was not built stays no release for a session without repository access', () => {
    const governance = '{"agent":{}}';
    const notBuilt = {
      release_id: null,
      source_commit: 'c'.repeat(40),
      config_dir: null,
      config_tree_id: null,
      archive: null,
      files: null,
      compiled_governance: governance,
      compiled_governance_etag: 'e'.repeat(16),
    };
    // The tree threads were busy, and the agent's files were over the cap.
    for (const release of [
      { ...notBuilt, reason: 'another release of this project is being built', deferred: true as const },
      { ...notBuilt, reason: 'the files of the agent exceed the 32-byte config archive limit' },
    ]) {
      const descriptor = toDescriptor(release, { repositoryAccess: false });
      expect(descriptor.release_id).toBeNull();
      expect(descriptor.reason).toBe(release.reason);
      expect(descriptor.files).toBeNull();
      expect(descriptor.archive).toBeNull();
      expect('deferred' in descriptor).toBe(false);
    }
  });

  test('a whole-tree release given to a session without repository access loses its files', async () => {
    const sha = seed();
    const release = await buildConfigRelease(project, sha, 'project', { store });
    const descriptor = toDescriptor(release, { repositoryAccess: false });
    expect(descriptor.files).toBeNull();
    expect(descriptor.archive).toBeNull();
    expect(descriptor.config_tree_id).toBeNull();
    expect(descriptor.release_id).toBe(configReleaseId(null, release.compiled_governance_etag));
  });
});

describe('configReleaseId', () => {
  test('is null only when both parts are null', () => {
    expect(configReleaseId(null, null)).toBeNull();
    expect(configReleaseId(null, 'e'.repeat(16))).toBe(createHash('sha256').update(`:${'e'.repeat(16)}`).digest('hex'));
    expect(configReleaseId('t'.repeat(40), null)).toBe(createHash('sha256').update(`${'t'.repeat(40)}:`).digest('hex'));
  });
});

describe('mirror helpers', () => {
  test('isTreeObject accepts a tree and rejects a blob, a commit, and junk', async () => {
    const sha = seed();
    const mirror = await refreshMirror(project);
    const tree = run('git', ['rev-parse', `${sha}:agents`], mirror);
    const blob = run('git', ['rev-parse', `${sha}:kortix.yaml`], mirror);
    expect(await isTreeObject(mirror, tree)).toBe(true);
    expect(await isTreeObject(mirror, blob)).toBe(false);
    expect(await isTreeObject(mirror, sha)).toBe(false);
    expect(await isTreeObject(mirror, 'f'.repeat(40))).toBe(false);
    expect(await isTreeObject(mirror, 'HEAD')).toBe(false);
    expect((await listConfigFiles(mirror, tree)).length).toBe(2);
  });
});

describe('storeConfigArchive — publish then bound retention', () => {
  const project = '0b7c9f1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e';
  const key = (n: string) => configArchiveKey(project, n.repeat(40));

  test('a new archive prunes the project down to the retention bound', async () => {
    const store = new MemoryConfigArchiveStore();
    for (const n of ['1', '2', '3']) {
      expect(await storeConfigArchive(store, project, key(n), Buffer.from(n), { keep: 2 })).toBe('created');
    }
    expect([...store.objects.keys()]).toEqual([key('2'), key('3')]);
  });

  test('an archive that was already published prunes nothing', async () => {
    const store = new MemoryConfigArchiveStore();
    await storeConfigArchive(store, project, key('1'), Buffer.from('1'), { keep: 1 });
    await storeConfigArchive(store, project, key('2'), Buffer.from('2'), { keep: 1 });
    const pruned: string[] = [];
    store.pruneProject = async (...args) => {
      pruned.push(String(args[1]));
      return [];
    };
    expect(await storeConfigArchive(store, project, key('2'), Buffer.from('2'), { keep: 1 })).toBe('exists');
    expect(pruned).toEqual([]);
  });

  test('keep 0 hands retention to the bucket lifecycle rule: nothing is listed or deleted', async () => {
    const store = new MemoryConfigArchiveStore();
    let pruned = 0;
    store.pruneProject = async () => {
      pruned += 1;
      return [];
    };
    for (const n of ['1', '2', '3']) {
      await storeConfigArchive(store, project, key(n), Buffer.from(n), { keep: 0 });
    }
    expect(pruned).toBe(0);
    expect(store.objects.size).toBe(3);
  });

  test('a prune failure never fails the publish', async () => {
    const store = new MemoryConfigArchiveStore();
    store.pruneProject = async () => {
      throw new Error('list refused');
    };
    expect(await storeConfigArchive(store, project, key('1'), Buffer.from('1'), { keep: 2 })).toBe('created');
    expect(store.objects.size).toBe(1);
  });

  test('a store failure is reported, never thrown', async () => {
    const store = new MemoryConfigArchiveStore();
    store.failWith = new Error('store down');
    expect(await storeConfigArchive(store, project, key('1'), Buffer.from('1'), { keep: 2 })).toBe('failed');
  });
});

describe('view releases (Drive-style Access Plan A5.1)', () => {
  const everything = { key: 'a'.repeat(64), principal: 'agent:kortix', readable: () => true, closed: null, readsProject: true };

  test('a view is built from a config volume version only: a git commit gives no release, and a view variant without its view builds nothing', async () => {
    const sha = seed();
    const release = await buildConfigRelease(project, sha, 'view:kortix', { store, view: everything });
    expect(release).toMatchObject({ release_id: null, files: null, archive: null, compiled_governance: null });
    expect(release.reason).toBe('a view release is built from a config volume version only');
    expect(store.objects.size).toBe(0);
    await expect(buildConfigRelease(project, sha, 'view:kortix', { store })).rejects.toThrow('the view:kortix release is built only with its view');
    await expect(buildConfigRelease(project, sha, 'view:*', { store })).rejects.toThrow('built only with its view');
  });

  test('a view release keeps its files for a session without repository access, as an agent release does', () => {
    const files: Array<[string, string, string]> = [['notes/plan.md', '100644', 'b'.repeat(64)]];
    const release = {
      release_id: 'r'.repeat(64),
      source_commit: 'c'.repeat(40),
      config_dir: null,
      config_tree_id: 't'.repeat(64),
      archive: { url: '/v1/projects/p/config-archives/t', bytes: 10 },
      files,
      compiled_governance: '{}',
      compiled_governance_etag: 'e'.repeat(16),
      reason: null,
      tools_only: true as const,
    };
    const descriptor = toDescriptor(release, { repositoryAccess: false });
    expect(descriptor.files).toEqual(files);
    expect(descriptor.config_tree_id).toBe(release.config_tree_id);
    expect(descriptor.release_id).toBe(release.release_id);
  });

  test("a view's archive URL names only its version: the route rebuilds the session's own view, never a variant the URL names", () => {
    const tree = 'f'.repeat(64);
    const version = `vc_${'0'.repeat(25)}1`;
    expect(volumeArchiveRoute('p', tree, version, 'view:kortix')).toBe(`/v1/projects/p/config-archives/${tree}?version=${version}`);
    expect(volumeArchiveRoute('p', tree, version, 'view:*')).toBe(`/v1/projects/p/config-archives/${tree}?version=${version}`);
    expect(volumeArchiveRoute('p', tree, version, 'agent:kortix')).toContain('&agent=kortix');
  });
});
