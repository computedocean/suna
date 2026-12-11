/**
 * The Files names the config tree takes while `path_access` is on
 * (Drive-style Access Plan A2.1, PR6a; decision AD30, decided 2026-12-11).
 *
 * With `path_access` on, the Files tree's top folders `/Agents`, `/Skills`
 * and `/Config` show the workspace's config (projects/config-tree.ts). A
 * Drive folder a person could take for one of them in a listing would list
 * beside it: `agents`, `Agents.`, `/Ａgents`, `/Аgents` with a Cyrillic `А`,
 * a name with an invisible character or a combining mark in it. A leading
 * dot or underscore keeps a name distinct (`/.config`, `/_skills`). So:
 * - the switch of `path_access` to on refuses with 409
 *   `files_reserved_name_taken`, naming the folders, while the Drive holds
 *   one at its top level (`refuseReservedDriveNames`, before the agent
 *   split: nothing changes on refusal);
 * - while the flag is on, the Drive routes refuse to create, rename, move or
 *   share into such a top-level name (same code).
 * The one switch is {@link reservedDriveName}.
 *
 * One `/Agents` folder (decision AD36, decided 2026-12-11): while `kortix_bot`
 * is on too, `/Agents` keeps the Bots' own folders (`/Agents/<agent>`,
 * drives/agent-folder.ts) on the Drive beside the agents' definitions
 * (`/Agents/<name>.yaml`) in the config tree. The Drive's `/Agents` is then no
 * reserved name; only an entry in it that is no Bot folder is
 * ({@link botFolderOf}, {@link strayAgentsEntry}): the switch names it, and
 * the Drive routes refuse to make one.
 */
import { SLUG_RE } from '@kortix/manifest-schema';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { CONFIG_TREE_FOLDERS } from '../iam/path-access';
import { AGENTS_DIR, FOLDER_MARKER, pathWithinFolder } from './folders';
import { findProjectDrive, listFolderGrants, readDriveVolume } from './service';
import { DriveStorageError, type DriveVolume, listVolumeFiles, type VolumeEntry } from './volumes';

/** The code of every refusal of a reserved name. */
export const FILES_RESERVED_NAME_CODE = 'files_reserved_name_taken';

/** Default-ignorable code points (zero-width spaces and joiners, the soft hyphen, the BOM, variation selectors): invisible in a name. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;

/** Combining marks, after NFKD: a dot below or an accent on a letter (`Ag̣ents`). */
const MARKS = /\p{M}/gu;

/** Whitespace, punctuation and symbols at the end of a name (`Agents.`, `agents_`, `Skills!`). */
const TRAILING = /[\s\p{P}\p{S}]+$/u;

/**
 * Letters that look like the Latin letters of `agents`, `skills` and
 * `config` (UTS #39 confusables, those letters only): Cyrillic, Greek,
 * Latin small capitals and script variants, Cherokee. Each counts in either
 * case: the map holds its lowercase too.
 */
const LOOKALIKE_LETTERS: Record<string, string> = {
  а: 'a', α: 'a', ɑ: 'a', ᴀ: 'a', Ꭺ: 'a',
  с: 'c', ϲ: 'c', ᴄ: 'c', Ꮯ: 'c',
  е: 'e', ε: 'e', ᴇ: 'e', Ꭼ: 'e',
  ғ: 'f', ϝ: 'f', ꜰ: 'f',
  ɡ: 'g', ԍ: 'g', ց: 'g', ɢ: 'g', Ꮐ: 'g', Ᏻ: 'g',
  і: 'i', ι: 'i', ı: 'i', ɪ: 'i', Ꭵ: 'i',
  к: 'k', κ: 'k', ĸ: 'k', ᴋ: 'k', Ꮶ: 'k',
  ӏ: 'l', ʟ: 'l', Ꮮ: 'l',
  ո: 'n', η: 'n', ν: 'n', ɴ: 'n',
  о: 'o', ο: 'o', σ: 'o', օ: 'o', ᴏ: 'o',
  ѕ: 's', ꜱ: 's', Ꮥ: 's', Ꮪ: 's',
  т: 't', τ: 't', ᴛ: 't', Ꭲ: 't',
};
const LOOKALIKE = new Map(Object.entries(LOOKALIKE_LETTERS).flatMap(([letter, latin]) => [[letter, latin], [letter.toLowerCase(), latin]]));

