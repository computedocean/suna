/**
 * Sharing a path of the config tree (Drive-style Access Plan A2.5, decision
 * AD18), for the Drive access routes (drives/routes.ts) while `path_access`
 * is on: `/Agents`, `/Skills`, `/Config` and every path below them.
 *
 * - A share is a config grant (`object_type = 'config'`, iam/path-access.ts
 *   `setConfigGrant`), to a person, a team or an agent, at read, write or
 *   manage. Never a Files grant (T7).
 * - Who may share: a principal with manage at the path, or a workspace owner
 *   or admin. A session never shares (the route refuses it first). A
 *   workspace key shares only where its scope holds the path's write action
 *   (a key never exceeds its scope; the owner's role does not widen it).
 * - A path takes the level of its level tree path (iam/path-access.ts
 *   `levelTreeOf`): `/Config/agents/<n>.md` is decided at
 *   `/Agents/<n>.yaml`, so it is shared there, never on its own path.
 * - The agent and skill read scope applies: a path of an agent or a skill
 *   IAM closes to the caller, with no grant that opens it, is at none and
 *   answers 404, owner and admin aside (IAM closes nothing to them). A
 *   caller to whom IAM closes an agent never manages `/Agents` by its
 *   role: a share of it would open that agent.
 * - The path must exist at the config head: a file or a folder the served
 *   version holds, or a top folder of the tree.
 * - The listing shows the grants on the path and on every folder above it,
 *   and the role rule as "general access", computed per request and never
 *   stored (like `/Project`): who holds the path's write action gets write
 *   (manage in `/Agents`), everyone else with project access reads it.
 * - Removing an agent's grant that would leave the agent below read at the
 *   path is refused (409 `agent_view_follows_release`, T15): a session reads
 *   the config of its release, which ignores a read revoke until A5.
 */
import type { Actor } from '../iam/actor';
import { PROJECT_ACTIONS } from '../iam/actions';
import { authorize, objectRuleFor, workspaceRoleFor } from '../iam/authorize';
import { groupRows } from '../iam/group-read';
import { keyScopeAllows } from '../iam/key-scope';
import { workspaceMembersAmong } from '../iam/membership-read';
import { isUuid } from '../shared/validate';
import {
  CONFIG_TREE,
  type ConfigGrantRow,
  type ConfigWriteAction,
  configTreeSource,
  configRoleRuleLevel,
  configShareLevel,
  configTreeWriteAction,
  grantLevel,
  levelTreeOf,
  listConfigGrants,
  loadConfigPrincipal,
  pathAccessSeedOf,
  type PathLevel,
  removeConfigGrant,
  setConfigGrant,
  withConfigGrantLock,
} from '../iam/path-access';
import { pathWithinFolder, type FolderLevel, type FolderPrincipalType } from '../drives/folders';
import { findConfigVolume, statConfigPath } from './config-volume';
import { servedConfigVolumeHead } from './lib/config-volume-head';
import { loadProjectRow } from './lib/project-access';

/** What the caller sees and may do at one config tree path. */
export interface ConfigShareView {
  /** The served config holds the path (a top folder always). */
  exists: boolean;
  /** The tree path whose grants decide the path (`levelTreeOf`): the path itself, or its agent's file. */
  decidedAt: string;
  /** The caller's level there: its rule and its grants, at `decidedAt`. */
  level: PathLevel;
  /** A workspace owner or admin: sees every config path (AD18). */
  ownerOrAdmin: boolean;
  /** The caller may change who reaches the path: manage there, or an owner or admin, inside its key's scope. */
  mayShare: boolean;
  /** The acting workspace key's scope does not hold the path's write action: it shares nothing there. */
  outOfKeyScope: boolean;
  /** The config grants on `decidedAt` and on every folder above it. */
  grants: ConfigGrantRow[];
  /** The role rule at the path: who holds `action` has `level`; everyone else with project access reads. */
  general: { action: ConfigWriteAction; level: 'manage' | 'write' };
}

