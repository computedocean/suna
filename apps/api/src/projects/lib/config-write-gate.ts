/**
 * The write gates of the config routes (Drive-style Access Plan PR4, design
 * §4): what a route asks before it builds a config change.
 *
 * With `path_access` off, or while git serves the workspace, a gate asserts
 * each write action it asserted before, in the same order, with the same
 * call: the answers and the queries are today's.
 *
 * With `path_access` on and the config volume serving the workspace, a gate
 * is "level ≥ read on the target", asked first (Drive-style Access Plan
 * A2.11): a person or an agent session whose level reads every target path
 * (`routeReadLevel`, iam/path-access.ts) reaches the save, and the save
 * decides between a save and a suggestion (`decideWrite`). IAM's write
 * actions no longer open the gate for a caller whose level reads a target;
 * they still close it with a refusal no level lifts
 * ({@link LEVEL_DECIDES_REASONS}: a token's own scope, a workspace key bound
 * elsewhere, a closing workspace). A caller who reads no target gets the
 * first refused action's 403, as before, or passes when IAM grants every
 * action. A service account or a bot key never takes the level. The flag is
 * read from the row (no query).
 */
import type { Context } from 'hono';
import { PROJECT_ACTIONS } from '../../iam/actions';
import { actorOf, type Actor } from '../../iam/actor';
import { authorize } from '../../iam/authorize';
import { buildDenialError } from '../../iam/denial-message';
import {
  configRouteGateActions,
  loadConfigPrincipal,
  pathLevelAtLeast,
  routeReadLevel,
  treePath,
  type ConfigRouteGate,
} from '../../iam/path-access';
import type { AppEnv } from '../../types';
import { personSuggests } from '../held-changes';
import { assertAgentSessionWorkspaceAllowsRepository, assertProjectCapability } from './access';
import { servedConfigVolumeHead } from './config-volume-head';
import { isRepositoryProjectAction } from './session-workspace-access';
import type { ProjectRow } from './serializers';

/**
 * The refusals a level may lift: a role that lacks the action, for a person
 * (their project or account role; `no_project_membership`: no system
 * project role, and no custom role holds the action) or an agent session
 * (its grant, the role bound to its service account). Every other refusal (a
 * token's scope, `token_out_of_scope`, the repository gate of a session)
 * stands.
 */
const LEVEL_DECIDES_REASONS: ReadonlySet<unknown> = new Set([
  'project_role_insufficient',
  'no_project_membership',
  'account_role_insufficient',
  'agent_scope_insufficient',
  'agent_ceiling_insufficient',
  'service_account_scope_insufficient',
]);

/** Whether `actor` is a person (a session token or a personal access token) or an agent session: who may suggest. */
function suggests(actor: Actor): boolean {
  const kind = actor.credential.kind;
  if (kind === 'jwt' || kind === 'pat') return true;
  // A bot key names a service account and no session.
  return kind === 'agent_session' && !actor.credential.serviceAccountKey;
}

/** Whether `actor` reads every tree path of `targets` in `project` (`routeReadLevel`). No target: false. */
async function readsEveryTarget(actor: Actor, projectId: string, targets: readonly string[]): Promise<boolean> {
  if (targets.length === 0) return false;
  const { grants } = await loadConfigPrincipal(actor, projectId);
  const needsFiles = targets.some((tree) => !pathLevelAtLeast(routeReadLevel(tree, false, grants), 'read'));
  const readsFiles = needsFiles ? (await authorize(actor, PROJECT_ACTIONS.PROJECT_FILE_READ, { type: 'project', id: projectId })).allowed : false;
  return targets.every((tree) => pathLevelAtLeast(routeReadLevel(tree, readsFiles, grants), 'read'));
}

/**
 * Assert route gate `gate` of a config write in `loaded`'s workspace (see the
 * header). `targets`: the tree paths the write changes (`/Agents/<n>.yaml`,
 * `/Skills/<slug>`, `/Config/<path>`); empty or null: no level opens the
 * gate. With `path_access` off, or while git serves the workspace: each
 * action asserted in order, today's queries and answers. Throws the first
 * refused action's 403 unless the level reads every target.
 */
export async function assertConfigWriteGate(
  c: Context<AppEnv>,
  loaded: { userId: string; row: ProjectRow },
  gate: ConfigRouteGate,
  targets: () => Promise<readonly string[] | null> | readonly string[] | null,
): Promise<void> {
  const { row } = loaded;
  const actions = configRouteGateActions(gate);
  if (personSuggests(row) && (await levelOpensGate(c, row, actions, targets))) return;
  for (const action of actions) await assertProjectCapability(c, loaded.userId, row.accountId, row.projectId, action);
}

/**
 * The level-first half of the gate, with `path_access` on: whether the
 * caller's level reads every target while the config volume serves the
 * workspace, and IAM refuses no action of `actions` for a reason a level
 * cannot lift. An agent session first needs its repository access for a
 * repository action (403 `session_repository_access_denied`, as
 * `assertProjectCapability` asks it). False: IAM's actions decide.
 */
async function levelOpensGate(
  c: Context<AppEnv>,
  row: ProjectRow,
  actions: readonly string[],
  targets: () => Promise<readonly string[] | null> | readonly string[] | null,
): Promise<boolean> {
  if ((await servedConfigVolumeHead(row)) === null) return false;
  const actor = await actorOf(c, row.accountId);
  if (!suggests(actor)) return false;
  const trees = await targets();
  if (!trees || trees.length === 0) return false;
  if (actions.some(isRepositoryProjectAction)) await assertAgentSessionWorkspaceAllowsRepository(c, row.accountId, row.projectId);
  if (!(await readsEveryTarget(actor, row.projectId, trees))) return false;
  for (const action of actions) {
    const verdict = await authorize(actor, action, { type: 'project', id: row.projectId });
    // A refusal no level lifts stands (a token's scope, a closing workspace): the save never sees the write.
    if (!verdict.allowed && !LEVEL_DECIDES_REASONS.has(verdict.reason)) throw buildDenialError(action, verdict.reason);
  }
  return true;
}

/** The tree path of config path `configPath` in `project` (`treePath`, its root manifest's folder). */
export function configTreeOf(project: Pick<ProjectRow, 'manifestPath'>, configPath: string): string {
  return treePath(configPath, project.manifestPath || 'kortix.yaml');
}
