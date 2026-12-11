/**
 * This machine's record of the folders `kortix config pull` wrote: the
 * folder's real path → the workspace it pulled. It lives beside the CLI config
 * (`config-folders.json`), never in the folder.
 *
 * A folder someone hands you (a zip, a shared drive) brings its own
 * `.kortix/config-state.json` and maybe an older CLI's `.kortix/link.json`.
 * Neither may choose the workspace your login saves config and secrets into:
 * `kortix config push`, `kortix config pull` into a pulled folder and
 * `kortix ship` there take the workspace from `--workspace` or this record
 * only. The folder's files only have to agree with it.
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { configFilePath } from './api/config.ts';
import { legacyLinkWorkspace } from './project-link.ts';
import { terminalText } from './terminal-text.ts';

interface PulledFolder {
  workspace_id: string;
  pulled_at: string;
}

const recordPath = () => resolve(dirname(configFilePath()), 'config-folders.json');

/** The folder's real path (symbolic links resolved); null when it does not exist. */
function realFolder(dir: string): string | null {
  try {
    return realpathSync(resolve(dir));
  } catch {
    return null;
  }
}

function readRecord(): Record<string, PulledFolder> {
  try {
    const raw = JSON.parse(readFileSync(recordPath(), 'utf8')) as { folders?: unknown };
    return raw.folders && typeof raw.folders === 'object' ? (raw.folders as Record<string, PulledFolder>) : {};
  } catch {
    return {}; // No record yet, or one this CLI cannot read: no folder is recorded.
  }
}

/** The workspace `kortix config pull` wrote into `dir` on this machine; none when it did not. */
export function recordedWorkspace(dir: string): string | undefined {
  const real = realFolder(dir);
  const entry = real ? readRecord()[real] : undefined;
  return typeof entry?.workspace_id === 'string' && entry.workspace_id ? entry.workspace_id : undefined;
}

/** Record that `kortix config pull` wrote `workspaceId`'s config into `dir`. */
export function recordPull(dir: string, workspaceId: string): void {
  const real = realFolder(dir);
  if (!real) return;
  const folders = { ...readRecord(), [real]: { workspace_id: workspaceId, pulled_at: new Date().toISOString() } };
  const path = recordPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const next = `${path}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify({ folders }, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, path);
}

/** How a command names itself and the folder in its refusals. */
export interface FolderWords {
  /** `This folder`, or the folder as the person typed it. */
  folder: string;
  /** `kortix ship`, `kortix config push`. */
  command: string;
  /** `ship`, `push`, `pull`. */
  verb: string;
}

/** The refusal when the folder's state names `named` and the command targets `target`. */
export function otherWorkspaceLine(words: FolderWords, named: string, target: string): string {
  const shown = terminalText(named);
  return `${words.folder} holds the config of workspace ${shown}, not of ${terminalText(target)}, the workspace ${words.verb} targets: run ${words.command} --workspace ${shown} to ${words.verb} it there.`;
}

/**
 * The workspace a save from the pulled folder `dir` goes to: `--workspace`
 * (`chosen`), else this machine's record of the pull. The folder's state
 * (`stateWorkspace`) and its `.kortix/link.json` must name the same one, or
 * the line says why nothing is sent.
 */
export function pulledFolderTarget(
  dir: string,
  stateWorkspace: string,
  chosen: string | undefined,
  words: FolderWords,
): { ok: true; workspaceId: string } | { ok: false; line: string } {
  const target = chosen ?? recordedWorkspace(dir);
  if (!target) {
    return {
      ok: false,
      line: `${words.folder} holds the config of workspace ${terminalText(stateWorkspace)}, but kortix config pull did not write it on this machine: run ${words.command} --workspace <id> to choose the workspace. Nothing was sent.`,
    };
  }
  if (stateWorkspace !== target) return { ok: false, line: otherWorkspaceLine(words, stateWorkspace, target) };
  const linked = legacyLinkWorkspace(dir);
  if (linked && linked !== target) {
    const shown = terminalText(linked);
    return {
      ok: false,
      line: `${words.folder} is linked to workspace ${shown} (.kortix/link.json), not to ${terminalText(target)}, the workspace ${words.verb} targets: run ${words.command} --workspace ${shown} to ${words.verb} it there.`,
    };
  }
  return { ok: true, workspaceId: target };
}