/**
 * The skeleton of a top-level folder name, as a person reads it in a
 * listing: without invisible characters, NFKD, without combining marks,
 * lowercase, each lookalike letter its Latin letter, without whitespace at
 * either end or punctuation and symbols at the end, with `1`, `i` and `l`
 * one letter and `0` the letter `o`. A leading dot or underscore stays.
 */
function skeletonOf(name: string): string {
  const folded = name.replace(INVISIBLE, '').normalize('NFKD').replace(MARKS, '').toLowerCase();
  const latin = [...folded].map((ch) => LOOKALIKE.get(ch) ?? ch).join('');
  return latin.replace(TRAILING, '').trimStart().replace(/[1il]/g, 'l').replace(/0/g, 'o');
}

const RESERVED = new Set(CONFIG_TREE_FOLDERS.map((folder) => skeletonOf(folder.slice(1))));

/**
 * Decision AD30 (decided 2026-12-11: the recommended answer): the Drive's top-level folder
 * that Files path `path` is in or names, when a person could take its name
 * for one the config tree shows while `path_access` is on (`agents`,
 * `skills`, `config`; {@link skeletonOf}): `/agents` for
 * `/agents/notes.md`, `/Ａgents`, `/Agents.`, `/Аgents`. Null for any other
 * path, `/.config` and `/_skills` included. Every refusal of a reserved
 * name (the switch and the Drive routes) asks this function alone: another
 * answer of AD30 (e.g. allow the names and let the config tree hide the
 * Drive's folder) is a change here.
 */
export function reservedDriveName(path: string): string | null {
  const top = path.split('/').filter(Boolean)[0];
  return top && RESERVED.has(skeletonOf(top)) ? `/${top}` : null;
}

/** The answer of a Drive route that would create a reserved name: 409, naming the folder. */
export function reservedNameMessage(folders: readonly string[]): string {
  const named = folders.join(', ');
  return (
    `With Drive-style access on, the top folders ${CONFIG_TREE_FOLDERS.join(', ')} show the workspace's config, and names that look like theirs are taken. ` +
    `Files cannot hold ${named} at its top level: use another name.`
  );
}

/** The switch of `path_access` to on, refused while the Drive holds a reserved top-level name: the features routes answer 409 with `folders`. */
export class FilesReservedNameError extends Error {
  readonly status = 409 as const;
  readonly code = FILES_RESERVED_NAME_CODE;
  constructor(readonly folders: string[]) {
    const inAgents = folders.filter((f) => f.startsWith(`${AGENTS_DIR}/`));
    const top = folders.filter((f) => !f.startsWith(`${AGENTS_DIR}/`));
    super(
      [
        top.length ? `Files holds ${top.join(', ')} at its top level.` : '',
        inAgents.length ? `Files holds ${inAgents.join(', ')} in ${AGENTS_DIR}, which keeps only the Bots' own folders (${AGENTS_DIR}/<agent>) beside the agents' definitions.` : '',
        `With Drive-style access on, ${CONFIG_TREE_FOLDERS.join(', ')} show the workspace's config, and names that look like theirs are taken.`,
        `Rename or move those ${inAgents.length ? 'entries' : 'folders'} first, then turn path_access on again. Nothing was changed.`,
      ]
        .filter(Boolean)
        .join(' '),
    );
    this.name = 'FilesReservedNameError';
  }
}

/** The answer of the two `features` routes for {@link FilesReservedNameError}; null for any other error. */
export function filesReservedNameHttpAnswer(err: unknown): { status: 409; body: Record<string, unknown> } | null {
  if (!(err instanceof FilesReservedNameError)) return null;
  return { status: err.status, body: { error: err.message, code: err.code, folders: err.folders } };
}

// ─── One /Agents folder (decision AD36) ──────────────────────────────────────

/**
 * Decision AD36 (decided 2026-12-11 by the user): one `/Agents` folder. While
 * `path_access` and `kortix_bot` are both on, `/Agents/<name>.yaml` is an
 * agent's definition (the config tree, projects/config-tree.ts) and
 * `/Agents/<agent>/` its Bot's own folder on the Drive (drives/agent-folder.ts),
 * each its own access object; Files lists both in `/Agents`. With `kortix_bot`
 * off, `/Agents` is the config tree's alone, as before. Read from the
 * project row's metadata: no query.
 */
