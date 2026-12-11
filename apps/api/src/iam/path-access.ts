/**
 * Path access (Drive-style Access Plan A0.2): the one answer to "what may this
 * principal do at this path", for a workspace's config and for its Files.
 *
 * A request loads the principal's facts once ({@link PathFacts}), and
 * {@link pathLevel} then answers any number of paths with no further read:
 * - config: the write actions IAM grants, of those the request asks
 *   ({@link loadConfigWriteFacts}), and the agent and skill read scope
 *   (built by projects/lib/project-resources.ts);
 * - Files: the folder grants and the subject (`driveSubjectFor`,
 *   drives/service.ts), the `/Project` grant included.
 * The levels: none < read < write < manage.
 *
 * Today's rules, unchanged (this module reads no flag):
 * - Config write: a path in `agents/` needs `project.agent.write`, one in
 *   `skills/` `project.skill.write`, every other config path
 *   `project.file.write` ({@link configWriteAction}); a file named as a
 *   folder takes that folder's action. A remove in `skills/` also needs
 *   write on `agents`: it edits the agents that name the skill
 *   ({@link configWriteTargets}). The folders are beside the root manifest:
 *   for a root in a folder (`config/kortix.yaml`), `config/agents/` needs
 *   `project.agent.write` ({@link configRootRelative}). A fixed folder at
 *   the repository root keeps its action whatever the root.
 * - Config read: a file of an agent or a skill that IAM closes to the
 *   principal is none; every other path is read (the route asked its read
 *   right first). Config has no manage.
 * - Files: the folder rules of drives/folders.ts. An admin manages every
 *   folder but the reserved ones, a grant covers its folder and everything
 *   below it, a person's and a private channel's folder take only their own
 *   grants, and `/Project` takes only the grant Kortix computes
 *   ({@link projectFolderLevelOf} for a person).
 *
 * Out of scope: the sections of the root manifest (change-request-policy.ts,
 * decision AD21). Apply-change exempts the manifest files from the path rule
 * and checks their sections there.
 *
 * The decision points that ask this module: apply-change check 2
 * (projects/config-source/apply-change.ts), the resource denier
 * (projects/lib/project-resources.ts), `folderAccess` (drives/folders.ts)
 * and a person's `/Project` level (drives/project-folder.ts).
 *
 * Config with `path_access` on (Drive-style Access Plan A2.2, parity): facts
 * with an `access` block ({@link ConfigAccessFacts}) answer through the
 * Drive-style resolver. A config path has a tree path ({@link treePath}:
 * `/Agents/<n>.yaml`, `/Skills/…`, `/Config/…`). Its level is the best of
 * the principal's rule and the config grants that reach it
 * ({@link listConfigGrants}, `object_type = 'config'`, never `folder`). The
 * rule is today's answer: write when IAM grants the path's write action
 * (for an agent: its list ∩ ceiling), manage for an agent file with
 * `project.agent.write`, else read ({@link roleRule}, {@link agentRule}). So
 * with no grant stored, every answer equals today's. Facts without `access`
 * answer by today's rule, unchanged.
 *
 * The write decision with `path_access` on (Drive-style Access Plan A3.1,
 * A3.2, A7.1, A2.4: PR4). The level, not today's check 2 and hold rule,
 * decides between a save and a suggestion ({@link writeLevel},
 * {@link decideWrite}):
 * - every changed path takes its level, an agent file
 *   (`agents/<n>.yaml` beside the root, `/Agents/<n>.yaml`) included; a
 *   path under `/Agents` asks `project.agent.write` by its tree path
 *   ({@link ruleWriteAction}), also beside a root in a folder;
 * - the root manifest and an imported non-agent file take section rights
 *   ({@link sectionFileLevel}, decision AD29); a change of their bytes
 *   outside the sections it changes (a comment, a quote, the formatting)
 *   also takes the path's level on `/Config`;
 * - an agent file declares exactly its own agent
 *   ({@link agentFileDeclarationIssue}): its level is keyed on its name;
 * - an agent's live rule writes only when it may automerge (T3), and a
 *   borrowed session is capped at read ({@link BORROWED_CONFIG_LEVEL_CAP},
 *   AD26);
 * - a change to an agent's permission lines (any key but
 *   {@link AGENT_CONTENT_KEYS} and {@link AGENT_WRITE_KEYS}) needs manage on
 *   that agent file (AD13, {@link agentPermissionLinesChanged}); write
 *   changes the skills list (M4), and a change that adds a skill to an
 *   agent's list also needs read on that skill, at any level (AD39,
 *   {@link skillsAdded}, {@link unreadSkill});
 * - agent X writes agent file B only when X holds at least B: B's grant at
 *   the base adds nothing X lacks (`findGrantEscalation`), and X holds B's
 *   level on every config path B has a grant on (AD20, AD28,
 *   {@link agentHoldsAgent}); else X's level there is read;
 * - a person's suggestion stores what accepting it asks
 *   ({@link SuggestionRequirements}: at least {@link SUGGESTION_ACCEPT_LEVEL}
 *   and the need of each changed path, each section action, the agents and
 *   skills whose files it writes, read on each skill it adds to an agent's
 *   list); its read and its merge test those
 *   ({@link requirementShortfall}). Only a person accepts one
 *   ({@link mayAcceptSuggestion}, AD17).
 * A route's config write gate asks {@link configRouteGateActions} and
 * {@link routeReadLevel}: with the flag on, read on the target is enough to
 * suggest; the save decides.
 *
 * Reads with `path_access` on (A4.1): the read scope
 * (projects/lib/project-resources.ts) asks {@link configAccessLevel} with its
 * `hidden` test (the usable agents and skills) and the config grants. A path
 * is none, and answers 404 naming no path, where the scope hides it and no
 * grant opens it; with no grant stored, exactly where it hides it today.
 */