/** The caller's view of tree path `tree` of `projectId`'s config ({@link ConfigShareView}). */
export async function configShareView(actor: Actor, projectId: string, tree: string): Promise<ConfigShareView> {
  const row = await loadProjectRow(projectId);
  const root = row?.manifestPath ?? 'kortix.yaml';
  const at = levelTreeOf(tree, root);
  const action = configTreeWriteAction(at, root);
  const general = { action, level: configRoleRuleLevel(at) };
  if (!row) return { exists: false, decidedAt: at, level: 'none', ownerOrAdmin: false, mayShare: false, outOfKeyScope: false, grants: [], general };
  const project = { type: 'project' as const, id: projectId };
  const [exists, principal, writes, reads, role, all, agents, skills] = await Promise.all([
    configTreeExists(row, tree, root),
    loadConfigPrincipal(actor, projectId),
    authorize(actor, action, project),
    authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, project),
    workspaceRoleFor(actor, projectId),
    listConfigGrants(projectId),
    objectRuleFor(actor, projectId, 'agent'),
    objectRuleFor(actor, projectId, 'skill'),
  ]);
  const seeded = pathAccessSeedOf(row.metadata) !== null;
  const may = (a: string) => (a === action && writes.allowed) || (a === PROJECT_ACTIONS.PROJECT_FILE_READ && reads.allowed);
  // The read scope (projects/lib/project-resources.ts): the agent or the skill a path belongs to, by name.
  const closed = closedName(at, (name) => !agents.usable(name), (slug) => !skills.usable(slug));
  const raw = configShareLevel(at, root, may, { ...principal, seeded }, { closed, holdsClosed: at === CONFIG_TREE.agents && !agents.everyUsable });
  // A session that acts as its person (My Kortix) reads at most (OQ1).
  const level: PathLevel = principal.kind === 'borrowed' && raw !== 'none' ? 'read' : raw;
  const ownerOrAdmin = role === 'owner' || role === 'admin';
  // A workspace key changes who reaches a path only where its scope holds the path's write action.
  const inScope = !principal.keyScopes || keyScopeAllows(principal.keyScopes, action);
  return {
    exists,
    decidedAt: at,
    level,
    ownerOrAdmin,
    mayShare: inScope && (level === 'manage' || ownerOrAdmin),
    outOfKeyScope: !inScope,
    grants: all.filter((g): g is ConfigGrantRow => g.grantId !== undefined && g.source !== undefined && pathWithinFolder(at, g.path)),
    general,
  };
}

/**
 * The tree paths of `trees` that `actor` may share (AD18, as
 * {@link ConfigShareView}'s `mayShare` decides it): manage at the path, or a
 * person or service account that is a workspace owner or admin, inside its
 * key's scope. An agent counts by its level only, and a session that acts as
 * its person (My Kortix) reads at most, so it shares none. A renamed
 * agent's grants move only to these (config-grant-upkeep.ts): a moved grant
 * is one its writer makes. Reads the caller's facts once, and asks each write
 * action once.
 */
export async function shareableTrees(actor: Actor, projectId: string, trees: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (trees.length === 0) return out;
  const row = await loadProjectRow(projectId);
  if (!row) return out;
  const root = row.manifestPath ?? 'kortix.yaml';
  const project = { type: 'project' as const, id: projectId };
  const [principal, reads, role, agents, skills] = await Promise.all([
    loadConfigPrincipal(actor, projectId),
    authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, project),
    workspaceRoleFor(actor, projectId),
    objectRuleFor(actor, projectId, 'agent'),
    objectRuleFor(actor, projectId, 'skill'),
  ]);
  const seeded = pathAccessSeedOf(row.metadata) !== null;
  const ownerOrAdmin = (principal.kind === 'person' || principal.kind === 'service_account') && (role === 'owner' || role === 'admin');
  const writes = new Map<string, boolean>();
  for (const tree of new Set(trees)) {
    const at = levelTreeOf(tree, root);
    const action = configTreeWriteAction(at, root);
    if (!writes.has(action)) writes.set(action, (await authorize(actor, action, project)).allowed);
    const may = (a: string) => (a === action && writes.get(action) === true) || (a === PROJECT_ACTIONS.PROJECT_FILE_READ && reads.allowed);
    const closed = closedName(at, (name) => !agents.usable(name), (slug) => !skills.usable(slug));
    const raw = configShareLevel(at, root, may, { ...principal, seeded }, { closed, holdsClosed: at === CONFIG_TREE.agents && !agents.everyUsable });
    const level: PathLevel = principal.kind === 'borrowed' && raw !== 'none' ? 'read' : raw;
    const inScope = !principal.keyScopes || keyScopeAllows(principal.keyScopes, action);
    if (inScope && (level === 'manage' || ownerOrAdmin)) out.add(tree);
  }
  return out;
}