export function botFoldersInAgents(metadata: unknown): boolean {
  return resolveFeatureFlag(metadata, 'kortix_bot');
}

/** An agent's definition: one `<name>.yaml` or `.yml` directly in `/Agents`, where the config tree puts an agent file (iam/path-access.ts `treePath`). */
const AGENT_DEFINITION = /^[^/]+\.ya?ml$/i;

/**
 * Files path `path` is the Drive's part of `/Agents` while Bot folders share
 * it (AD36): below `/Agents` (exact case), and no agent's definition. The
 * config tree keeps `/Agents` itself and each `<name>.yaml` directly in it.
 */
export function agentsDrivePath(path: string): boolean {
  if (!path.startsWith(`${AGENTS_DIR}/`)) return false;
  const rest = path.slice(AGENTS_DIR.length + 1);
  return rest.includes('/') || !AGENT_DEFINITION.test(rest);
}

/**
 * The one switch of AD36: the Bot folder (`/Agents/<agent>`) that Files path
 * `path` is in or names, or null. A Bot folder is named as an agent's key
 * (`SLUG_RE`: lowercase letters, digits, `-` and `_`; drives/folders.ts
 * `agentFolder`). The roster is not read: the folder a removed agent left
 * keeps its place (a new Bot never takes its slug), and a config read that
 * fails never moves a path between the stores. A name no agent can have
 * (`/Agents/notes.txt`, `/Agents/Archive`) is no Bot folder. Another answer
 * (only the folders of today's primary agents) is a change here.
 */
export function botFolderOf(path: string): string | null {
  const name = path.startsWith(`${AGENTS_DIR}/`) ? path.slice(AGENTS_DIR.length + 1).split('/')[0]! : '';
  return SLUG_RE.test(name) ? `${AGENTS_DIR}/${name}` : null;
}

/**
 * The entry directly in `/Agents` that a Drive write at `path` (below
 * `/Agents`) makes or changes and that is no Bot folder, or null (AD36).
 * `file`: the write puts a file at `path`, so a Bot folder's own place
 * (`/Agents/beta` as a file) is refused too.
 */
export function strayAgentsEntry(path: string, kind: 'file' | 'folder'): string | null {
  if (!path.startsWith(`${AGENTS_DIR}/`)) return null;
  const entry = `${AGENTS_DIR}/${path.slice(AGENTS_DIR.length + 1).split('/')[0]}`;
  return botFolderOf(path) && !(kind === 'file' && path === entry) ? null : entry;
}

/** The answer of a Drive route that would make `entry` directly in `/Agents` while Bot folders share it: 409, naming it. */
export function strayAgentsMessage(entry: string): string {
  return (
    `With Drive-style access on, ${AGENTS_DIR} holds the agents' definitions (<name>.yaml) and each Bot's own folder (${AGENTS_DIR}/<agent>: lowercase letters, digits, - and _). ` +
    `Files cannot hold ${entry} there: put it in a Bot's folder or in another folder.`
  );
}

/** The answer of a route that would bring `folders` (reserved names, AD30; entries in `/Agents` that are no Bot folders, AD36) into Files: 409, naming them. */
export function reservedNamesMessage(folders: readonly string[]): string {
  const inAgents = folders.filter((f) => f.startsWith(`${AGENTS_DIR}/`));
  const top = folders.filter((f) => !f.startsWith(`${AGENTS_DIR}/`));
  return [top.length ? reservedNameMessage(top) : '', inAgents.length ? strayAgentsMessage(inAgents.join(', ')) : ''].filter(Boolean).join(' ');
}

/**
 * What the Drive's `/Agents` holds besides Bot folders (AD36), in byte order:
 * of `entries` (a listing of `/Agents`), a file (but the empty `.keep` marker
 * a new folder gets) or a folder no agent can be named as; of `grants` (Drive
 * grant paths), one on `/Agents` itself (it would reach every Bot folder,
 * unseen in the config tree's sharing) or below such an entry.
 */