import { and, asc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import { iamRoles, roleAssignments, type AgentGrant } from '@kortix/db';
import { AGENT_FILES_DIR, excludedNamesV3, grantedNamesV3, isEveryGrant, KORTIX_SKILL_PREFIX, parseManifestText } from '@kortix/manifest-schema';
import { parse as parseYaml } from 'yaml';
import {
  adminReaches,
  type FolderGrant,
  type FolderLevel,
  type FolderSubject,
  grantCounts,
  grantCovers,
  grantReaches,
  maxFolderAccess,
  NO_PRIVATE_CHANNEL_FOLDERS,
  pathWithinFolder,
  type FolderPrincipalType,
} from '../drives/folders';
import { type ConfigFolder, configFolderOf, configRelativePath } from '../shared/config-folders';
import { db, withDbTransaction } from '../shared/db';
import type { TokenBinding } from '../types';
import { PROJECT_ACTIONS } from './actions';
import { actingTokenBinding, type Actor, type Credential } from './actor';
import { AGENT_DEFAULT_CEILING } from './agent-principal';
import { assignRole, revokeAssignment, SYSTEM_ACTOR } from './assignments';
import { authorize, objectRuleFor, resolvePrincipal, type ObjectRule, type Verdict } from './authorize';
import { findGrantEscalation } from './grant-escalation';
import { type KeyScopes, keyScopeAllows } from './key-scope';
import { objectGrantScoped } from './workspace-scope';

export type PathLevel = 'none' | 'read' | 'write' | 'manage';

/** The config of a workspace (its config volume, or its repository) or its Files (the project drive). */
export type PathStore = 'config' | 'files';

const RANK: Record<PathLevel, number> = { none: 0, read: 1, write: 2, manage: 3 };

export function pathLevelAtLeast(have: PathLevel, need: Exclude<PathLevel, 'none'>): boolean {
  return RANK[have] >= RANK[need];
}

/** The project action that writes a config path. */
export type ConfigWriteAction =
  | typeof PROJECT_ACTIONS.PROJECT_AGENT_WRITE
  | typeof PROJECT_ACTIONS.PROJECT_SKILL_WRITE
  | typeof PROJECT_ACTIONS.PROJECT_FILE_WRITE;

/**
 * The action that writes a file in each fixed config folder, as the direct
 * routes assert it. Keyed by `CONFIG_FOLDERS` (shared/config-folders.ts): a
 * folder added there does not compile until it has its action here.
 */
const CONFIG_FOLDER_WRITE: Record<ConfigFolder, ConfigWriteAction> = {
  // The agent config route.
  agents: PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
  // The skills route.
  skills: PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
  // The files route.
  workflows: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  tools: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  evals: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  prompts: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  commands: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  connectors: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  triggers: PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  'harnesses/opencode': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  '.kortix/opencode': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
};

/** The folder of root manifest `root`, with a trailing `/`: `''` for `kortix.yaml` (and for no root), `config/` for `config/kortix.yaml`. */
function configRootDir(root: string | null | undefined): string {
  const path = (root && configRelativePath(root)) || '';
  return path.slice(0, path.lastIndexOf('/') + 1);
}

/**
 * Config path `path` as the fixed config folders of a workspace with root
 * manifest `root` see it: relative to the root's folder (`config/agents/a.md`
 * is `agents/a.md` for `config/kortix.yaml`). A path outside that folder is
 * left repository-relative, so a fixed folder at the repository root still
 * answers for it, as it does with the root at the top.
 */
function configRootRelative(path: string, root?: string | null): string {
  const relative = configRelativePath(path) ?? path;
  const dir = configRootDir(root);
  return dir && relative.startsWith(dir) ? relative.slice(dir.length) : relative;
}

/**
 * The action that writes `path` in the config, never looser than the answer
 * from the repository root: the fixed folder `path` is in from the
 * repository root, when that folder's action is not `project.file.write`;
 * else the fixed folder it is in beside root manifest `root`
 * ({@link configRootRelative}); else `project.file.write` (the files route).
 * So a root inside a fixed folder (`agents/kortix.yaml`) takes nothing away
 * from that folder. No root: `kortix.yaml`.
 */
export function configWriteAction(path: string, root?: string | null): ConfigWriteAction {
  const fromRepository = folderWrite(configFolderOf(path));
  return fromRepository !== PROJECT_ACTIONS.PROJECT_FILE_WRITE ? fromRepository : folderWrite(configFolderOf(configRootRelative(path, root)));
}

function folderWrite(folder: ConfigFolder | null): ConfigWriteAction {
  return folder ? CONFIG_FOLDER_WRITE[folder] : PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}

/**
 * Whether the principal may write `path` in the config, for a decision that
 * names one config path and no change (Bots: the agent folder key, the Bot
 * settings switch). `allowed` asks IAM for the path's write action; the
 * answer is the seam's {@link pathLevel} at write, today's rule.
 */
export async function mayWriteConfigPath(path: string, allowed: (action: ConfigWriteAction) => Promise<boolean>): Promise<boolean> {
  const action = configWriteAction(path);
  const facts: ConfigPathFacts = { writes: (await allowed(action)) ? new Set([action]) : NO_CONFIG_WRITES, hidden: null };
  return pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write');
}

/**
 * The config paths a principal must hold at write to write or remove
 * `path`: the path itself; for a remove in a `skills` folder also the
 * `agents` folder beside it, because the skills route's remove edits the
 * agents that name the skill: `agents` for the repository's top `skills/`,
 * `<root folder>agents` for the one beside root manifest `root`
 * (`config/agents` for `config/kortix.yaml`). Each path once.
 */
export function configWriteTargets(path: string, op: 'write' | 'remove', root?: string | null): string[] {
  const targets = [path];
  if (op === 'remove' && configFolderOf(path) === 'skills') targets.push('agents');
  if (op === 'remove' && configFolderOf(configRootRelative(path, root)) === 'skills') targets.push(`${configRootDir(root)}agents`);
  return [...new Set(targets)];
}

/** One principal's config facts for one request. */
export interface ConfigPathFacts {
  /** The config write actions IAM grants the principal, of those the request asked. An action not asked counts as not held. */
  writes: ReadonlySet<string>;
  /**
   * True for a path the agent and skill read scope hides: a file of an agent
   * or a skill IAM closes to the principal. Null: it hides no path (the scope
   * does not apply to the principal, or the decision point applies none:
   * apply-change today, whose routes hide agents and skills by name).
   */
  hidden: ((path: string) => boolean) | null;
  /**
   * The root manifest's path: the fixed config folders whose write action a
   * path takes are beside it ({@link configWriteAction}). Absent:
   * `kortix.yaml`. With `access`, `access.root` decides.
   */
  root?: string;
  /**
   * `path_access` on, and the config volume serves the workspace: the
   * Drive-style resolver answers ({@link configAccessLevel}). Absent: today's
   * rule.
   */
  access?: ConfigAccessFacts;
}

/** One principal's Files facts for one request: what `driveSubjectFor` loads. */
export interface FilesPathFacts {
  grants: readonly FolderGrant[];
  subject: FolderSubject;
}

/** One principal's facts for one request, per store. A store with no facts answers none. */
export interface PathFacts {
  config?: ConfigPathFacts;
  files?: FilesPathFacts;
}

// replica-local: an immutable empty constant, never written.
export const NO_CONFIG_WRITES: ReadonlySet<string> = new Set();

/** What the principal of `facts` may do at `path` in `store`. Pure: it reads nothing. */
export function pathLevel(facts: PathFacts, store: PathStore, path: string): PathLevel {
  if (store === 'files') return facts.files ? filesLevel(path, facts.files) : 'none';
  return facts.config ? configLevel(path, facts.config) : 'none';
}

function configLevel(path: string, facts: ConfigPathFacts): PathLevel {
  if (facts.access) return configAccessLevel(path, facts, facts.access);
  if (facts.hidden?.(path)) return 'none';
  if (facts.writes.size === 0) return 'read';
  return facts.writes.has(configWriteAction(path, facts.root)) ? 'write' : 'read';
}

function filesLevel(path: string, { grants, subject }: FilesPathFacts): PathLevel {
  const channels = subject.privateChannelFolders ?? NO_PRIVATE_CHANNEL_FOLDERS;
  let best: PathLevel = subject.admin && adminReaches(path, channels, subject) ? 'manage' : 'none';
  for (const g of grants) {
    if (best === 'manage') break;
    if (grantCounts(g, subject.projectFolderMade, subject.pathAccess) && grantCovers(g.path, path, channels) && grantReaches(g, subject)) best = maxFolderAccess(best, g.level);
  }
  return best;
}

/**
 * The config write facts of a change: asks IAM (`ask`: `authorize` on the
 * project) for the write action of each of `targets`, in order and once
 * each, and stops at the first refusal, as the direct routes stop. An action
 * after it is not asked and counts as not held. `verdicts` keeps each answer
 * for the refusal's reason. The facts hold no read scope. `root`: the root
 * manifest's path, whose folder holds the config folders (absent:
 * `kortix.yaml`).
 */
export async function loadConfigWriteFacts(
  targets: readonly string[],
  ask: (action: ConfigWriteAction) => Promise<Verdict>,
  root?: string,
): Promise<{ facts: ConfigPathFacts; verdicts: ReadonlyMap<string, Verdict> }> {
  const verdicts = new Map<string, Verdict>();
  const writes = new Set<string>();
  for (const path of targets) {
    const action = configWriteAction(path, root);
    if (verdicts.has(action)) continue;
    const verdict = await ask(action);
    verdicts.set(action, verdict);
    if (!verdict.allowed) break;
    writes.add(action);
  }
  return { facts: { writes, hidden: null, root }, verdicts };
}

// ─── Config with path_access on (Drive-style Access Plan A2.2) ─────────────

/**
 * Who a config write is decided for while `path_access` is on:
 * - `person`: a browser login, an OAuth token, a PAT with no session, Kortix
 *   itself (it writes as the account's earliest owner);
 * - `service_account`: a `kortix_sa_` bearer, and a bot key (a workspace key
 *   of a service account, with no governed agent grant);
 * - `agent`: a governed agent session, an agent key, or an activated agent
 *   session (its service account has a role, so IAM authorizes it as the
 *   service account): it acts as its agent (`authorize` step 5a). Its level
 *   is its service account's config grants and the agent rule (T3: the live
 *   rule writes only while it may automerge), with no AD26 cap, and the
 *   session's hold rule decides whether a change below its level is held;
 * - `borrowed`: a session that acts as the person who starts it (My Kortix,
 *   a session-bound PAT, an ungoverned agent session that is not
 *   activated). It takes that person's rule, capped at
 *   {@link BORROWED_CONFIG_LEVEL_CAP} for a write (AD26), and no config
 *   grant to them or their teams (AD12, {@link loadConfigPrincipal}).
 */
export type ConfigPrincipalKind = 'person' | 'service_account' | 'agent' | 'borrowed';

/**
 * The kind of the principal behind `credential`. `binding`: the PAT's token
 * row (`actingTokenBinding`); a PAT bound to a session or an agent grant is a
 * session (`isAgentSessionToken`). A sandbox token has no IAM identity: a
 * person whom IAM refuses every action.
 */
export function configPrincipalKind(credential: Credential, binding: Pick<TokenBinding, 'sessionId' | 'agentGrant'> | null): ConfigPrincipalKind {
  switch (credential.kind) {
    case 'service_account':
      return 'service_account';
    case 'agent_session':
      if (credential.agentPrincipal) return 'agent';
      if (credential.serviceAccountKey) return 'service_account';
      // Activated: IAM authorizes the session as its service account, so it acts as its agent.
      return credential.activated ? 'agent' : 'borrowed';
    case 'pat':
      return binding && (binding.sessionId != null || binding.agentGrant != null) ? 'borrowed' : 'person';
    default:
      return 'person';
  }
}

/** The top folders of the config tree. */
export const CONFIG_TREE = { agents: '/Agents', skills: '/Skills', config: '/Config' } as const;

/** An agent file's name: one file of the agent folder, `<name>.yaml` or `.yml` (`agentFileIssues`, manifest-schema). */
const AGENT_FILE_NAME = /^[^/]+\.ya?ml$/i;

/**
 * The tree path of config path `configPath`, for a root manifest at `root`
 * (`kortix.yaml`, or `config/kortix.yaml`): a file of the agent folder beside
 * the root (`agents/<n>.yaml`, `config/agents/<n>.yaml`) is `/Agents/<n>.yaml`;
 * a path in the skills folder beside the root (`skills`, `config/skills`,
 * {@link skillsFolderOf}) is `/Skills/<rest>` (a file named as the folder:
 * `/Skills`); any other path is `/Config/<path>`, the root and the agent
 * folder's other files included. Beside a root in a folder, the repository
 * root's `skills` folder is `/Config/skills/<rest>`: it takes the level of
 * `/Skills/<rest>` ({@link levelTreePath}).
 */
export function treePath(configPath: string, root: string): string {
  const path = configRelativePath(configPath) ?? configPath;
  const agents = `${agentFolderOf(root)}/`;
  if (path.startsWith(agents) && AGENT_FILE_NAME.test(path.slice(agents.length))) return `${CONFIG_TREE.agents}/${path.slice(agents.length)}`;
  const skills = skillsFolderOf(root);
  if (path === skills) return CONFIG_TREE.skills;
  if (path.startsWith(`${skills}/`)) return `${CONFIG_TREE.skills}/${path.slice(skills.length + 1)}`;
  return `${CONFIG_TREE.config}/${path}`;
}

/** The skills folder beside root manifest `root`: `skills`, or `config/skills` for `config/kortix.yaml`. */
export function skillsFolderOf(root: string): string {
  return `${root.slice(0, root.lastIndexOf('/') + 1)}skills`;
}

/**
 * The tree path whose level config path `configPath` takes: its own tree
 * path ({@link treePath}), except a path of an agents folder: the one
 * beside the root (`agents`, or `config/agents` for `config/kortix.yaml`)
 * and the `agents` config folder of the repository root. The folder itself
 * takes `/Agents`, and `<folder>/<n>` and every path below or beside it
 * (`<folder>/<n>.md`, `<folder>/<n>/prompt.md`) take the agent file
 * `/Agents/<n>.yaml`. So the level of an agent's prompt is its agent's: a
 * `/Config` grant never opens it, and the closed-agent scope hides it by the
 * agent's name. Beside a root in a folder (`config/kortix.yaml`), the
 * repository root's `skills` folder takes `/Skills` the same way
 * (`skills/<s>/…` takes `/Skills/<s>/…`). Only the level moves: the Files
 * tree still shows the path where {@link treePath} puts it.
 */
export function levelTreePath(configPath: string, root: string): string {
  const tree = treePath(configPath, root);
  if (tree.startsWith(`${CONFIG_TREE.agents}/`)) return tree;
  const name = agentFolderEntry(configPath, root);
  if (name !== null) return name ? `${CONFIG_TREE.agents}/${name}.yaml` : CONFIG_TREE.agents;
  // Beside a root in a folder, the repository root's `skills` folder takes the level of `/Skills`, as its write
  // action is `project.skill.write` (never looser than at the top, `configWriteAction`).
  const path = configRelativePath(configPath) ?? configPath;
  if (tree.startsWith(`${CONFIG_TREE.config}/`) && configFolderOf(path) === 'skills') {
    return path === 'skills' ? CONFIG_TREE.skills : `${CONFIG_TREE.skills}/${path.slice('skills/'.length)}`;
  }
  return tree;
}

/**
 * Every config path whose own level tree path ({@link ownLevelTreePath}) is
 * `tree`: the one {@link configTreeSource} names, and beside a root in a
 * folder (`config/kortix.yaml`), for `/Skills` and a path below it, the
 * repository root's `skills/<rest>` too. Config grants stand on level tree
 * paths, so a grant on `tree` names a file while any of these holds one.
 */
export function levelTreeSources(tree: string, root: string): string[] {
  const own = configTreeSource(tree, root);
  const out = own === null ? [] : [own];
  if (skillsFolderOf(root) === 'skills') return out;
  if (tree === CONFIG_TREE.skills) out.push('skills');
  else if (tree.startsWith(`${CONFIG_TREE.skills}/`)) out.push(`skills/${tree.slice(CONFIG_TREE.skills.length + 1)}`);
  return out;
}

/**
 * The level tree path ({@link levelTreePath}) of config path `configPath`
 * when it names that path itself: its own tree path, or the `/Skills` path
 * of the repository root's `skills` folder beside a root in a folder. Null
 * for a path whose level is another file's: a path of an agents folder that
 * is not the agent file beside the root (an agent's prompt takes its agent
 * file's level, and removing it never touches that file's grants).
 */
export function ownLevelTreePath(configPath: string, root: string): string | null {
  const level = levelTreePath(configPath, root);
  const path = configRelativePath(configPath) ?? configPath;
  return levelTreeSources(level, root).includes(path) ? level : null;
}

/**
 * The agent a path of an agents folder ({@link levelTreePath}) belongs to:
 * the first name below the folder, up to its first dot; `''` for the folder
 * itself; null for a path of no agents folder.
 */
function agentFolderEntry(configPath: string, root: string): string | null {
  const path = configRelativePath(configPath) ?? configPath;
  for (const folder of new Set([`${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`, AGENT_FILES_DIR])) {
    if (path === folder) return '';
    if (path.startsWith(`${folder}/`)) return path.slice(folder.length + 1).split('/')[0]!.split('.')[0]!;
  }
  return null;
}

/**
 * The action whose rule decides config path `configPath` at its level tree
 * path `tree`: `project.agent.write` in `/Agents`, else the action that
 * writes the path beside root manifest `root` ({@link configWriteAction},
 * never looser than at the repository root).
 */
function levelAction(configPath: string, tree: string, root: string | undefined): ConfigWriteAction {
  return pathWithinFolder(tree, CONFIG_TREE.agents) ? PROJECT_ACTIONS.PROJECT_AGENT_WRITE : configWriteAction(configPath, root);
}

/**
 * The tree path whose level tree path `tree` takes ({@link levelTreePath}
 * of its config path): `/Config/agents/<n>.md` takes `/Agents/<n>.yaml`,
 * `/Config/agents` takes `/Agents`; every other tree path, and one that is
 * no config path, takes its own.
 */
export function levelTreeOf(tree: string, root: string): string {
  const source = configTreeSource(tree, root);
  return source ? levelTreePath(source, root) : tree;
}

/** What a principal may do, as IAM answers it for this request: `authorize` of each config write action asked. */
export type ConfigMay = (action: ConfigWriteAction) => boolean;

/**
 * A person's or a service account's level at a config path from its role
 * (live, per request, never stored). It equals today's check 2: write when
 * IAM grants the action that writes the path today
 * ({@link configWriteAction} of the config path, beside root manifest
 * `root`), manage for an agent file (`/Agents`) with `project.agent.write`.
 * Below write, the read terms (Drive-style Access Plan A4.1): `/Agents`
 * reads with no action (`project.read` reads every agent's view); `/Skills`
 * and `/Config` read only with `project.file.read` (`fileRead`), else none.
 * The usable agents and skills are the read scope's `hidden`
 * ({@link configAccessLevel}).
 */
export function roleRule(may: ConfigMay, configPath: string, tree: string, fileRead = true, root?: string): PathLevel {
  return liveRule(may, configPath, tree, fileRead, root);
}

/**
 * An agent's level at a config path while no seeded grant decides it (the
 * live agent rule): the same as {@link roleRule}, where `may` and `fileRead`
 * are IAM's answers for the agent, its list ∩ ceiling. The automerge term
 * joins it with the write decision (A3); the seed (A2.3) freezes it into
 * grants.
 */
export function agentRule(may: ConfigMay, configPath: string, tree: string, fileRead = true, root?: string): PathLevel {
  return liveRule(may, configPath, tree, fileRead, root);
}

function liveRule(may: ConfigMay, configPath: string, tree: string, fileRead: boolean, root: string | undefined): PathLevel {
  const action = levelAction(configPath, tree, root);
  if (may(action)) return action === PROJECT_ACTIONS.PROJECT_AGENT_WRITE && pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
  return fileRead || pathWithinFolder(tree, CONFIG_TREE.agents) ? 'read' : 'none';
}

/**
 * The best level of `grants` at tree path `tree`: a grant covers its path
 * and everything below it (`pathWithinFolder`); a grant on a file covers that
 * file alone. None: no grant covers it.
 */
export function grantLevel(grants: readonly Pick<FolderGrant, 'path' | 'level'>[], tree: string): PathLevel {
  let best: PathLevel = 'none';
  for (const g of grants) if (RANK[g.level] > RANK[best] && pathWithinFolder(tree, g.path)) best = g.level;
  return best;
}

/** The config facts of one principal with `path_access` on: loaded once per request. */
export interface ConfigAccessFacts {
  kind: ConfigPrincipalKind;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The config grants that reach the principal ({@link loadConfigPrincipal}). */
  grants: readonly FolderGrant[];
  /** Every config grant of the project, to whomever (AD28 reads another agent's). Absent: the caller read none. */
  projectGrants?: readonly FolderGrant[];
  /**
   * The workspace was seeded (A2.3, {@link pathAccessSeedOf}): an agent's
   * level is its grants only, never its live rule. Absent or false: the live
   * agent rule still decides (T12: `KORTIX_PATH_ACCESS=on` seeds nothing).
   */
  seeded?: boolean;
  /**
   * The principal holds `project.file.read`, the read term of the rule at
   * `/Skills` and `/Config` ({@link roleRule}). Absent: the decision point
   * asked its own read right before it asks the level, and that right
   * stands for the term. Every read of the read scope today does (the file
   * and version routes ask `project.file.read`, a change request's diff
   * `project.gitops.read`, a by-name route `project.read`), and so does
   * check 2, which decides no read.
   */
  fileRead?: boolean;
  /**
   * The scope of the workspace key the principal acts with (a PAT with
   * `account_tokens.scopes`): it caps the level. A config grant never raises
   * a path above read where the scope does not hold the path's write action
   * ({@link grantWithinScope}). Absent: no key scope (a browser login, an
   * unscoped PAT, a session).
   */
  keyScopes?: KeyScopes | null;
}

/**
 * The level a config grant gives at tree path `tree`, whose write action is
 * `action`, under the acting key's scope: `granted`, but at most read where
 * the scope does not hold `action`; and in `/Skills` and `/Config`, which
 * read only with `project.file.read` ({@link roleRule}), none where the key
 * may not read files: its scope leaves `project.file.read` out, or IAM
 * refuses it the read (`fileRead` false: the scope holds it, the role does
 * not). The raw read routes decide the same: a key reads a file only with
 * `project.file.read`, never through a grant
 * (projects/lib/http-project-access.ts `ConfigRequestPaths`). A key never
 * exceeds its scope, and a grant to its person does not widen it. `fileRead`
 * absent: the decision point asked the read itself.
 */
export function grantWithinScope(granted: PathLevel, tree: string, action: string, keyScopes: KeyScopes | null | undefined, fileRead?: boolean): PathLevel {
  if (!keyScopes || granted === 'none') return granted;
  const readsFiles = fileRead !== false && keyScopeAllows(keyScopes, PROJECT_ACTIONS.PROJECT_FILE_READ);
  if (!readsFiles && !pathWithinFolder(tree, CONFIG_TREE.agents)) return 'none';
  return RANK[granted] > RANK.read && !keyScopeAllows(keyScopes, action) ? 'read' : granted;
}

/** What {@link configAccessLevel} reads of {@link ConfigAccessFacts}: a grant's path and level only. */
export type LevelAccessFacts = Omit<ConfigAccessFacts, 'grants' | 'projectGrants'> & { grants: readonly Pick<FolderGrant, 'path' | 'level'>[] };

/**
 * The level at config path `path` with `path_access` on: the best of the
 * principal's rule (an agent's live rule, else its role's; a borrowed
 * session's is its person's) and its config grants. A path the read scope
 * hides (`hidden`: a file of an agent or a skill IAM closes to the
 * principal) takes no rule; a grant still opens it.
 */
export function configAccessLevel(path: string, facts: Pick<ConfigPathFacts, 'writes' | 'hidden'>, access: LevelAccessFacts): PathLevel {
  const tree = levelTreePath(path, access.root);
  const may: ConfigMay = (action) => facts.writes.has(action);
  const fileRead = access.fileRead ?? true;
  // Grants only, once seeded: the agent's `kortix_permissions` no longer move a path's level (T10).
  const seededAgent = access.kind === 'agent' && access.seeded === true;
  const rule =
    seededAgent || facts.hidden?.(path)
      ? 'none'
      : access.kind === 'agent'
        ? agentRule(may, path, tree, fileRead, access.root)
        : roleRule(may, path, tree, fileRead, access.root);
  const granted = grantWithinScope(grantLevel(access.grants, tree), tree, levelAction(path, tree, access.root), access.keyScopes, access.fileRead);
  return RANK[granted] > RANK[rule] ? granted : rule;
}

const LEVEL_BY_ROLE: Record<string, FolderLevel> = { 'folder-reader': 'read', 'folder-writer': 'write', 'folder-manager': 'manage' };

/**
 * Every live config grant of a project: `kortix.role_assignments` rows with
 * `object_type = 'config'` and a tree path as the object id, at the levels of
 * the folder roles. Never a `folder` row: those are the Files grants, which
 * mounts, Drive listings and search read. A grant to a person or a team
 * counts here, unlike in Files.
 */
export async function listConfigGrants(projectId: string): Promise<FolderGrant[]> {
  const rows = await db
    .select({
      assignmentId: roleAssignments.assignmentId,
      principalType: roleAssignments.principalType,
      principalId: roleAssignments.principalId,
      objectId: roleAssignments.objectId,
      source: roleAssignments.source,
      roleKey: iamRoles.key,
    })
    .from(roleAssignments)
    .innerJoin(iamRoles, eq(iamRoles.roleId, roleAssignments.roleId))
    .where(
      and(
        objectGrantScoped(),
        eq(roleAssignments.scopeId, projectId),
        eq(roleAssignments.objectType, 'config'),
        isNull(iamRoles.accountId),
        or(isNull(roleAssignments.expiresAt), sql`${roleAssignments.expiresAt} > now()`),
      ),
    )
    .orderBy(asc(roleAssignments.createdAt));
  return rows.flatMap((r) => {
    const level = LEVEL_BY_ROLE[r.roleKey];
    const principalType = r.principalType === 'service_account' ? 'agent' : r.principalType === 'user' || r.principalType === 'group' ? r.principalType : null;
    if (!level || !r.objectId || !principalType) return [];
    return [{ grantId: r.assignmentId, path: r.objectId, level, principalType, principalId: r.principalId, source: r.source }];
  });
}

/**
 * The principal of `actor` with `path_access` on, and the config grants of
 * `projectId` that reach it: a person's to them and to their teams, an
 * agent's or a service account's to its service account. A session never
 * reaches a grant to its person or their teams (decision AD12, as a Drive
 * share): an activated agent session (its service account has a role, and
 * it authorizes as the agent) reaches its service account's grants only; a
 * session-bound PAT, My Kortix and an ungoverned agent session reach none,
 * and their level is the live rule. Reads the project's config grants once
 * (none for a session that reaches none); the token row (a PAT, or an agent's or a bot's token) and the
 * person's teams (only when a grant names a team) come from IAM's memos.
 */
export async function loadConfigPrincipal(actor: Actor, projectId: string): Promise<Omit<ConfigAccessFacts, 'root'>> {
  const credential = actor.credential;
  // Every token credential: a PAT, and a key or a session token of an agent or a bot (`agent_session`), whose row
  // may carry a key scope (accounts/core/workspace-keys.ts). The kind reads a PAT's binding only.
  const binding = credential.kind === 'pat' || credential.kind === 'agent_session' ? (await actingTokenBinding(actor)).binding : null;
  const kind = configPrincipalKind(credential, credential.kind === 'pat' ? binding : null);
  const agentId =
    credential.kind === 'service_account' || (credential.kind === 'agent_session' && (kind === 'agent' || kind === 'service_account' || credential.activated))
      ? credential.serviceAccountId
      : null;
  // A session that acts for its person (`borrowed`) and is no activated agent: the live rule only.
  if (kind === 'borrowed' && agentId === null) return { kind, grants: [] };
  // A workspace key's scope caps every level its grants give (`grantWithinScope`).
  const scoped = binding?.scopes ? { keyScopes: binding.scopes } : {};
  const grants = await listConfigGrants(projectId);
  if (grants.length === 0) return { kind, grants, projectGrants: grants, ...scoped };
  let subject: FolderSubject;
  if (agentId !== null) {
    subject = { agentId, projectFolderMade: false };
  } else {
    const teams = grants.some((g) => g.principalType === 'group') ? await resolvePrincipal({ type: 'user', id: actor.userId }, actor.accountId) : null;
    subject = { userId: actor.userId, groupIds: new Set(teams?.groupIds ?? []), projectFolderMade: false };
  }
  return { kind, grants: grants.filter((g) => grantReaches(g, subject)), projectGrants: grants, ...scoped };
}

// ─── Read gates with path_access on (Drive-style Access Plan A2.11) ─────────

/**
 * A person's level at config path `configPath` for a read gate that IAM
 * refused `project.file.read`: the role rule with no write action and no
 * file read ({@link roleRule}: read in `/Agents`, none in `/Skills` and
 * `/Config`) and the config grants that reach them, at its level tree path
 * ({@link levelTreePath}: an agent's prompt at its agent file). The read
 * scope hides the agents and skills IAM closes after the gate
 * (projects/lib/project-resources.ts), so this level asks no scope. A write
 * action never counts here: the gate asks a read.
 */
export function gateReadLevel(configPath: string, root: string, grants: readonly Pick<FolderGrant, 'path' | 'level'>[]): PathLevel {
  const tree = levelTreePath(configPath, root);
  return maxLevel(roleRule(() => false, configPath, tree, false, root), grantLevel(grants, tree));
}

/**
 * Whether a person reads some config path in folder `folder` (a config path;
 * `''`: the whole config) by {@link gateReadLevel}: the folder's own level,
 * an agents folder inside it (the rule reads `/Agents`), or a config grant
 * on a path inside it. A listing, an archive, a search and the config
 * versions ask it; the read scope then filters each path by its level.
 */
export function gateReadsUnder(folder: string, root: string, grants: readonly Pick<FolderGrant, 'path' | 'level'>[]): boolean {
  if (folder === '' || pathLevelAtLeast(gateReadLevel(folder, root, grants), 'read')) return true;
  const inside = (path: string) => path.startsWith(`${folder}/`);
  if ([agentFolderOf(root), AGENT_FILES_DIR].some(inside)) return true;
  return grants.some((g) => pathLevelAtLeast(g.level, 'read') && levelTreeSources(g.path, root).some(inside));
}

/**
 * What a config read gate asks of the level (projects/lib/http-project-access.ts
 * `ConfigRequestPaths`): `paths`, each read; with `under`, the folders each
 * listed ({@link gateReadsUnder}).
 */
export interface ConfigReadRequest {
  paths: readonly string[];
  under?: boolean;
}

/**
 * Whether `actor` is a person whose level reads `request` ({@link gateReadLevel},
 * {@link gateReadsUnder}), for a root manifest at `root`. The
 * `project.file.read` gate of the config content routes asks it after IAM
 * refused the read (Drive-style Access Plan S4, A2.11). Only a person: a
 * session never reaches its person's grants, and an agent's or a service
 * account's read right stays its own (its list, its role), so the seed,
 * which freezes every agent's rule into grants, moves no gate (T3). Only
 * with no key scope: a workspace key whose scope leaves the read out stays
 * without it. Reads the project's config grants once.
 */
export async function configLevelReads(actor: Actor, projectId: string, root: string, request: ConfigReadRequest): Promise<boolean> {
  const { kind, grants, keyScopes } = await loadConfigPrincipal(actor, projectId);
  // A workspace key with a scope acts inside that scope only: neither the rule nor a grant to its person stands for a right it left out.
  if (kind !== 'person' || keyScopes || request.paths.length === 0) return false;
  if (request.under) return request.paths.every((folder) => gateReadsUnder(folder, root, grants));
  return request.paths.every((path) => pathLevelAtLeast(gateReadLevel(path, root, grants), 'read'));
}

/**
 * Whether the role rule at `fileRead` (IAM's `project.file.read` answer)
 * reads every top folder of the config tree ({@link roleRule}): `/Agents`
 * always, `/Skills` and `/Config` only with the read. A read scope applies
 * to a caller it leaves a top folder below read
 * (projects/lib/project-resources.ts `scopeRules`), whatever IAM's agent and
 * skill rules let it use.
 */
export function roleRuleReadsEveryTop(fileRead: boolean, root: string): boolean {
  return CONFIG_TREE_FOLDERS.every((top) => {
    const folder = configTreeSource(top, root)!;
    return pathLevelAtLeast(roleRule(() => false, folder, top, fileRead, root), 'read');
  });
}

/**
 * The person's level on agent `name`'s file `/Agents/<name>.yaml` when IAM
 * refused `project.agent.write` (the rule's manage term): read by the rule,
 * raised by the config grants that reach them, capped by the acting key's
 * scope ({@link grantWithinScope}). A route that writes an agent's
 * permission lines outside its file (the connector access route, AD13, M4)
 * asks it at manage. Only a person: an agent never gives itself accounts
 * (the grant ceiling does not cover them), and a session never reaches its
 * person's grants. Reads the project's config grants once.
 */
export async function personAgentFileLevel(actor: Actor, projectId: string, name: string): Promise<PathLevel> {
  const { kind, grants, keyScopes } = await loadConfigPrincipal(actor, projectId);
  if (kind !== 'person') return 'none';
  const tree = agentTreePath(name);
  return maxLevel('read', grantWithinScope(grantLevel(grants, tree), tree, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, keyScopes));
}

/**
 * A person's level on the project folder (`/Project`) from the project
 * actions it follows (drives/project-folder.ts `personProjectFolderLevel`):
 * write with `project.file.write` and `project.gitops.push` (what
 * `PUT /workspaces/:id/files/content` asks), read with `project.file.read`,
 * else null: no grant.
 */
export function projectFolderLevelOf(held: { read: boolean; write: boolean; push: boolean }): 'read' | 'write' | null {
  if (held.write && held.push) return 'write';
  return held.read ? 'read' : null;
}

// ─── Config grants: the tree, the seed, the store (Drive-style Access Plan A2.3, A2.5) ───

/** `path` is a config tree path: one of the tree's top folders, or a path below one. */
export function isConfigTreePath(path: string): boolean {
  return Object.values(CONFIG_TREE).some((top) => pathWithinFolder(path, top));
}

/**
 * The level at tree path `tree` (a file or a folder of the config tree) with
 * `path_access` on, for the share routes (design §1 `roleRule` and
 * `agentRule`): the best of the principal's rule and its config grants.
 * `tree` is a level tree path ({@link levelTreeOf}). The rule: the tree
 * path's write action ({@link configTreeWriteAction}) gives manage in
 * `/Agents` and write elsewhere; else `/Agents` reads (every member holds
 * `project.read`), and `/Skills` and `/Config` read with
 * `project.file.read`, else none. A seeded agent takes its grants only.
 * `may` answers the write action and `project.file.read`.
 *
 * The agent and skill read scope (`scope`): a path of an agent or a skill
 * IAM closes to the principal takes no rule, as on a read
 * ({@link configAccessLevel} `hidden`); a grant still opens it. A folder
 * that holds such a path (`/Agents` while IAM closes an agent) gives write
 * by the rule, never manage: a share of it would open what the principal
 * cannot see. The key scope caps the grants ({@link grantWithinScope}).
 */
export function configShareLevel(
  tree: string,
  root: string,
  may: (action: string) => boolean,
  access: Pick<ConfigAccessFacts, 'kind' | 'grants' | 'seeded' | 'keyScopes'>,
  scope: { closed: boolean; holdsClosed: boolean } = { closed: false, holdsClosed: false },
): PathLevel {
  const action = configTreeWriteAction(tree, root);
  const inAgents = pathWithinFolder(tree, CONFIG_TREE.agents);
  const rule: PathLevel =
    (access.kind === 'agent' && access.seeded === true) || scope.closed
      ? 'none'
      : may(action)
        ? inAgents && !scope.holdsClosed
          ? 'manage'
          : 'write'
        : inAgents || may(PROJECT_ACTIONS.PROJECT_FILE_READ)
          ? 'read'
          : 'none';
  const granted = grantWithinScope(grantLevel(access.grants, tree), tree, action, access.keyScopes);
  return RANK[granted] > RANK[rule] ? granted : rule;
}

/** The write action a path of the tree takes, for the share dialog's general access (the role rule). */
export function configTreeWriteAction(tree: string, root: string): ConfigWriteAction {
  const path = configTreeSource(tree, root);
  if (pathWithinFolder(tree, CONFIG_TREE.agents)) return PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
  if (pathWithinFolder(tree, CONFIG_TREE.skills)) return PROJECT_ACTIONS.PROJECT_SKILL_WRITE;
  return path ? configWriteAction(path, root) : PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}

/**
 * The level the role rule gives a person whose role grants `tree`'s write
 * action ({@link configTreeWriteAction}): manage in `/Agents`, else write.
 * Every other person with project access reads it.
 */
export function configRoleRuleLevel(tree: string): 'manage' | 'write' {
  return pathWithinFolder(tree, CONFIG_TREE.agents) ? 'manage' : 'write';
}

/**
 * The level the role rule gives every other person with project access at
 * `tree`: the built-in member, whose role holds neither `tree`'s write
 * action nor `project.file.read` ({@link roleRule}): read in `/Agents`, none
 * in `/Skills` and `/Config`. A role that reads the workspace's files reads
 * every path; a config grant adds to it.
 */
export function configRoleRuleOthersLevel(tree: string, root: string): 'read' | 'none' {
  return roleRule(() => false, configTreeSource(tree, root) ?? tree, tree, false, root) === 'none' ? 'none' : 'read';
}

/**
 * The project metadata key of the seed marker: `{ version, at }`, the
 * version of the last seed and the time of the first (A2.3).
 */
export const PATH_ACCESS_SEED_KEY = 'path_access_seed';

/**
 * The project metadata key a save writes (`true`) when the config grant
 * upkeep after it failed (projects/config-source/config-grant-upkeep.ts):
 * the next save of the workspace prunes every stale config grant before its
 * own upkeep, then clears it; so does the next seed.
 */
export const PATH_ACCESS_RECONCILE_KEY = 'path_access_reconcile_pending';

/** Whether a save left `metadata`'s workspace to reconcile its config grants ({@link PATH_ACCESS_RECONCILE_KEY}). */
export function pathAccessReconcilePending(metadata: unknown): boolean {
  return !!metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>)[PATH_ACCESS_RECONCILE_KEY] === true;
}

