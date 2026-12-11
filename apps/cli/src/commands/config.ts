/**
 * `kortix config`: pull, push, log, diff and restore the workspace's config
 * (Config Volume Plan P4.7). Skills run the same commands on both kinds of
 * workspace:
 *
 * - Served from its config volume: `pull` writes the head's files and
 *   `.kortix/config-state.json` (the version and each file's sha256); `push` sends
 *   only the files whose hash changed and removes the files that are gone, as
 *   one version on the version pulled. When a file you changed also changed on
 *   the server (409 `config_conflict`), push keeps your file as `<path>.mine`,
 *   writes the server's, refreshes every unchanged file that moved, and exits
 *   1: merge, then push again. An agent's change that waits for a person
 *   prints its change request and exits 3.
 * - Config in git (409 `config_volume_off`): the folder is a git clone. `push`
 *   commits every change, pushes the session's branch (or `--branch`) and
 *   opens a change request; with nothing to commit, it still pushes commits
 *   the default branch lacks. `status` lists the changes push commits; `log`,
 *   `diff` and `restore` run git.
 */
import { existsSync, readdirSync } from 'node:fs';
import { fetchWorkspaceFileRaw } from '@kortix/sdk';
import { ApiError, type ApiClient } from '../api/client.ts';
import { withKortixScope } from '../api/sdk.ts';
import type { Auth } from '../api/auth.ts';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, resolveProjectContext, surfaceApiError, takeFlagBool, takeFlagValue, type CtxOpts } from '../command-helpers.ts';
import {
  keepMine,
  localChanges,
  MINE_SUFFIX,
  readLocal,
  readState,
  removeLocal,
  scanLocal,
  sha256,
  unsafeLocalPath,
  writeLocal,
  writeState,
  type ConfigState,
} from '../config-sync.ts';
import { runGit } from '../git-run.ts';
import { HeldChangeError } from '../held-change.ts';
import { pulledFolderTarget, recordPull } from '../config-folders.ts';
import { terminalName, terminalText } from '../terminal-text.ts';
import { C, help, status } from '../style.ts';

const HELP = help`Usage: kortix config <subcommand> [options]

The workspace's config (kortix.yaml, agents, skills, triggers, ...) as local
files you edit and push back, on a workspace served from its config volume
and on one whose config is in git alike.

Subcommands:
  pull [<dir>]                 Write the config into <dir> (default: .). On a
                               config volume: the head's files and
                               .kortix/config-state.json; your unpushed edits stay. In
                               git: a clone; in a clone, the default branch is
                               merged into yours, your edits kept.
  push [<dir>] [-m <message>]  Save your edits. On a config volume: only the
                               changed files, as one version on the version you
                               pulled. In git: commit, push the session branch
       [--branch <name>]       ($KORTIX_BRANCH_NAME, or --branch) and open a
                               change request as kortix cr open does.
  status [<dir>]               The files you changed since the pull (no network).
                               In git: the changes push commits.
  log [-n <count>]             The newest versions (default 20).
  diff [<version>] [<dir>]     A version's changes; without one, your local edits.
  restore <version> [<path>...] [-m <message>]
                               Restore paths (every path when none) to a version,
                               as one new version. In git: checks them out in
                               your clone; push saves them.

On a config volume, pull records the folder on this machine, beside the CLI
config (by its real path). Push and a later pull there take the workspace from
that record or --workspace, never from a file in the folder: a folder copied
from elsewhere (a zip, a shared drive) needs --workspace, and one whose
.kortix/config-state.json or .kortix/link.json names another workspace is
refused before anything is sent.

On a config volume, when files you changed also changed on the server, push
keeps yours as <path>${MINE_SUFFIX}, writes the server's, and exits 1: merge them and
push again. A change that waits for a person prints its change request and
exits 3: an agent session's change, and, where Drive-style access is on, a
change to a path you may only read (a suggestion; a person with write accepts
it, kortix cr ls --suggestions). One such path holds the whole push. Pull then
writes only the files you may read: a file you may no longer read stays as you
pulled it, and is never counted as removed.

Options:
  --workspace <id>             Act on this workspace (default: linked/default).
  --host <name>                Use this logged-in host.
  --json                       Print the API answer (log, diff, push).
`;

type Ctx = { client: ApiClient; projectId: string; auth: Auth };

