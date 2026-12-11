/**
 * `kortix drive share` and the refusals of the Files commands (Drive-style
 * Access Plan A6.5).
 *
 * The CLI sends what the person asked: an agent, a person (`--user`) or a
 * team (`--team`), at read, write or manage. The API decides what it
 * accepts: a Files folder takes an agent only, and a config path
 * (`/Agents`, `/Skills`, `/Config`) also takes a person or a team while
 * `path_access` is on. A refusal prints as one plain sentence
 * ({@link driveRefusalLine}) and exits 1.
 */
import { type DriveAccessRefusal, type FolderLevel, type FolderPrincipalType, listFolderPrincipals } from '@kortix/sdk';
import { terminalName } from '../terminal-text.ts';

/** Who a share names: the kind the API takes, the id it is sent as, and the name the CLI prints. */
export interface SharePrincipal {
  type: Exclude<FolderPrincipalType, 'project'>;
  id: string;
  label: string;
}

const LEVELS: readonly FolderLevel[] = ['read', 'write', 'manage'];

/** The usage line when no principal, or more than one, is named. */
export const NAME_A_PRINCIPAL = 'Pass --agent <name>, --user <email|id> or --team <name|id>.';

/**
 * The share's principal and level from the flags, or the usage error (exit 2).
 * `--write` is `--level write`; read is the default.
 */
export function shareRequest(flags: {
  agent?: string;
  user?: string;
  team?: string;
  everyone: boolean;
  write: boolean;
  level?: string;
}): { error: string } | { kind: SharePrincipal['type']; value: string; level: FolderLevel } {
  if (flags.everyone) return { error: `A path is not shared with the whole workspace: ${NAME_A_PRINCIPAL.charAt(0).toLowerCase()}${NAME_A_PRINCIPAL.slice(1)}` };
  const named = ([['agent', flags.agent], ['user', flags.user], ['group', flags.team]] as const).filter(([, value]) => value !== undefined);
  if (named.length === 0) return { error: NAME_A_PRINCIPAL };
  if (named.length > 1) return { error: 'Pass one of --agent, --user or --team.' };
  if (flags.level !== undefined && !LEVELS.includes(flags.level as FolderLevel)) return { error: '--level takes read, write or manage.' };
  if (flags.write && flags.level !== undefined && flags.level !== 'write') return { error: 'Pass --write or --level, not both.' };
  const [kind, value] = named[0]!;
  return { kind, value: value!.trim(), level: (flags.level as FolderLevel | undefined) ?? (flags.write ? 'write' : 'read') };
}

/**
 * The principal to send. An agent is its name. A person is matched by user id
 * or email (any letter case), a team by group id or name, in the people and
 * teams the caller may see (`listFolderPrincipals`). A value that matches
 * none is sent as written: the API answers for it (`grantee_not_in_workspace`).
 * Throws when a team name names more than one team.
 */
export async function resolveSharePrincipal(driveId: string, kind: SharePrincipal['type'], value: string): Promise<SharePrincipal> {
  if (kind === 'agent') return { type: 'agent', id: value, label: value };
  const principals = await listFolderPrincipals(driveId);
  const pool = kind === 'user' ? principals.people : principals.teams;
  const byId = pool.find((p) => p.id === value);
  if (byId) return { type: kind, id: byId.id, label: byId.label };
  const folded = value.toLowerCase();
  const byLabel = pool.filter((p) => p.label.toLowerCase() === folded);
  if (byLabel.length > 1) throw new Error(`${byLabel.length} teams are named ${terminalName(value)}: pass the team's id (kortix groups ls).`);
  if (byLabel[0]) return { type: kind, id: byLabel[0].id, label: byLabel[0].label };
  return { type: kind, id: value, label: value };
}

/** What a successful share prints after "Shared <path> with ". */
export function sharedWith(principal: SharePrincipal): string {
  const name = terminalName(principal.label);
  if (principal.type === 'agent') return `agent ${name}`;
  return principal.type === 'group' ? `team ${name}` : name;
}

/** What the refused call did: share, stop a share, or write a file or folder. */
export type DriveVerb = 'share' | 'unshare' | 'write';

/**
 * One plain sentence for a refusal of sharing or of the config tree
 * (`driveAccessRefusal`, the codes of `DRIVE_ACCESS_REFUSAL_CODES`). `path`
 * is the path the person named; `principal` the one a share named. The CLI
 * words the four refusals whose API answer names no path or person: a person
 * or a team the path does not take (a 400 on `principalType`), a level below
 * the call's need (`share_needs_manage`, a bare 403) and a person outside the
 * workspace. Every other code prints the API's own sentence, which names the
 * fix; the CLI's sentence is the fallback when the API sends none.
 */
export function driveRefusalLine(refusal: DriveAccessRefusal, at: { path: string; verb: DriveVerb; principal?: SharePrincipal }): string {
  const path = terminalName(at.path);
  const name = at.principal ? terminalName(at.principal.label) : '';
  const server = terminalName(refusal.message).trim();
  switch (refusal.code) {
    case 'principal_not_accepted':
      return `People and teams can be given ${path} once Drive-style access is on for this workspace and covers it; share it with an agent (--agent <name>).`;
    case 'share_needs_manage':
    case 'level_insufficient':
      if (at.verb === 'share') return `You need manage on ${path} to share it.`;
      if (at.verb === 'unshare') return `You need manage on ${path} to stop sharing it.`;
      return refusal.code === 'share_needs_manage' ? `You need manage on ${path} to move or delete it: it is shared.` : `You need write on ${path} to change it.`;
    case 'grantee_not_in_workspace':
      return at.principal?.type === 'group' ? `No team ${name} in this account.` : `${name || 'This person'} has no access to this workspace: add them to it first, then share.`;
    default:
      return server || FALLBACK[refusal.code];
  }
}

/** The sentence of a refusal whose API answer carries none. */
const FALLBACK: Record<DriveAccessRefusal['code'], string> = {
  principal_not_accepted: 'People and teams can be given this path once Drive-style access is on for this workspace.',
  share_needs_manage: 'You need manage on this path.',
  level_insufficient: 'Your access to this path is too low for this.',
  session_cannot_share: 'A session cannot change who has access to a folder. Ask a project admin to change it in Drive.',
  key_scope_insufficient: "This key's scope cannot change who has access to this path.",
  grantee_not_in_workspace: 'This person has no access to this workspace. Add them to the workspace first, then share.',
  config_path_follows_agent: "Access to this path follows its agent's file (/Agents/<name>.yaml): share that instead.",
  project_folder_not_shareable: 'Who reaches /Project follows repository access, so it is not shared.',
  project_folder_follows_repository: "A person's or a team's access to /Project is their repository access: share it with an agent instead.",
  agent_view_follows_release: "The agent's read access to this path stays: change it to read instead.",
  files_reserved_name_taken: 'Agents, Skills and Config are the config folders at the top of Files: rename that folder first.',
  files_move_crosses_config: 'Nothing moves between the config folders (/Agents, /Skills, /Config) and the rest of Files.',
  config_tree_folder_needs_file: 'A config folder exists through its files: save a file in it.',
  config_tree_block_upload: 'A config file is saved whole: put it again in one request.',
};