export interface PathAccessSeedMarker {
  /** The config volume version the agents were read at. */
  version: string;
  /** When the seed ran (ISO 8601). */
  at: string;
}

/** The seed marker of a project's metadata, or null: the workspace was never seeded. */
export function pathAccessSeedOf(metadata: unknown): PathAccessSeedMarker | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const marker = (metadata as Record<string, unknown>)[PATH_ACCESS_SEED_KEY];
  if (!marker || typeof marker !== 'object') return null;
  const { version, at } = marker as Record<string, unknown>;
  return typeof version === 'string' && typeof at === 'string' ? { version, at } : null;
}

/** An agent's level at each top folder of the tree, as its live rule answers it (A2.3). */
export interface AgentSeedLevels {
  agents: 'manage' | 'read';
  skills: PathLevel;
  config: PathLevel;
}

/**
 * The live agent rule at the top of each tree folder, the automerge term
 * included (design §1 `agentRule`, trap T3: an agent whose change is held
 * today is held after the seed): `/Agents` manage with `project.agent.write`
 * and automerge, else read; `/Skills` write with `project.skill.write` and
 * automerge, read with `project.file.read`, else none; `/Config` the same
 * with `project.file.write`. `may` is IAM's answer for the agent (its list
 * ∩ its ceiling); `automerge` is `agentMayAutomerge`.
 */