interface ConfigFileEntry {
  path: string;
  sha256: string | null;
}
interface VersionEntry {
  id: string;
  parent_id: string | null;
  author: { kind: string; id: string | null; label: string };
  message: string;
  created_at: string;
  paths: string[];
}
interface VersionList {
  versions: VersionEntry[];
  next_cursor: string | null;
  head: string;
}
interface VersionDetail {
  version: VersionEntry;
  files: ConfigFileEntry[];
  files_truncated: boolean;
  diff: Array<{ path: string; status: string; patch: string | null; patch_omitted: string | null }>;
}
interface Applied {
  status: 'applied';
  version: { id: string };
  noop: boolean;
}

const configBase = (ctx: Ctx) => `/workspaces/${encodeURIComponent(ctx.projectId)}/config`;
const codeOf = (err: unknown) => (err instanceof ApiError ? ((err.body as { code?: string } | null)?.code ?? null) : null);
const isVolumeOff = (err: unknown) => err instanceof ApiError && err.status === 409 && codeOf(err) === 'config_volume_off';
/** The most file reads one pull or conflict runs at once. */
const READS_AT_ONCE = 8;

/** Every value this command prints passes through it: a path, a version, a message, git's output (`terminal-text.ts`). */
const shown = terminalText;

/** Every string inside `value`, terminal-safe, in place; a string itself is returned filtered. */
function shownDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return shown(value);
  if (value === null || typeof value !== 'object' || depth > 8) return value;
  const node = value as Record<string, unknown>;
  for (const key of Object.keys(node)) node[key] = shownDeep(node[key], depth + 1);
  return value;
}

/**
 * `surfaceApiError`, after the API's words are made terminal-safe: a refusal
 * can quote a path or a name a member wrote (its message, the files and
 * issues of its body, a held change's answer).
 */
function surface(err: unknown): number {
  if (err instanceof Error) err.message = shown(err.message);
  if (err instanceof ApiError) err.body = shownDeep(err.body);
  if (err instanceof HeldChangeError) shownDeep(err.answer);
  return surfaceApiError(err);
}

/** An error line; its text can name a path or a message someone else wrote, so it prints terminal-safe. */
function fatal(message: string): number {
  process.stderr.write(`${status.err(shown(message))}\n`);
  return 1;
}

/** Each of `items` through `work`, at most `limit` at once, in order. */
async function inBatches<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index]!);
    }
  });
  await Promise.all(lanes);
  return out;
}

/** The bytes of `path` at `ref` (the raw file route), through the SDK as the CLI's own credential. */
async function fetchRaw(ctx: Ctx, path: string, ref: string): Promise<Uint8Array> {
  const blob = await withKortixScope(ctx.auth, () => fetchWorkspaceFileRaw(ctx.projectId, path, ref));
  return new Uint8Array(await blob.arrayBuffer());
}

/** The head and its files; null when the workspace keeps its config in git. */
async function headFiles(ctx: Ctx): Promise<{ head: string; files: ConfigFileEntry[] } | null> {
  let list: VersionList;
  try {
    list = await ctx.client.get<VersionList>(`${configBase(ctx)}/versions?limit=1`);
  } catch (err) {
    if (isVolumeOff(err)) return null;
    throw err;
  }
  const detail = await ctx.client.get<VersionDetail>(`${configBase(ctx)}/versions/${encodeURIComponent(list.head)}`);
  if (detail.files_truncated) throw new Error('The config holds more than 1,000 files: kortix config reads at most 1,000.');
  return { head: list.head, files: detail.files };
}