export function strayAgentsEntries(entries: readonly Pick<VolumeEntry, 'path' | 'type' | 'size'>[], grants: readonly string[]): string[] {
  const strays = new Set<string>();
  for (const e of entries) {
    if (e.type === 'file' && e.path === `${AGENTS_DIR}/${FOLDER_MARKER}` && Number(e.size ?? 0) === 0) continue;
    const stray = strayAgentsEntry(e.path, e.type === 'dir' ? 'folder' : 'file');
    if (stray) strays.add(stray);
  }
  for (const path of grants) {
    const stray = path === AGENTS_DIR ? AGENTS_DIR : strayAgentsEntry(path, 'folder');
    if (stray) strays.add(stray);
  }
  return [...strays].sort(byText);
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The reserved names a Drive tree holds, in byte order: each top-level name
 * of `top` (a listing of `/`) and of `grants` (Drive grant paths) that
 * {@link reservedDriveName} takes. With Bot folders in `/Agents`
 * (`botFolders`, AD36) the Drive's own `/Agents` folder is no reserved name:
 * what it holds besides Bot folders is ({@link strayAgentsEntries};
 * `listAgents` lists it, asked only when the Drive has it), and a top-level
 * file named `Agents` is.
 */
export async function reservedNamesIn(input: {
  top: readonly Pick<VolumeEntry, 'path' | 'type'>[];
  grants: readonly string[];
  botFolders: boolean;
  listAgents: () => Promise<VolumeEntry[]>;
}): Promise<string[]> {
  const names = new Set<string>();
  for (const path of [...input.top.map((e) => e.path), ...input.grants]) {
    const name = reservedDriveName(path);
    if (name && !(input.botFolders && name === AGENTS_DIR)) names.add(name);
  }
  if (input.botFolders) {
    const agents = input.top.find((e) => e.path === AGENTS_DIR);
    const granted = input.grants.filter((path) => pathWithinFolder(path, AGENTS_DIR));
    if (agents && agents.type !== 'dir') names.add(AGENTS_DIR);
    else if (agents || granted.length) for (const stray of strayAgentsEntries(agents ? await input.listAgents() : [], granted)) names.add(stray);
  }
  return [...names].sort(byText);
}

/** The entries of `/Agents` on `volume` (at version `at`, else its head); none when the Drive has no such folder. */
export async function listAgentsDir(volume: DriveVolume, at?: string): Promise<VolumeEntry[]> {
  try {
    return await listVolumeFiles(volume, AGENTS_DIR, false, undefined, at);
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found') return [];
    throw err;
  }
}

/**
 * The reserved names the project's Drive holds, in byte order: a top-level
 * entry of its volume (a folder, or a file), and a folder that exists only
 * as a grant so far (`listFolderGrants`, as the Files listing shows it);
 * with Bot folders in `/Agents` (`botFolders`, AD36), what `/Agents` holds
 * besides them instead of `/Agents` ({@link reservedNamesIn}). Empty for a
 * project with no drive or no volume yet. One drive read, one grant read,
 * one listing of `/`, and one of `/Agents` only with `botFolders` and a
 * Drive `/Agents`.
 */
export async function reservedDriveNamesInUse(projectId: string, botFolders = false): Promise<string[]> {
  const drive = await findProjectDrive(projectId);
  if (!drive) return [];
  const [entries, grants] = await Promise.all([readDriveVolume(drive, (volume) => listVolumeFiles(volume, '/', false), () => []), listFolderGrants(drive)]);
  return reservedNamesIn({
    top: entries,
    grants: grants.map((g) => g.path),
    botFolders,
    listAgents: () => readDriveVolume(drive, (volume) => listAgentsDir(volume), () => []),
  });
}

/**
 * Throws {@link FilesReservedNameError} while the project's Drive holds a
 * reserved name ({@link reservedDriveNamesInUse}). `botFolders`: Bot folders
 * will share `/Agents` with the config tree (`kortix_bot` on, AD36).
 */
export async function refuseReservedDriveNames(projectId: string, botFolders = false): Promise<void> {
  const folders = await reservedDriveNamesInUse(projectId, botFolders);
  if (folders.length) throw new FilesReservedNameError(folders);
}