export function agentSeedLevels(may: (action: string) => boolean, automerge: boolean): AgentSeedLevels {
  const reads: PathLevel = may(PROJECT_ACTIONS.PROJECT_FILE_READ) ? 'read' : 'none';
  return {
    agents: automerge && may(PROJECT_ACTIONS.PROJECT_AGENT_WRITE) ? 'manage' : 'read',
    skills: automerge && may(PROJECT_ACTIONS.PROJECT_SKILL_WRITE) ? 'write' : reads,
    config: automerge && may(PROJECT_ACTIONS.PROJECT_FILE_WRITE) ? 'write' : reads,
  };
}

/**
 * The config grants that hold an agent's seed levels: `/Agents`, its own
 * file `ownFile` (read, AD19), `/Skills` and `/Config`; none for a level of
 * none. `readOnly` caps every level at read (AD27, a new agent's seed).
 */
export function agentSeedGrants(levels: AgentSeedLevels, ownFile: string, readOnly = false): Array<{ path: string; level: FolderLevel }> {
  const cap = (level: PathLevel): PathLevel => (readOnly && RANK[level] > RANK.read ? 'read' : level);
  const rows: Array<{ path: string; level: PathLevel }> = [
    { path: CONFIG_TREE.agents, level: cap(levels.agents) },
    { path: ownFile, level: 'read' },
    { path: CONFIG_TREE.skills, level: cap(levels.skills) },
    { path: CONFIG_TREE.config, level: cap(levels.config) },
  ];
  return rows.flatMap((r) => (r.level === 'none' ? [] : [{ path: r.path, level: r.level }]));
}