/**
 * Whether level tree path `at` belongs to an agent or a skill the read scope
 * closes: `/Agents/<name>.yaml` (or `.yml`) of a closed agent name, and
 * `/Skills/<slug>` or a path below it of a closed skill slug. A top folder
 * belongs to none.
 */
function closedName(at: string, closedAgent: (name: string) => boolean, closedSkill: (slug: string) => boolean): boolean {
  if (at.startsWith(`${CONFIG_TREE.agents}/`)) return closedAgent(at.slice(CONFIG_TREE.agents.length + 1).replace(/\.ya?ml$/i, ''));
  if (at.startsWith(`${CONFIG_TREE.skills}/`)) return closedSkill(at.slice(CONFIG_TREE.skills.length + 1).split('/')[0]!);
  return false;
}

/** A top folder of the tree, or a file or folder the served config version holds. */
async function configTreeExists(row: NonNullable<Awaited<ReturnType<typeof loadProjectRow>>>, tree: string, root: string): Promise<boolean> {
  const path = configTreeSource(tree, root);
  if (path === null) return false;
  const head = await servedConfigVolumeHead(row);
  if (!head) return false;
  if ((Object.values(CONFIG_TREE) as string[]).includes(tree)) return true;
  const cv = await findConfigVolume(row.projectId);
  return !!cv && (await statConfigPath(cv, path, head)) !== null;
}

/** Share tree path `path` with one principal at `level` (a person's share: `source = 'manual'`). The caller checked who may. */
export async function shareConfigPath(input: {
  accountId: string;
  projectId: string;
  path: string;
  principal: { type: FolderPrincipalType; id: string };
  level: FolderLevel;
  grantedBy: string;
}): Promise<string> {
  return withConfigGrantLock(input.projectId, () => setConfigGrant({ ...input, source: 'manual' }));
}

/**
 * Whether a config grant to `principal` can count in `projectId`: a person
 * who reaches the workspace (iam/membership-read.ts `workspaceMembersAmong`:
 * an account owner or admin, any account member of the account's one
 * workspace, a project role, a project group grant; the rule the switch's
 * prune keeps) or a team of the account. The share route refuses
 * any other grantee (400 `grantee_not_in_workspace`): a grant to them would
 * count for nothing, and the next switch would delete it.
 */
export async function configGranteeInWorkspace(accountId: string, projectId: string, principal: { type: 'user' | 'group'; id: string }): Promise<boolean> {
  if (!isUuid(principal.id)) return false;
  if (principal.type === 'user') return [...(await workspaceMembersAmong(accountId, projectId, [principal.id]))].length > 0;
  return (await groupRows({ accountId, groupIds: [principal.id] })).length > 0;
}

/** The config grant `grantId` of `projectId`, or null. */
export async function configGrantById(projectId: string, grantId: string): Promise<ConfigGrantRow | null> {
  const grant = (await listConfigGrants(projectId)).find((g) => g.grantId === grantId);
  return grant?.grantId && grant.source !== undefined ? (grant as ConfigGrantRow) : null;
}

/**
 * T15: removing agent grant `grant` would leave its agent below read at the
 * grant's path. Only on a seeded workspace, where the agent's grants are its
 * whole level; before the seed its live rule reads every path.
 */
export async function removalDropsAgentRead(projectId: string, grant: ConfigGrantRow): Promise<boolean> {
  if (grant.principalType !== 'agent') return false;
  const row = await loadProjectRow(projectId);
  if (!row || pathAccessSeedOf(row.metadata) === null) return false;
  const own = (await listConfigGrants(projectId)).filter((g) => g.principalType === 'agent' && g.principalId === grant.principalId);
  return grantLevel(own, grant.path) !== 'none' && grantLevel(own.filter((g) => g.grantId !== grant.grantId), grant.path) === 'none';
}

/** Remove config grant `grantId`. The caller checked who may and T15. */
export async function unshareConfigGrant(accountId: string, projectId: string, grantId: string): Promise<void> {
  await withConfigGrantLock(projectId, () => removeConfigGrant(accountId, grantId));
}