/** Bring `dir` to `head`: write each file that moved and that you did not change; a file both changed keeps yours as .mine. */
async function syncTo(ctx: Ctx, dir: string, head: string, allFiles: ConfigFileEntry[], state: ConfigState | null, named: ReadonlySet<string> = new Set()) {
  // A path the CLI does not write (`..`, `.git`, its own files, a link out of
  // the folder) is skipped and named: neither written nor recorded, so a push
  // neither sends nor removes it.
  const skipped = new Set<string>();
  const safe = (path: string) => (unsafeLocalPath(dir, path) ? (skipped.add(path), false) : true);
  const files = allFiles.filter((file) => safe(file.path));
  const force = new Set([...named].filter(safe));
  const local = scanLocal(dir);
  const result = { written: 0, kept: [] as string[], conflicts: [] as string[], removed: 0, skipped: [] as string[], hidden: [] as string[] };
  const hashes: Record<string, string> = {};
  const toFetch: string[] = [];
  for (const file of files) {
    const mine = local.get(file.path);
    const base = state?.files[file.path];
    const editedLocally = mine !== undefined && mine !== base;
    if (force.has(file.path)) {
      if (keepMine(dir, file.path)) result.conflicts.push(file.path);
      toFetch.push(file.path);
    } else if (mine !== undefined && file.sha256 !== null && mine === file.sha256) {
      hashes[file.path] = mine;
    } else if (editedLocally && (file.sha256 === null || file.sha256 !== base) && state) {
      // Changed on both sides: yours stays beside the server's.
      if (keepMine(dir, file.path)) result.conflicts.push(file.path);
      toFetch.push(file.path);
    } else if (editedLocally && state) {
      // Yours only: it stays, and push sends it.
      result.kept.push(file.path);
      hashes[file.path] = file.sha256 ?? base ?? '';
    } else {
      toFetch.push(file.path);
    }
  }
  const fetched = await inBatches(toFetch, READS_AT_ONCE, (path) => fetchRaw(ctx, path, head));
  toFetch.forEach((path, i) => {
    writeLocal(dir, path, fetched[i]!);
    hashes[path] = sha256(fetched[i]!);
    result.written += 1;
  });
  const atHead = new Set(allFiles.map((f) => f.path));
  const gone: string[] = [];
  for (const path of [...Object.keys(state?.files ?? {}), ...force]) {
    if (atHead.has(path) || !safe(path)) continue;
    if (force.has(path)) {
      if (keepMine(dir, path)) result.conflicts.push(path);
      removeLocal(dir, path);
      result.removed += 1;
    } else if (local.get(path) === state?.files[path]) {
      gone.push(path);
    } else if (local.has(path)) {
      result.kept.push(path);
    }
  }
  const hiddenNow = state && gone.length ? await hiddenSince(ctx, state.version, gone) : new Set<string>();
  for (const path of gone) {
    if (hiddenNow.has(path)) {
      // Hidden, not removed: the file stays as pulled, and its hash stays, so push neither sends nor removes it.
      hashes[path] = state!.files[path]!;
      result.hidden.push(path);
    } else {
      removeLocal(dir, path);
      result.removed += 1;
    }
  }
  result.skipped = [...skipped].sort();
  return { ...result, state: { workspace_id: ctx.projectId, version: head, files: hashes } satisfies ConfigState };
}

/**
 * The paths of `paths` (each pulled at `version`, absent at the head) that the
 * caller may not read now. With `path_access` on, a version's file list holds
 * only the paths the caller may read (Drive-style Access Plan A4.3): a path
 * that the pulled version no longer lists to them is hidden, not removed. A
 * path the pulled version still lists was removed at a later version. When the
 * pulled version cannot be read, or its list is cut, no path counts as hidden:
 * the pull removes them as before.
 */
async function hiddenSince(ctx: Ctx, version: string, paths: string[]): Promise<Set<string>> {
  let detail: VersionDetail;
  try {
    detail = await ctx.client.get<VersionDetail>(`${configBase(ctx)}/versions/${encodeURIComponent(version)}`);
  } catch {
    return new Set();
  }
  if (detail.files_truncated) return new Set();
  const listed = new Set(detail.files.map((file) => file.path));
  return new Set(paths.filter((path) => !listed.has(path)));
}

// ─── volume ──────────────────────────────────────────────────────────────────

async function volumePull(ctx: Ctx, dir: string, at: { head: string; files: ConfigFileEntry[] }): Promise<number> {
  const state = readState(dir);
  if (state && state.workspace_id !== ctx.projectId) return fatal(`${dir} holds the config of workspace ${state.workspace_id}. Pull into another folder.`);
  // A first pull writes only into an empty folder: it never takes over files it did not write.
  if (!state && existsSync(dir) && readdirSync(dir).length > 0) {
    return fatal(`${dir} is not empty. Pull into a new folder, or into the folder you pulled before.`);
  }
  const synced = await syncTo(ctx, dir, at.head, at.files, state);
  writeState(dir, synced.state);
  try {
    // This machine's record, never a file in the folder, names its workspace for push and ship.
    recordPull(dir, ctx.projectId);
  } catch (err) {
    process.stderr.write(`${status.warn(`This pull is not recorded on this machine (${shown((err as Error).message)}): push and ship there need --workspace ${shown(ctx.projectId)}.`)}\n`);
  }
  process.stdout.write(`${status.ok(`Pulled version ${shown(at.head)}`)}: ${synced.written} written, ${synced.removed} removed, ${synced.kept.length} of your edits kept.\n`);
  if (synced.conflicts.length) {
    process.stdout.write(`  ${status.warn(`Changed on both sides; yours are in <path>${MINE_SUFFIX}:`)} ${synced.conflicts.map(shown).join(', ')}\n`);
  }
  reportSkipped(synced.skipped);
  reportHidden(synced.hidden);
  return 0;
}