/**
 * The actions that decide a config path today. On a seeded workspace they
 * no longer open or close an agent's paths: its config grants do. The
 * manifest validator warns when an agent's `kortix_permissions` adds one
 * ({@link configPathActionWarning}).
 */
const PATH_DECIDING_ACTIONS: readonly string[] = [
  PROJECT_ACTIONS.PROJECT_AGENT_WRITE,
  PROJECT_ACTIONS.PROJECT_SKILL_WRITE,
  PROJECT_ACTIONS.PROJECT_FILE_WRITE,
  PROJECT_ACTIONS.PROJECT_CONFIG_AUTOMERGE,
];

/** The warning the manifest validator gives for an agent list that adds a path-deciding action on a seeded workspace. */
export const CONFIG_PATH_ACTION_WARNING = 'this action does not open agent files while Drive-style access is on; share the folder';

/** The path-deciding actions an agent list holds (legacy or workspace spelling), each once; every one for `all`. */
export function pathDecidingActions(permissions: readonly string[] | 'all', normalize: (action: string) => string): string[] {
  if (permissions === 'all') return [...PATH_DECIDING_ACTIONS];
  return [...new Set(permissions.map(normalize).filter((a) => PATH_DECIDING_ACTIONS.includes(a)))];
}

const ROLE_BY_LEVEL: Record<FolderLevel, string> = { read: 'folder-reader', write: 'folder-writer', manage: 'folder-manager' };

/** How the grant store names a principal kind: an agent is its service account. */
export const storedPrincipalType = (type: FolderPrincipalType): 'user' | 'group' | 'service_account' => (type === 'agent' ? 'service_account' : type);

/**
 * Give one principal one level on one config tree path, replacing what it
 * had there (the twin of `setFolderGrant`, drives/service.ts): one level per
 * (principal, path), roles `folder-reader|writer|manager`, object type
 * `config`, never a `folder` row (T7). The caller checked who may.
 */
export async function setConfigGrant(input: {
  accountId: string;
  projectId: string;
  path: string;
  principal: { type: FolderPrincipalType; id: string };
  level: FolderLevel;
  source: 'manual' | 'system' | 'seed';
  grantedBy: string | null;
}): Promise<string> {
  const principalType = storedPrincipalType(input.principal.type);
  const assignment = await assignRole(SYSTEM_ACTOR, input.accountId, {
    principal: { type: principalType, id: input.principal.id },
    roleKey: ROLE_BY_LEVEL[input.level],
    scope: { type: 'project', id: input.projectId },
    object: { type: 'config', id: input.path },
    source: input.source,
    grantedBy: input.grantedBy,
  });
  const others = await db
    .select({ id: roleAssignments.assignmentId })
    .from(roleAssignments)
    .where(
      and(
        eq(roleAssignments.accountId, input.accountId),
        objectGrantScoped(),
        eq(roleAssignments.scopeId, input.projectId),
        eq(roleAssignments.objectType, 'config'),
        eq(roleAssignments.objectId, input.path),
        eq(roleAssignments.principalType, principalType),
        eq(roleAssignments.principalId, input.principal.id),
        ne(roleAssignments.assignmentId, assignment.assignmentId),
      ),
    );
  for (const o of others) await revokeAssignment(SYSTEM_ACTOR, input.accountId, o.id, { skipWriterAuthz: true });
  return assignment.assignmentId;
}

/**
 * Run `fn` in one transaction that holds the project's config grant lock:
 * the seed, a share, and the grants a save keeps in line take turns, so a
 * seed never reads a person's share half written (T20).
 */