/** The server paths a pull did not write here, named once. */
function reportSkipped(paths: string[]): void {
  if (!paths.length) return;
  process.stderr.write(
    `  ${status.warn(`Not written here (a path the CLI does not write, or a link out of the folder):`)} ${paths.map(shown).join(', ')}\n`,
  );
}

/** The pulled files the caller may not read now: left in place, never reported as removed. */
function reportHidden(paths: string[]): void {
  if (!paths.length) return;
  process.stderr.write(`  ${status.warn('Not in the config you may read now, so left here as it was:')} ${[...paths].sort().map(shown).join(', ')}\n`);
}

async function volumePush(ctx: Ctx, dir: string, message: string | undefined, json: boolean): Promise<number> {
  const state = readState(dir);
  if (!state) return fatal(`No pulled config in ${dir}: run kortix config pull first.`);
  if (state.workspace_id !== ctx.projectId) return fatal(`${dir} holds the config of workspace ${state.workspace_id}.`);
  const local = scanLocal(dir);
  const { written, removed } = localChanges(state, local);
  if (!written.length && !removed.length) {
    process.stdout.write(`Nothing to push: the files equal version ${shown(state.version)}.\n`);
    return 0;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const files: Array<{ path: string; content: string }> = [];
  for (const path of written) {
    try {
      files.push({ path, content: decoder.decode(readLocal(dir, path)) });
    } catch {
      return fatal(`${path} is not UTF-8 text: the config holds text files only.`);
    }
  }
  const body = { files, removes: removed, base: state.version, message: message ?? `Edit ${written.length + removed.length} config file(s)` };
  let result: Applied;
  try {
    result = await ctx.client.post<Applied>(`${configBase(ctx)}/changes`, body);
  } catch (err) {
    if (err instanceof ApiError && err.status === 409 && codeOf(err) === 'config_conflict') return volumeConflict(ctx, dir, state, err);
    return surface(err);
  }
  if (json) emitJson(result);
  const next: ConfigState = { ...state, version: result.version.id, files: { ...state.files } };
  for (const path of written) next.files[path] = local.get(path)!;
  for (const path of removed) delete next.files[path];
  writeState(dir, next);
  if (!json) {
    process.stdout.write(
      result.noop
        ? `Nothing changed: the config already holds these files (version ${shown(result.version.id)}).\n`
        : `${status.ok(`Saved version ${shown(result.version.id)}`)}: ${written.length} written, ${removed.length} removed.\n`,
    );
  }
  return 0;
}

/** 409 `config_conflict`: keep each named file as .mine, write the server's, refresh the rest; exit 1. */
async function volumeConflict(ctx: Ctx, dir: string, state: ConfigState, err: ApiError): Promise<number> {
  const named = ((err.body as { files?: string[] } | null)?.files ?? []).filter((path) => typeof path === 'string');
  const at = await headFiles(ctx);
  if (!at) return surface(err);
  const synced = await syncTo(ctx, dir, at.head, at.files, state, new Set(named));
  writeState(dir, synced.state);
  reportSkipped(synced.skipped);
  reportHidden(synced.hidden);
  const paths = [...new Set(synced.conflicts)].sort();
  process.stderr.write(
    `${status.err(`${named.length} file(s) changed on the server since version ${shown(state.version)}: ${named.map(shown).join(', ')}.`)}\n` +
      `  Yours are in <path>${MINE_SUFFIX} (${paths.map(shown).join(', ') || 'none'}); the server's are in place (version ${shown(at.head)}).\n` +
      `  Merge them, then run ${C.cyan}kortix config push${C.reset} again.\n`,
  );
  return 1;
}

async function volumeStatus(dir: string): Promise<number> {
  const state = readState(dir);
  if (!state) return fatal(`No pulled config in ${dir}: run kortix config pull first.`);
  const { written, removed } = localChanges(state, scanLocal(dir));
  process.stdout.write(`Pulled at version ${shown(state.version)}.\n`);
  if (!written.length && !removed.length) {
    process.stdout.write('No local changes.\n');
    return 0;
  }
  for (const path of written) process.stdout.write(`  ${state.files[path] === undefined ? 'added   ' : 'changed '} ${terminalName(path)}\n`);
  for (const path of removed) process.stdout.write(`  removed  ${terminalName(path)}\n`);
  return 0;
}

async function volumeLog(ctx: Ctx, count: number, json: boolean): Promise<number> {
  const list = await ctx.client.get<VersionList>(`${configBase(ctx)}/versions?limit=${count}`);
  if (json) {
    emitJson(list);
    return 0;
  }
  for (const v of list.versions) {
    const head = v.id === list.head ? ` ${C.green}(head)${C.reset}` : '';
    process.stdout.write(`${shown(v.id)}${head}  ${shown(v.created_at)}  ${shown(v.author.label)}\n    ${shown(v.message.split('\n')[0] ?? '')}\n`);
  }
  return 0;
}

async function volumeDiff(ctx: Ctx, version: string, json: boolean): Promise<number> {
  const detail = await ctx.client.get<VersionDetail>(`${configBase(ctx)}/versions/${encodeURIComponent(version)}`);
  if (json) {
    emitJson(detail);
    return 0;
  }
  process.stdout.write(`${shown(detail.version.id)}  ${shown(detail.version.author.label)}  ${shown(detail.version.message.split('\n')[0] ?? '')}\n`);
  for (const file of detail.diff) {
    process.stdout.write(`\n${C.bold}${shown(file.status)} ${shown(file.path)}${C.reset}\n`);
    process.stdout.write(file.patch !== null ? shown(file.patch) : `(no patch: ${shown(String(file.patch_omitted))})\n`);
  }
  return 0;
}

async function volumeRestore(ctx: Ctx, version: string, paths: string[], message: string | undefined): Promise<number> {
  let result: Applied;
  try {
    result = await ctx.client.post<Applied>(`${configBase(ctx)}/restore`, { version, ...(paths.length ? { paths } : {}), ...(message ? { message } : {}) });
  } catch (err) {
    return surface(err);
  }
  process.stdout.write(
    result.noop
      ? `Nothing changed: the head already holds version ${shown(version)} there.\n`
      : `${status.ok(`Saved version ${shown(result.version.id)}`)}. Run ${C.cyan}kortix config pull${C.reset} to bring your copy to it.\n`,
  );
  return 0;
}

// ─── git ─────────────────────────────────────────────────────────────────────

const isGitClone = (dir: string) => runGit(dir, ['rev-parse', '--is-inside-work-tree']).stdout.trim() === 'true';

/** Run git and print what it printed, terminal-safe: commit messages and file text are anyone's words. */
function gitShown(dir: string, args: string[]): number {
  const ran = runGit(dir, args, { maxBuffer: 256 * 1024 * 1024 });
  if (ran.error) {
    process.stderr.write(`${status.err(`Could not run git: ${ran.error.message}`)}\n`);
    return 1;
  }
  process.stdout.write(shown(ran.stdout));
  process.stderr.write(shown(ran.stderr));
  return ran.ok ? 0 : 1;
}

/** Run git, print its output terminal-safe (branch and file names are anyone's words), and say whether it worked. */
const gitOrFail = (dir: string, args: string[]): boolean => gitShown(dir, args) === 0;

/** A `git status --porcelain` code as the word `kortix config status` prints, padded to one width. */
function gitChange(code: string): string {
  if (code.includes('U') || code === 'AA' || code === 'DD') return 'conflict';
  if (code === '??' || code.includes('A')) return 'added   ';
  return code.includes('D') ? 'removed ' : 'changed ';
}

/** A clone's uncommitted changes, the ones `kortix config push` commits, with no network. */
function gitStatus(dir: string): number {
  const ran = runGit(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames']);
  if (ran.error || !ran.ok) return fatal(`Could not run git status: ${ran.error?.message ?? ran.stderr.trim()}`);
  const branch = runGit(dir, ['branch', '--show-current']).stdout.trim();
  process.stdout.write(`Git clone${branch ? ` on branch ${shown(branch)}` : ''}.\n`);
  // -z: each entry is `XY <path>` and a NUL; git quotes no name, so each is printed terminal-safe.
  const entries = ran.stdout.split('\0').filter(Boolean);
  if (!entries.length) {
    process.stdout.write('No local changes.\n');
    return 0;
  }
  for (const entry of entries) process.stdout.write(`  ${gitChange(entry.slice(0, 2))} ${terminalName(entry.slice(3))}\n`);
  return 0;
}

/**
 * A clone: the remote's default branch (`origin HEAD`) merged into the branch
 * checked out, a session branch with no upstream included; a fast-forward when
 * it can be. Unsaved edits are kept (`--autostash`). A conflict stops with
 * git's message and exit 1. Otherwise, a clone of the workspace.
 */
async function gitPull(dir: string, opts: CtxOpts, projectId: string): Promise<number> {
  if (isGitClone(dir)) return gitOrFail(dir, ['pull', '--no-rebase', '--ff', '--autostash', 'origin', 'HEAD']) ? 0 : 1;
  const { projectsClone } = await import('./projects.ts');
  return projectsClone(projectId, dir, opts.hostArg, { captureGit: true });
}

/**
 * Commit every change, push the session branch (`--branch`, else
 * `KORTIX_BRANCH_NAME`, else `KORTIX_SESSION_ID`), and open its change request
 * with `kortix cr open` itself: the same request, the same retries, and the
 * same line that says what happens next.
 */
async function gitPush(opts: CtxOpts, dir: string, message: string | undefined, branchFlag: string | undefined, json: boolean): Promise<number> {
  if (!isGitClone(dir)) return fatal(`${dir} is no git clone of the workspace: run kortix config pull first.`);
  const branch = branchFlag ?? (process.env.KORTIX_BRANCH_NAME || process.env.KORTIX_SESSION_ID);
  if (!branch) return fatal('This workspace keeps its config in git: push needs a branch. Run it in a session, or pass --branch <name>.');
  if (!gitOrFail(dir, ['checkout', '-B', branch])) return 1;
  if (!gitOrFail(dir, ['add', '-A'])) return 1;
  let subject = message;
  if (runGit(dir, ['diff', '--cached', '--quiet']).ok) {
    // Nothing to commit, but commits the default branch lacks still go: one made by hand, or one whose
    // push failed. A merged request's commits are on the default branch: a merge never squashes.
    if (!gitOrFail(dir, ['fetch', '-q', 'origin', 'HEAD'])) return 1;
    if (runGit(dir, ['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD']).ok) {
      process.stdout.write('Nothing to push: no changes to commit.\n');
      return 0;
    }
    // A commit subject is anyone's words, and the request stores and prints it as its title.
    subject ??= shown(runGit(dir, ['log', '-1', '--format=%s']).stdout.trim()) || 'Edit the config';
    process.stdout.write('No changes to commit: pushing the commits the default branch lacks.\n');
  } else {
    subject ??= 'Edit the config';
    if (!gitOrFail(dir, ['commit', '-m', subject])) return 1;
  }
  // The clone's own git auth: `kortix config pull` clones through the Kortix git proxy and sets a credential
  // helper for that one URL. The CLI never hands its token to the remote a local checkout names.
  if (!gitOrFail(dir, ['push', 'origin', `HEAD:refs/heads/${branch}`])) return 1;
  const { crOpen } = await import('./cr.ts');
  return crOpen(['--head', branch, '--title', subject.split('\n')[0]!], opts, json);
}

// ─── dispatch ────────────────────────────────────────────────────────────────

/** Is the workspace served from its config volume? Null when the call failed (printed). */
async function volumeMode(ctx: Ctx): Promise<boolean | null> {
  try {
    await ctx.client.get<VersionList>(`${configBase(ctx)}/versions?limit=1`);
    return true;
  } catch (err) {
    if (isVolumeOff(err)) return false;
    surface(err);
    return null;
  }
}

/** For `kortix ship`: is the workspace served from its config volume? The probe `config push` runs; null when it failed (printed). */
export function servedFromConfigVolume(client: ApiClient, auth: Auth, projectId: string): Promise<boolean | null> {
  return volumeMode({ client, auth, projectId });
}

/** For `kortix ship`: `kortix config push` of `dir`, with its output and exit codes (1 refused or a conflict, 3 held). */
export function pushPulledConfig(client: ApiClient, auth: Auth, projectId: string, dir: string, message: string | undefined): Promise<number> {
  return volumePush({ client, auth, projectId }, dir, message, false);
}

export async function runConfig(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;
  const sub = argv[0];
  const rest = argv.slice(1);
  let projectFlag: string | undefined;
  let hostFlag: string | undefined;
  let message: string | undefined;
  let branch: string | undefined;
  let count: string | undefined;
  let json = false;
  try {
    projectFlag = takeFlagValue(rest, ['--workspace', '--project']);
    hostFlag = takeFlagValue(rest, ['--host']);
    message = takeFlagValue(rest, ['-m', '--message']);
    branch = takeFlagValue(rest, ['--branch']);
    count = takeFlagValue(rest, ['-n', '--limit']);
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const unknown = rest.filter((arg) => arg.startsWith('-'));
  if (unknown.length) return fail(`Unknown option ${unknown[0]}. Run kortix config --help.`);
  if (!['pull', 'push', 'status', 'log', 'diff', 'restore'].includes(sub ?? '')) {
    process.stderr.write(`${status.err(sub ? `unknown subcommand "${shown(sub)}"` : 'Pass a subcommand.')}\n\n${HELP}`);
    return 2;
  }
  if (sub === 'status') {
    const dir = rest[0] ?? '.';
    return !readState(dir) && isGitClone(dir) ? gitStatus(dir) : volumeStatus(dir);
  }

  // A folder `pull` wrote from a config volume: the workspace is --workspace or this
  // machine's record of that pull, never the folder's own files (config-folders.ts).
  let projectArg = projectFlag;
  if (sub === 'pull' || sub === 'push') {
    const dir = rest[0] ?? '.';
    let pulledState: ConfigState | null = null;
    try {
      pulledState = readState(dir);
    } catch {
      // Not a state file `pull` wrote: the command reports it where it reads it, as before.
    }
    if (pulledState) {
      const target = pulledFolderTarget(dir, pulledState.workspace_id, projectFlag, { folder: dir, command: `kortix config ${sub}`, verb: sub });
      if (!target.ok) return fatal(target.line);
      projectArg = target.workspaceId;
    }
  }
  const opts: CtxOpts = { projectArg, hostArg: hostFlag, onePrincipal: true };
  const resolved = await resolveProjectContext(opts);
  if (!resolved) return 1;
  const ctx: Ctx = { client: resolved.client, projectId: resolved.projectId, auth: resolved.auth };

  try {
    switch (sub) {
      case 'pull': {
        const dir = rest[0] ?? '.';
        const at = await headFiles(ctx);
        return at ? volumePull(ctx, dir, at) : gitPull(dir, opts, ctx.projectId);
      }
      case 'push': {
        const dir = rest[0] ?? '.';
        const mode = await volumeMode(ctx);
        if (mode === null) return 1;
        return mode ? volumePush(ctx, dir, message, json) : gitPush(opts, dir, message, branch, json);
      }
      case 'log': {
        const n = count ? Number.parseInt(count, 10) : 20;
        if (!Number.isInteger(n) || n < 1 || n > 100) return fail('-n takes a count from 1 to 100.');
        const mode = await volumeMode(ctx);
        if (mode === null) return 1;
        return mode ? volumeLog(ctx, n, json) : gitShown('.', ['log', '--oneline', `-n${n}`]);
      }
      case 'diff': {
        const mode = await volumeMode(ctx);
        if (mode === null) return 1;
        if (!mode) return gitShown('.', ['diff', ...(rest[0] ? [rest[0]] : [])]);
        if (rest[0] && !rest[0].startsWith('vc_')) return volumeStatus(rest[0]);
        return rest[0] ? volumeDiff(ctx, rest[0], json) : volumeStatus('.');
      }
      case 'restore': {
        const version = rest[0];
        if (!version) return fail('Pass the version to restore: kortix config restore <version> [<path>...].');
        const mode = await volumeMode(ctx);
        if (mode === null) return 1;
        if (mode) return volumeRestore(ctx, version, rest.slice(1), message);
        if (!gitOrFail('.', ['checkout', version, '--', ...(rest.length > 1 ? rest.slice(1) : ['.'])])) return 1;
        process.stdout.write(`Restored in your clone. Run ${C.cyan}kortix config push${C.reset} to save it.\n`);
        return 0;
      }
    }
  } catch (err) {
    if (err instanceof ApiError) return surface(err);
    return fatal((err as Error).message);
  }
  return 2;
}