export function withConfigGrantLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  return withDbTransaction(async () => {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`config-grants:${projectId}`}, 0))`);
    return fn();
  });
}

/** Remove one config grant (audited, the caches dropped). The caller checked who may. */
export async function removeConfigGrant(accountId: string, grantId: string): Promise<void> {
  await revokeAssignment(SYSTEM_ACTOR, accountId, grantId, { skipWriterAuthz: true });
}

/** A stored config grant row: {@link FolderGrant} with its grant id, source and stored principal id. */
export type ConfigGrantRow = FolderGrant & { grantId: string; source: string };

/**
 * The config grants of `projectId` on tree path `path` or below it, or held
 * by one of the service accounts `principals` (an agent's own grants
 * anywhere): the rows a removed path or agent leaves behind (T16).
 */
export async function configGrantsOf(projectId: string, scope: { paths?: readonly string[]; principals?: readonly string[] }): Promise<ConfigGrantRow[]> {
  const paths = scope.paths ?? [];
  const principals = new Set(scope.principals ?? []);
  if (paths.length === 0 && principals.size === 0) return [];
  return (await listConfigGrants(projectId)).filter(
    (g): g is ConfigGrantRow =>
      g.grantId !== undefined &&
      g.source !== undefined &&
      (paths.some((p) => pathWithinFolder(g.path, p)) || (g.principalType === 'agent' && principals.has(g.principalId))),
  );
}

// ─── Config in the Files tree (Drive-style Access Plan A2.1, PR6a) ─────────

/**
 * The top folders of the config tree, as the Files tree lists them while
 * `path_access` is on (decision AD15): `/Agents`, `/Skills`, `/Config`.
 */
export const CONFIG_TREE_FOLDERS: readonly string[] = [CONFIG_TREE.agents, CONFIG_TREE.skills, CONFIG_TREE.config];

/** The top folder of the config tree that holds Files path `path` (exact case), or null: the path is the Drive's. */
export function configTreeFolderOf(path: string): string | null {
  return CONFIG_TREE_FOLDERS.find((folder) => pathWithinFolder(path, folder)) ?? null;
}

/**
 * The config path of tree path `tree` for a root manifest at `root`: the
 * inverse of {@link treePath}. A tree folder answers its config folder
 * (`/Config/workflows` → `workflows`, `/Skills/triage` → `skills/triage`,
 * or `config/skills/triage` for `config/kortix.yaml`).
 * Null for a top folder itself and for a tree path no config path maps to:
 * `/Agents/<x>` that is not one `<name>.yaml` or `.yml`, `/Config/skills/…`
 * (it is `/Skills/…`), `/Config/agents/<n>.yaml` beside the root (it is
 * `/Agents/<n>.yaml`), a path that climbs or names no file.
 */
export function configPathOf(tree: string, root: string): string | null {
  const top = CONFIG_TREE_FOLDERS.find((folder) => tree.startsWith(`${folder}/`));
  if (!top) return null;
  const rest = tree.slice(top.length + 1);
  const candidate = top === CONFIG_TREE.agents ? `${agentFolderOf(root)}/${rest}` : top === CONFIG_TREE.skills ? `${skillsFolderOf(root)}/${rest}` : rest;
  const path = configRelativePath(candidate);
  return path && treePath(path, root) === tree ? path : null;
}

/** The agent folder beside root manifest `root`: `agents`, or `config/agents` for `config/kortix.yaml`. */
function agentFolderOf(root: string): string {
  return `${root.slice(0, root.lastIndexOf('/') + 1)}${AGENT_FILES_DIR}`;
}

/**
 * The config write actions IAM grants the principal of a Files tree request:
 * asks (`ask`) each action that writes `/Agents`, `/Skills` or `/Config`
 * once, at once. The tree's level reads them as `ConfigPathFacts.writes`.
 */
export async function loadConfigTreeWrites(ask: (action: ConfigWriteAction) => Promise<boolean>): Promise<ReadonlySet<string>> {
  const actions = [...new Set(Object.values(CONFIG_FOLDER_WRITE))];
  const held = await Promise.all(actions.map(ask));
  return new Set<string>(actions.filter((_, i) => held[i]));
}

/**
 * The level at a top folder of the config tree (`/Agents`, `/Skills`,
 * `/Config`): the principal's rule ({@link roleRule}, {@link agentRule}) at
 * the config folder it stands on ({@link configTreeSource}), with the
 * write actions `writes` and the read term `access.fileRead`, and the config
 * grants on it, capped by the key scope ({@link grantWithinScope}). A seeded
 * agent takes its grants only (A2.3). The read scope never hides a top folder: it hides an agent's
 * file or a skill's folder below one. A path below a top folder takes the
 * read scope's level (projects/lib/project-resources.ts `configTreeLevels`).
 */
export function configTreeTopLevel(top: string, writes: ReadonlySet<string>, access: ConfigAccessFacts): PathLevel {
  if (!CONFIG_TREE_FOLDERS.includes(top)) return 'none';
  const folder = configTreeSource(top, access.root)!;
  const may: ConfigMay = (action) => writes.has(action);
  const fileRead = access.fileRead ?? true;
  // Grants only, once seeded (Q5), as below a top folder ({@link configAccessLevel}).
  const rule =
    access.kind === 'agent' && access.seeded === true
      ? 'none'
      : access.kind === 'agent'
        ? agentRule(may, folder, top, fileRead, access.root)
        : roleRule(may, folder, top, fileRead, access.root);
  const granted = grantWithinScope(grantLevel(access.grants, top), top, levelAction(folder, top, access.root), access.keyScopes, access.fileRead);
  return RANK[granted] > RANK[rule] ? granted : rule;
}

/**
 * The config path tree path `tree` stands on: a top folder's config folder
 * (`/Agents`: the agent folder beside `root`, `/Skills`: the skills folder
 * beside it ({@link skillsFolderOf}),
 * `/Config`: `''`, the whole config), else {@link configPathOf}.
 */
export function configTreeSource(tree: string, root: string): string | null {
  if (tree === CONFIG_TREE.agents) return agentFolderOf(root);
  if (tree === CONFIG_TREE.skills) return skillsFolderOf(root);
  if (tree === CONFIG_TREE.config) return '';
  return configPathOf(tree, root);
}

// ─── The write decision with path_access on (Drive-style Access Plan PR4) ─────

/**
 * Decision AD26 (decided 2026-12-11: the recommended answer). A borrowed session
 * (My Kortix, a session of a workspace with no agents, an ungoverned agent
 * session that is not activated) acts as the person who starts it, capped
 * at this level. An activated agent session is no borrowed session: it is
 * kind `agent` ({@link configPrincipalKind}). At `read` its config saves always
 * become suggestions. Another answer is this one constant.
 */
export const BORROWED_CONFIG_LEVEL_CAP: Exclude<PathLevel, 'none'> = 'read';

/**
 * Decision AD28 (decided 2026-12-11: the recommended answer). AD20 also compares
 * path grants: agent X writes agent B's file only when X holds at least B's
 * level on each config path B has a config grant on. False: only the action
 * grants compare ({@link agentHoldsAgent}).
 */
export const AD20_COMPARES_PATH_GRANTS = true;

/**
 * Decision AD17 (decided 2026-12-11: the recommended answer). A suggestion (a held change) is
 * accepted by a person with at least this level on every path it changes
 * (a path whose agent permission lines change needs manage anyway, AD13).
 */
export const SUGGESTION_ACCEPT_LEVEL: 'write' | 'manage' = 'write';

/**
 * Decision AD37 (decided 2026-12-11: the Drive shared-drive rule, as Files
 * applies it to a shared folder, drives/routes.ts). A change that removes a
 * config path whose removal clears a config grant of another principal (a
 * person, a team, another agent; config-grant-upkeep.ts `clearedTreePaths`:
 * the removed file, and a skill folder whose last file goes) needs manage
 * there: the level that changes who has access. A workspace owner or admin
 * counts as manage, as for a share (projects/config-share.ts `mayShare`).
 * The remover's own grants, and a removed agent's own grants, name no other
 * principal. From write the change is held as a suggestion, like any path
 * below its need (AD2), and a merge of it needs manage too; the grants go
 * only when the removal lands. False: a removal needs write.
 */
export const REMOVAL_OF_SHARED_NEEDS_MANAGE = true;

/**
 * Decision AD17: whether a caller may accept a person's suggestion: a person
 * (`person`: a session token, or a personal access token) that no session
 * binds. A session (an agent, My Kortix), a service account and a bot key
 * never do.
 */
export function mayAcceptSuggestion(caller: { person: boolean; session: boolean }): boolean {
  return caller.person && !caller.session;
}

/**
 * Decision AD29 (decided 2026-12-11: the recommended answer). The root manifest
 * (`kortix.yaml`) and a file it imports at both sides that is no agent file
 * take section rights (check 3); the `/Config` level gates their write only
 * when the change edits bytes outside the sections it changes
 * (`bytesOutsideSectionsChanged`, change-request-policy.ts). This is the level such a file has before its sections are
 * checked: a person's and a service account's is write (the sections
 * decide); an agent's live rule writes only when it may automerge (T3:
 * without it, every agent held today would save a root section directly);
 * a borrowed session's is its cap (AD26). Another answer: the path's
 * {@link writeLevel} here.
 */
export function sectionFileLevel(kind: ConfigPrincipalKind, automerge: boolean): PathLevel {
  if (kind === 'borrowed') return BORROWED_CONFIG_LEVEL_CAP;
  if (kind === 'agent') return automerge ? 'write' : 'read';
  return 'write';
}

/**
 * The keys of an agent's block that are content only (AD13, an allowlist):
 * a change to any other key, an unknown or a future key included, is a
 * change of the agent's permission lines and needs manage on its file. Each
 * key of `AGENT_BLOCK_KEYS_V3` (manifest-schema) is classified:
 * - content: `title`, `description`, `color`, `primary` (the sidebar only),
 *   `mode` and `hidden` (deprecated: read as `primary`, or nothing),
 *   `prompt`, `model`, `variant`, `temperature`, `top_p`, `steps` (model
 *   tuning), `context` (how a full context searches its own session's
 *   record);
 * - the skills list (`skills`, {@link AGENT_WRITE_KEYS}): no permission
 *   line, write changes it (M4, AD39), and adding a skill also needs read on
 *   that skill ({@link skillsAdded});
 * - permission lines (not listed): `run` and `timeout` (a program agent runs
 *   a shell command with the project's secrets), `permission` (the tool
 *   policy), `enabled`, `codemode`, `options` (free-form provider options),
 *   `prompt_file` (which config file becomes the prompt: one the writer may
 *   not read), `tools`, `subagents`, `commands`, `extensions`,
 *   `connectors`, `connectors_required`, `policy_sets`, `secrets`, `apps`,
 *   `kortix_permissions`, `environment` (the sandbox and its network),
 *   `space` (the instructions and memory it reads), and every retired key
 *   (`env`, `file`, `disable`, …).
 */
export const AGENT_CONTENT_KEYS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'color',
  'primary',
  'mode',
  'hidden',
  'prompt',
  'model',
  'variant',
  'temperature',
  'top_p',
  'steps',
  'context',
]);

/**
 * The keys of an agent's block beside its content that write on its file
 * changes (Drive-style Access Plan A7.5; owner decision M4, PR #14147: "write
 * may change the prompt and the skills list"): the skills list. Every other
 * key that is not {@link AGENT_CONTENT_KEYS} is a permission line and needs
 * manage (AD13). User decision AD39 (2026-12-11): a change that adds a skill
 * to an agent's list also needs read on that skill, at any level the writer
 * has ({@link skillsAdded}, {@link skillReadLevel}): a session gets its
 * agent's own skills even where the agent's read on them is none (AD31), so
 * without it a writer would hand an agent files the writer cannot read.
 * Removing a skill needs write only.
 */
export const AGENT_WRITE_KEYS: ReadonlySet<string> = new Set(['skills']);

/** JSON with the keys of every object sorted: equal for equal YAML data. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/**
 * The `agents` map of one file's text: {} for no text, null when it does not
 * parse or holds no map there. `read`: the manifest parse (deprecated shapes
 * rewritten, as the runtime reads them), or the YAML as written.
 */
function agentBlocksOf(text: string | null, read: (text: string) => unknown = parseManifestText): Record<string, Record<string, unknown>> | null {
  if (text === null || !text.trim()) return {};
  try {
    const agents = (read(text) as Record<string, unknown> | null)?.agents;
    if (agents === undefined || agents === null) return {};
    if (typeof agents !== 'object' || Array.isArray(agents)) return null;
    return agents as Record<string, Record<string, unknown>>;
  } catch {
    return null;
  }
}

/**
 * Whether a change of one agent file from `before` to `after` (that file's
 * own text; null: absent) changes the permission lines of an agent it
 * declares (AD13, T19): every key but {@link AGENT_CONTENT_KEYS} and
 * {@link AGENT_WRITE_KEYS} (the skills list, M4), compared
 * per agent this file declares, on parsed values (key order and formatting
 * do not count), both as the runtime reads them (deprecated shapes
 * rewritten: `env` is `secrets`) and as written (a deprecated key the
 * runtime drops, such as `subagents`, still counts). An agent the change adds
 * changes them (its omitted lines are defaults, such as every secret); an
 * agent it removes changes none (a removal narrows). A side that does not
 * parse changes them (fail closed).
 */
export function agentPermissionLinesChanged(before: string | null, after: string | null): boolean {
  return linesChanged(before, after, parseManifestText) || linesChanged(before, after, parseYaml);
}

/** {@link agentPermissionLinesChanged} for one reading of the text (`agentBlocksOf`). */
function linesChanged(before: string | null, after: string | null, read: (text: string) => unknown): boolean {
  const was = agentBlocksOf(before, read);
  const now = agentBlocksOf(after, read);
  if (was === null || now === null) return true;
  for (const [name, block] of Object.entries(now)) {
    const old = Object.hasOwn(was, name) ? was[name] : undefined;
    if (!old || typeof old !== 'object' || !block || typeof block !== 'object') return true;
    for (const key of new Set([...Object.keys(old), ...Object.keys(block)])) {
      if (AGENT_CONTENT_KEYS.has(key) || AGENT_WRITE_KEYS.has(key)) continue;
      if (canonical((old as Record<string, unknown>)[key]) !== canonical((block as Record<string, unknown>)[key])) return true;
    }
  }
  return false;
}

/** One skill a change adds to an agent's list (AD39), and the tree path the writer must read. */
export interface SkillAdded {
  agent: string;
  /** The skill's name in the registry; `*`: every skill, those registered later too. */
  skill: string;
  /** `/Skills/<slug>` (the read scope's name of the skill); `/Skills` for `*`. */
  tree: string;
}

const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The parsed document of a manifest text; {} for no text, null when it does not parse. */
function manifestDocOf(text: string | null): Record<string, unknown> | null {
  if (text === null || !text.trim()) return {};
  try {
    const doc: unknown = parseManifestText(text);
    return isTable(doc) ? doc : null;
  } catch {
    return null;
  }
}

/**
 * The tree path of skill `name` registered at repository folder `folder`:
 * `/Skills/<slug>`, the slug the read scope and IAM's skill rule key it by
 * (`skillId`, projects/lib/project-resources.ts: the path below a `skills/`
 * folder, else the name).
 */
function skillTreeOf(name: string, folder: unknown): string {
  const path = typeof folder === 'string' ? folder.trim().replace(/\/+$/, '') : '';
  const slug = /(?:^|\/)skills\/(.+)$/.exec(path)?.[1];
  return `${CONFIG_TREE.skills}/${slug ?? name}`;
}

/** Whether a skills list selects every skill, those registered later too: `"*"`, `all`, a list that holds `"*"`, `{ exclude: [...] }`. */
const selectsEvery = (value: unknown): boolean => isEveryGrant(value) || excludedNamesV3(value) !== null;

/**
 * Decision AD39: the skills a change adds to its agents' lists, from the
 * merged manifest text of each side (`CompiledVersion.manifest.content`; null:
 * no manifest). For each agent at `after`: each workspace skill its list
 * selects that its list at `before` did not, both read against the registry
 * at `after` (`skills:`, so a change of the registry alone adds nothing
 * here: registering a skill is the skills section's change). A Kortix skill
 * (`kortix-*`) is no workspace file and asks nothing. A list that newly
 * selects every skill, those registered later included (`"*"`, `all`, a list
 * that holds `"*"`, `{ exclude: [...] }`), also adds `*`: read on `/Skills`
 * itself. A name the registry does not hold takes `/Skills/<name>`. An agent
 * new at `after` adds every skill of its list. A `before` that does not
 * parse holds no agent (every skill is added); an `after` that does not
 * parse adds `*` (its validation refuses the change anyway). Pure.
 */
export function skillsAdded(before: string | null, after: string | null): SkillAdded[] {
  if (before === after) return [];
  const now = manifestDocOf(after);
  if (now === null) return [{ agent: '*', skill: '*', tree: CONFIG_TREE.skills }];
  const was = manifestDocOf(before) ?? {};
  const registry = isTable(now.skills) ? now.skills : {};
  const universe = Object.keys(registry);
  const agentsNow = isTable(now.agents) ? now.agents : {};
  const agentsWas = isTable(was.agents) ? was.agents : {};
  const out: SkillAdded[] = [];
  for (const [agent, block] of Object.entries(agentsNow)) {
    const value = isTable(block) ? block.skills : undefined;
    const old = Object.hasOwn(agentsWas, agent) && isTable(agentsWas[agent]) ? (agentsWas[agent] as Record<string, unknown>).skills : undefined;
    const had = new Set(grantedNamesV3(old, universe));
    for (const skill of new Set(grantedNamesV3(value, universe))) {
      if (had.has(skill) || skill.startsWith(KORTIX_SKILL_PREFIX)) continue;
      out.push({ agent, skill, tree: skillTreeOf(skill, registry[skill]) });
    }
    if (selectsEvery(value) && !selectsEvery(old)) out.push({ agent, skill: '*', tree: CONFIG_TREE.skills });
  }
  return out;
}

/**
 * Decision AD39: the level of a principal at skill folder `tree`
 * (`/Skills/<slug>`, or `/Skills` itself) for the read a skill added to an
 * agent's list asks: {@link configAccessLevel} at that folder, with its write
 * action (`writes`: write), `project.file.read` (`fileRead`: read), IAM's
 * skill rule (`closed`: the rule gives none, as the read scope hides the
 * skill), a seeded agent's grants only, and its config grants capped by the
 * key scope. The level a read of the skill's files answers.
 */
export function skillReadLevel(
  tree: string,
  f: Pick<LevelAccessFacts, 'kind' | 'root' | 'grants' | 'seeded' | 'keyScopes'> & { writes: ReadonlySet<string>; fileRead: boolean; closed: boolean },
): PathLevel {
  const path = configTreeSource(tree, f.root);
  if (path === null) return 'none';
  const access: LevelAccessFacts = { kind: f.kind, root: f.root, grants: f.grants, fileRead: f.fileRead, ...(f.seeded ? { seeded: true } : {}), ...(f.keyScopes ? { keyScopes: f.keyScopes } : {}) };
  return configAccessLevel(path, { writes: f.writes, hidden: () => f.closed }, access);
}

/** The code of a change held, or an accept refused, because it adds a skill to an agent that the writer, or the accepter, cannot read (AD39). */
export const SKILL_NOT_READABLE = 'skill_not_readable';

/**
 * The action a tree path's rule asks: `project.agent.write` under `/Agents`,
 * `project.skill.write` under `/Skills`, else the config path's beside root
 * manifest `root` ({@link configWriteAction}: `config/agents/` and
 * `config/skills/` for `config/kortix.yaml`, never looser than at the top).
 */
export function treeWriteAction(tree: string, root: string): ConfigWriteAction {
  if (pathWithinFolder(tree, CONFIG_TREE.agents)) return PROJECT_ACTIONS.PROJECT_AGENT_WRITE;
  if (pathWithinFolder(tree, CONFIG_TREE.skills)) return PROJECT_ACTIONS.PROJECT_SKILL_WRITE;
  return configWriteAction(tree.slice(CONFIG_TREE.config.length + 1), root);
}

/** The agent whose file `tree` is (`/Agents/<name>.yaml`), or null. */
export function agentOfTree(tree: string): string | null {
  const prefix = `${CONFIG_TREE.agents}/`;
  if (!tree.startsWith(prefix)) return null;
  const file = tree.slice(prefix.length);
  return AGENT_FILE_NAME.test(file) ? file.replace(/\.ya?ml$/i, '') : null;
}

/**
 * With `path_access` on, why the text of agent file `tree` (`/Agents/<n>.yaml`)
 * may not be saved, or null: it declares exactly one agent, keyed `<n>`.
 * The level of an agent file is keyed on its name ({@link agentOfTree}), so
 * a file that declares another agent, or several, would let a writer of one
 * agent edit another. `agentFileIssues` (manifest-schema) warns about the
 * same shapes when the flag is off. Null text: no file. A text that does not
 * parse: the validation of the save answers it.
 */
export function agentFileDeclarationIssue(tree: string, text: string | null): string | null {
  const name = agentOfTree(tree);
  if (name === null || text === null) return null;
  const blocks = agentBlocksOf(text);
  if (blocks === null) return null;
  const declared = Object.keys(blocks);
  if (declared.length === 1 && declared[0] === name) return null;
  const what = declared.length === 0 ? 'no agent' : declared.map((agent) => `"${agent}"`).join(', ');
  return `${tree} is an agent file: it declares exactly one agent, keyed "${name}". It declares ${what}.`;
}

/** The tree path of agent `name`'s file: `/Agents/<name>.yaml`, wherever the root is. */
export function agentTreePath(name: string): string {
  return `${CONFIG_TREE.agents}/${name}.yaml`;
}

/** The tree path of skill folder `slug`: `/Skills/<slug>`. */
export function skillTreePath(slug: string): string {
  return `${CONFIG_TREE.skills}/${slug}`;
}

const maxLevel = (a: PathLevel, b: PathLevel): PathLevel => (RANK[a] >= RANK[b] ? a : b);
const minLevel = (a: PathLevel, b: PathLevel): PathLevel => (RANK[a] <= RANK[b] ? a : b);

/** One principal's facts for the write decision (PR4): loaded once per request, then pure. */
export interface WriteLevelFacts {
  kind: ConfigPrincipalKind;
  /** The root manifest's path: its agent folder holds the agent files. */
  root: string;
  /** The config grants that reach the principal. */
  grants: readonly Pick<FolderGrant, 'path' | 'level'>[];
  /** IAM's answer for each config write action the decision asks. */
  may: ConfigMay;
  /** An agent: whether it may automerge (`agentMayAutomerge`); its live rule writes only then (T3). */
  automerge: boolean;
  /** An agent: its own name; its own file takes no AD20 check. */
  agent: string | null;
  /** An agent: whether it holds at least agent `name` ({@link agentHoldsAgent}, AD20). */
  holds: (name: string) => boolean;
  /**
   * The agents whose `prompt_file` names config path `path`, in the manifest
   * before or after the change: that file is theirs for AD20 and AD28,
   * wherever it lives (`prompts/b.md` as `agents/b.md`). Absent: none.
   */
  promptOwners?: (path: string) => readonly string[];
  /** The workspace was seeded (A2.3, {@link ConfigAccessFacts.seeded}): an agent's level is its grants only. */
  seeded?: boolean;
  /** The acting key's scope: it caps what a grant gives ({@link grantWithinScope}). */
  keyScopes?: KeyScopes | null;
  /**
   * An activated agent session with no agent grant: AD20 and AD28 have no
   * grant of its to compare, so it holds no other agent (fail closed; `holds`
   * answers false). Its own agent's file keeps the normal rule.
   */
  ungoverned?: boolean;
}

/**
 * The level at tree path `tree` from the principal's rule and its grants:
 * write when IAM grants the path's action ({@link treeWriteAction}; an
 * agent also needs automerge, T3), manage for `/Agents` with
 * `project.agent.write`, else read; a grant raises it, at most to read where
 * the acting key's scope leaves the action out ({@link grantWithinScope}).
 * A seeded agent has no rule: its grants decide (A2.3). `tree` is a level
 * tree path ({@link levelTreePath}). No borrowed cap and no AD20.
 */
export function treeLevel(tree: string, f: Pick<WriteLevelFacts, 'kind' | 'grants' | 'may' | 'automerge' | 'root' | 'seeded' | 'keyScopes'>): PathLevel {
  const action = treeWriteAction(tree, f.root);
  const writes = f.may(action) && (f.kind !== 'agent' || f.automerge);
  const rule: PathLevel =
    f.kind === 'agent' && f.seeded === true
      ? 'none'
      : !writes
        ? 'read'
        : action === PROJECT_ACTIONS.PROJECT_AGENT_WRITE && pathWithinFolder(tree, CONFIG_TREE.agents)
          ? 'manage'
          : 'write';
  return maxLevel(rule, grantWithinScope(grantLevel(f.grants, tree), tree, action, f.keyScopes));
}

/**
 * The level of `f`'s principal at config path `path` with `path_access` on
 * (PR4): {@link treeLevel} at its level tree path ({@link levelTreePath}: an
 * agent's prompt takes its agent file's level, a `/Config` grant never opens
 * it), capped for a borrowed session (AD26), and read for an agent's write
 * of another agent's file or prompt it does not hold (AD20).
 */
export function writeLevel(path: string, f: WriteLevelFacts): PathLevel {
  const tree = levelTreePath(path, f.root);
  let level = treeLevel(tree, f);
  if (f.kind === 'borrowed') level = minLevel(level, BORROWED_CONFIG_LEVEL_CAP);
  if (f.kind === 'agent' && pathLevelAtLeast(level, 'write') && fileAgents(path, tree, f).some((target) => target !== f.agent && !f.holds(target))) return 'read';
  return level;
}

/** The agents config path `path` (level tree path `tree`) belongs to: the agent of its agent file, and every agent whose `prompt_file` it is. */
export function fileAgents(path: string, tree: string, f: Pick<WriteLevelFacts, 'promptOwners'>): string[] {
  const own = agentOfTree(tree);
  return [...new Set([...(own === null ? [] : [own]), ...(f.promptOwners?.(path) ?? [])])];
}

/** One path of a change and the level its change needs: write, or manage (AD13: an agent file whose permission lines change). */
export interface WriteNeed {
  path: string;
  need: 'write' | 'manage';
  /** AD37: manage because the removal clears another principal's config grant ({@link REMOVAL_OF_SHARED_NEEDS_MANAGE}). */
  shared?: boolean;
}

/** The first path below what its change needs, with that level; null: every path may be saved. */
export interface WriteShortfall {
  path: string;
  tree: string;
  need: 'write' | 'manage';
  level: PathLevel;
}

/**
 * The write decision (A3.1): every changed path at the level its change
 * needs, in the change's order. Null: the paths may be saved (checks 3 to 5
 * still run). Else the first path below its need: the change becomes a
 * suggestion (held whole, AD8), or 403 where nothing can be held or the
 * level is none. `floor`: a held change's merge needs at least
 * {@link SUGGESTION_ACCEPT_LEVEL} (AD17).
 */
export function decideWrite(
  needs: readonly WriteNeed[],
  levelOf: (path: string) => PathLevel,
  treeOf: (path: string) => string,
  floor: 'write' | 'manage' = 'write',
): WriteShortfall | null {
  for (const { path, need } of needs) {
    const required = RANK[floor] > RANK[need] ? floor : need;
    const level = levelOf(path);
    if (!pathLevelAtLeast(level, required)) return { path, tree: treeOf(path), need: required, level };
  }
  return null;
}

/**
 * AD20 with AD28: whether agent `writer` holds at least agent `target`, so
 * its write of `target`'s file counts as write. `target`'s grant at the base
 * adds nothing the writer lacks (`findGrantEscalation` from no grant to that
 * one; T17: not `holdsEveryGrant`, which asks for every grant), and, with
 * {@link AD20_COMPARES_PATH_GRANTS}, the writer's level ({@link treeLevel})
 * is at least `target`'s on every config path `target` has a config grant on.
 * A target with no grant at the base (a new agent) adds nothing.
 */
export async function agentHoldsAgent(input: {
  writer: AgentGrant;
  writerMayPerform: (action: string) => Promise<boolean>;
  target: { name: string; grant: AgentGrant | undefined; configGrants: readonly Pick<FolderGrant, 'path' | 'level'>[] };
  writerLevel: (tree: string) => PathLevel;
}): Promise<boolean> {
  const { target } = input;
  if (target.grant) {
    const escalation = await findGrantEscalation({
      writer: input.writer,
      writerMayPerform: input.writerMayPerform,
      allPermissions: AGENT_DEFAULT_CEILING,
      before: new Map(),
      after: new Map([[target.name, target.grant]]),
    });
    if (escalation) return false;
  }
  if (!AD20_COMPARES_PATH_GRANTS) return true;
  return target.configGrants.every((g) => pathLevelAtLeast(input.writerLevel(g.path), g.level));
}

// ─── What accepting a person's suggestion asks (AD17) ────────────────────────

/**
 * What accepting a person's suggestion asks (AD17), stored on it when it is
 * held and each time a later write joins it (held-changes.ts): its read and
 * its merge test these, never the held files.
 */
export interface SuggestionRequirements {
  /** Each changed path that takes its level (a tree path), and the level its change needs: write, or manage (AD13). */
  paths: Array<{ tree: string; need: 'write' | 'manage' }>;
  /** The actions its section changes ask (check 3: the root manifest and the files it imports, AD29). */
  actions: string[];
  /** The agents and skills whose files it writes: a reader's agent and skill scope must use each. */
  agents: string[];
  skills: string[];
  /**
   * AD39: the skill folders the accepter must read (`/Skills/<slug>`, or
   * `/Skills` itself): the change adds those skills to an agent's list
   * ({@link skillsAdded}). Absent: none (a suggestion held before 2026-12-11).
   */
  reads?: string[];
}

/**
 * The requirements of a suggestion after write `next` joins it: each path
 * `next` changes takes `next`'s need (the held copy of that path is
 * `next`'s now); every other path keeps its need; actions, agents, skills
 * and the skill reads (AD39) add up. No `prior` (a new suggestion, or one held before requirements were
 * stored): `next`.
 */
export function joinRequirements(prior: SuggestionRequirements | null, next: SuggestionRequirements): SuggestionRequirements {
  if (!prior) return next;
  const paths = new Map(prior.paths.map((p) => [p.tree, p.need]));
  const own = new Map<string, 'write' | 'manage'>();
  for (const p of next.paths) if (own.get(p.tree) !== 'manage') own.set(p.tree, p.need);
  for (const [tree, need] of own) paths.set(tree, need);
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();
  const reads = union(prior.reads ?? [], next.reads ?? []);
  return {
    paths: [...paths].map(([tree, need]) => ({ tree, need })).sort((a, b) => (a.tree < b.tree ? -1 : a.tree > b.tree ? 1 : 0)),
    actions: union(prior.actions, next.actions),
    agents: union(prior.agents, next.agents),
    skills: union(prior.skills, next.skills),
    ...(reads.length > 0 ? { reads } : {}),
  };
}

/** A stored {@link SuggestionRequirements}, read back from JSON; null for any other shape (fail closed). */
export function readRequirements(raw: unknown): SuggestionRequirements | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null);
  const actions = strings(r.actions);
  const agents = strings(r.agents);
  const skills = strings(r.skills);
  const reads = r.reads === undefined ? undefined : strings(r.reads);
  if (!Array.isArray(r.paths) || !actions || !agents || !skills || reads === null) return null;
  const paths: SuggestionRequirements['paths'] = [];
  for (const p of r.paths as unknown[]) {
    const entry = p as { tree?: unknown; need?: unknown } | null;
    if (!entry || typeof entry.tree !== 'string' || (entry.need !== 'write' && entry.need !== 'manage')) return null;
    paths.push({ tree: entry.tree, need: entry.need });
  }
  return { paths, actions, agents, skills, ...(reads ? { reads } : {}) };
}

/**
 * A person's facts for the suggestions they may accept (AD17), loaded once
 * per request ({@link loadSuggestionAccepter}): their config grants, and
 * IAM's answer for each action asked, asked once.
 */
export interface SuggestionAccepter {
  grants: readonly Pick<FolderGrant, 'path' | 'level'>[];
  may: (action: string) => Promise<boolean>;
  /** The acting key's scope: it caps what a grant gives ({@link grantWithinScope}). */
  keyScopes?: KeyScopes | null;
  /** AD39: whether IAM's skill rule closes skill folder `tree` (`/Skills/<slug>`) to the person, as the read scope hides it. Absent: it closes none. */
  closed?: (tree: string) => Promise<boolean>;
}

/**
 * {@link SuggestionAccepter} of `actor` (a person) in `projectId`: the
 * project's config grants once; IAM asked each action, and its skill rule,
 * on first use.
 */
export async function loadSuggestionAccepter(actor: Actor, projectId: string): Promise<SuggestionAccepter> {
  const { grants, keyScopes } = await loadConfigPrincipal(actor, projectId);
  const asked = new Map<string, Promise<boolean>>();
  return {
    grants,
    ...(keyScopes ? { keyScopes } : {}),
    may: (action) => {
      let verdict = asked.get(action);
      if (!verdict) {
        verdict = authorize(actor, action, { type: 'project', id: projectId }).then((v) => v.allowed);
        asked.set(action, verdict);
      }
      return verdict;
    },
    closed: skillClosedFor(actor, projectId),
  };
}

/**
 * AD39: whether IAM's skill rule (`objectRuleFor`) closes skill folder `tree`
 * (`/Skills/<slug>`) to `actor`, as the read scope hides the skill; `/Skills`
 * itself is never closed. The rule is read once, on first use.
 */
export function skillClosedFor(actor: Actor, projectId: string): (tree: string) => Promise<boolean> {
  let rule: Promise<ObjectRule> | undefined;
  return async (tree) => {
    const slug = skillSlugOfTree(tree);
    if (slug === null) return false;
    rule ??= objectRuleFor(actor, projectId, 'skill');
    return !(await rule).usable(slug);
  };
}

/**
 * AD39: the first skill folder of `trees` (`/Skills/<slug>`, or `/Skills`)
 * that the principal of `f` does not read ({@link skillReadLevel}), with its
 * level; null when it reads each. `may` answers each skill write action and
 * `project.file.read` (IAM, asked once each by the caller), `closed` IAM's
 * skill rule.
 */
export async function unreadSkill(
  trees: readonly string[],
  f: Pick<LevelAccessFacts, 'kind' | 'root' | 'grants' | 'seeded' | 'keyScopes'> & {
    may: (action: string) => Promise<boolean>;
    closed?: (tree: string) => Promise<boolean>;
  },
): Promise<{ tree: string; level: PathLevel } | null> {
  for (const tree of new Set(trees)) {
    const action = treeWriteAction(tree, f.root);
    const level = skillReadLevel(tree, {
      kind: f.kind,
      root: f.root,
      grants: f.grants,
      ...(f.seeded ? { seeded: true } : {}),
      keyScopes: f.keyScopes ?? null,
      writes: (await f.may(action)) ? new Set([action]) : NO_CONFIG_WRITES,
      fileRead: await f.may(PROJECT_ACTIONS.PROJECT_FILE_READ),
      closed: (await f.closed?.(tree)) ?? false,
    });
    if (!pathLevelAtLeast(level, 'read')) return { tree, level };
  }
  return null;
}

/** The skill slug of skill folder tree path `tree` (`/Skills/<slug>`), or null: `/Skills` itself, or no skill folder. */
export function skillSlugOfTree(tree: string): string | null {
  const prefix = `${CONFIG_TREE.skills}/`;
  return tree.startsWith(prefix) && tree.length > prefix.length ? tree.slice(prefix.length) : null;
}

/**
 * What a person lacks to accept a suggestion: a path below the level it
 * needs (`read`: a skill folder it adds to an agent's list, AD39), or an
 * action IAM refuses.
 */
export type RequirementShortfall = { tree: string; need: 'read' | 'write' | 'manage'; level: PathLevel } | { action: string };

/**
 * Decision AD17: the first requirement of `req` that the person at `f` does
 * not hold, or null when they may accept it: at least
 * {@link SUGGESTION_ACCEPT_LEVEL} and the stored need on each path (their
 * rule and grants, {@link treeLevel}), read on each skill it adds to an
 * agent's list (AD39, {@link skillReadLevel}), and each section action. The agent
 * and skill scope is the caller's to test (`agents`, `skills`).
 */
export async function requirementShortfall(req: SuggestionRequirements, f: SuggestionAccepter, root: string): Promise<RequirementShortfall | null> {
  for (const { tree, need } of req.paths) {
    // The level is asked where the path takes it: an agent's prompt at its agent file ({@link levelTreeOf}).
    const at = levelTreeOf(tree, root);
    const action = treeWriteAction(at, root);
    const allowed = await f.may(action);
    const level = treeLevel(at, { kind: 'person', grants: f.grants, may: (a) => a === action && allowed, automerge: false, root, keyScopes: f.keyScopes ?? null });
    const required = RANK[SUGGESTION_ACCEPT_LEVEL] > RANK[need] ? SUGGESTION_ACCEPT_LEVEL : need;
    if (!pathLevelAtLeast(level, required)) return { tree, need: required, level };
  }
  // AD39: read on each skill the change adds to an agent's list, as its writer needed it.
  const unread = await unreadSkill(req.reads ?? [], { kind: 'person', root, grants: f.grants, keyScopes: f.keyScopes ?? null, may: f.may, ...(f.closed ? { closed: f.closed } : {}) });
  if (unread) return { tree: unread.tree, need: 'read', level: unread.level };
  for (const action of req.actions) if (!(await f.may(action))) return { action };
  return null;
}

// ─── Route write gates with path_access on (PR4) ─────────────────────────────

/** A config route's write gate: what it writes. */
export type ConfigRouteGate =
  /** `PUT /agents/:name/config|scope`, `POST /secrets/:id/grant`: an agent's file. */
  | 'agent'
  /** `POST /skills`: a skill folder. */
  | 'skill'
  /** `POST /skills/remove`: a skill folder, and the agents that name it. */
  | 'skill_remove'
  /** `PUT /files/content`: one file (a config file where the config volume serves the workspace). */
  | 'file';

/** The actions each route gate asserts, in its order: the gate with `path_access` off, unchanged. */
const ROUTE_GATE_ACTIONS: Record<ConfigRouteGate, readonly string[]> = {
  agent: [PROJECT_ACTIONS.PROJECT_AGENT_WRITE],
  skill: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE],
  skill_remove: [PROJECT_ACTIONS.PROJECT_SKILL_WRITE, PROJECT_ACTIONS.PROJECT_AGENT_WRITE],
  file: [PROJECT_ACTIONS.PROJECT_FILE_WRITE, PROJECT_ACTIONS.PROJECT_GITOPS_PUSH],
};

/** The actions route gate `gate` asserts today, in order. */
export function configRouteGateActions(gate: ConfigRouteGate): readonly string[] {
  return ROUTE_GATE_ACTIONS[gate];
}

/**
 * The action whose holder manages every agent file (the role rule's manage
 * term at `/Agents`): what a write of an agent's permission lines outside its
 * file asks (the connector access route, AD13). A config grant does not
 * open that route: it never reads the project, so `path_access` is not known there.
 */
export const AGENT_FILE_MANAGE_ACTION = PROJECT_ACTIONS.PROJECT_AGENT_WRITE;

/**
 * The level a route gate reads at `tree` with `path_access` on (PR4): read
 * when the principal's rule reads that folder (`/Agents`: every member, by
 * `project.read`, which the route's project load asked; `/Skills` and
 * `/Config`: `project.file.read`, `readsFiles`), else the best config grant
 * that reaches it, else none. Read or more: the caller may suggest; the save
 * decides between a save and a suggestion.
 */
export function routeReadLevel(tree: string, readsFiles: boolean, grants: readonly Pick<FolderGrant, 'path' | 'level'>[]): PathLevel {
  const rule: PathLevel = pathWithinFolder(tree, CONFIG_TREE.agents) || readsFiles ? 'read' : 'none';
  return maxLevel(rule, grantLevel(grants, tree));
}

/** The action a config write refusal is denied as when it names none: the files route's, `project.file.write`. */
export function refusalActionOf(action: string | undefined): string {
  return action ?? PROJECT_ACTIONS.PROJECT_FILE_WRITE;
}
