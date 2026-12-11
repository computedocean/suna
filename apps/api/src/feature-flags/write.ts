/**
 * The one write path for a project's feature-flag override. Two routes call
 * it: `PATCH /v1/projects/:id/features` (holders of `project.settings.write`:
 * project admins) and
 * `PUT /v1/admin/api/projects/:id/features` (platform operators).
 */
import type { FeatureFlagKey } from '@kortix/api-contract';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import {
  flushConfigExportBeforeOff,
  importConfigForSwitch,
  loadProjectRow,
  metadataClearSubtreeKey,
  metadataMergeSubtree,
  settleConfigImportAfterSwitch,
  seedPathAccess,
  splitAgentsForPathAccess,
  stampHeldRevisions,
} from '../projects/surface';
import { botFoldersInAgents, refuseReservedDriveNames } from '../drives/reserved-names';
import { RENAMED_FROM, requiredFeatureFlag, resolveFeatureFlag } from './registry';
import { runFeatureFlagToggleEffects } from './toggle-effects';
import { deleteInertProjectFolderGrants, deleteOldPeopleGrants } from '../drives/service';
import { projectFolderMade } from '../drives/project-folder';
import { logger } from '../lib/logger';
import { projectsView, updateProjectRowsReturning } from '../workspaces/rows';

/**
 * Sets (`true`/`false`) or clears (`null`) one override. Returns the updated
 * project row, or null when the project does not exist.
 *
 * `experimental` is a NESTED object, so the merge runs in SQL on the CURRENT
 * sub-object: two flags toggled concurrently both land. Clearing the last
 * override drops the `experimental` key. The key name `experimental` is a
 * stable storage detail. Every write preserves the routing pin.
 *
 * `config_volume` to on imports git's tip into the config volume first
 * ({@link importBeforeConfigVolumeOn}); an import that refuses throws its
 * error (projects/config-volume/import.ts `configImportHttpAnswer` maps it),
 * and nothing is written. `actorUserId` names the operator in its audit event.
 *
 * A flag that builds on another (registry `requires`: `path_access` on
 * `config_volume`) is refused on while that flag resolves off
 * ({@link FeatureFlagRequiresError}), and nothing is written.
 *
 * A write after which `path_access` resolves on, while it resolved off
 * before, first refuses while the Drive holds a top-level folder named as a
 * config tree folder (drives/reserved-names.ts `FilesReservedNameError`,
 * mapped by `filesReservedNameHttpAnswer`), then moves every agent into its
 * own file ({@link splitBeforePathAccessOn}); a split that refuses throws
 * (projects/agent-split.ts `agentSplitHttpAnswer` maps it). Either refusal:
 * nothing is written. Then it deletes the workspace's Drive shares with a
 * person or a team made before 2026-11-03 (Drive-style Access Plan A2.8),
 * which must never count once the flag is on; a delete that fails throws,
 * and the flag stays off.
 */
export async function writeProjectFeatureFlag(
  projectId: string,
  feature: FeatureFlagKey,
  enabled: boolean | null,
  opts: { actorUserId?: string | null } = {},
) {
  const actorUserId = opts.actorUserId ?? null;
  await refuseWithoutRequiredFlag(projectId, feature, enabled);
  if (feature === 'config_volume') await flushBeforeConfigVolumeOff(projectId, enabled);
  const switchImport = feature === 'config_volume' ? await importBeforeConfigVolumeOn(projectId, enabled, actorUserId) : null;
  await splitBeforePathAccessOn(projectId, feature, enabled);
  // A flag's earlier keys go with every write, so a reset returns it to its default (registry.ts RENAMED_FROM).
  const earlier = RENAMED_FROM[feature] ?? [];
  const metadataExpr =
    enabled === null
      ? metadataClearSubtreeKey('experimental', [feature, ...earlier])
      : metadataMergeSubtree('experimental', { [feature]: enabled }, earlier);
  // The value before the write and the write itself in one transaction (row lock), so a
  // toggle effect tells "turned on again" from a repeated "on" even under concurrent PATCHes.
  // `updated_at` is the DB clock truncated to ms: the effect compares `#general`'s
  // `created_at` with it, so both sides use one clock.
  const written = await db.transaction(async (tx) => {
    const [before] = await tx
      .select({ metadata: projectsView.metadata })
      .from(projectsView)
      .where(eq(projectsView.projectId, projectId))
      .for('update');
    if (!before) return null;
    const [updated] = await updateProjectRowsReturning(eq(projectsView.projectId, projectId), { metadata: metadataExpr, updatedAt: sql`date_trunc('milliseconds', now())` }, tx);
    return updated ? { row: updated, previousMetadata: before.metadata } : null;
  });
  if (!written) return null;
  const { row, previousMetadata } = written;
  // A change merged into git between the switch's import and this write reaches the volume now.
  if (switchImport) await settleConfigImportAfterSwitch(projectId, switchImport, { actorUserId });
  // Convergence work (connector materialization, sandbox env fan-out) runs
  // behind the response; runFeatureFlagToggleEffects retries once and logs
  // failures at error level. See ./toggle-effects.ts.
  // `chat` is withdrawn into `channels` (registry.ts): its effects (#general, filing sessions) run on that switch too.
  for (const key of feature === 'channels' ? [feature, 'chat' as const] : [feature]) {
    void runFeatureFlagToggleEffects({
      key,
      projectId,
      accountId: row.accountId,
      metadata: row.metadata,
      previousMetadata,
      writtenAt: row.updatedAt,
    });
  }
  return row;
}

/**
 * A switch of `config_volume` from on to off: git serves the config again, so
 * it first gets every version made while on. The export runs while the flag is
 * still on (a config push stays refused until then), and the switch waits for
 * it, within a bound (projects/config-git-export `flushConfigExportBeforeOff`).
 * A clear returns the flag to its default: off only when the default is off.
 */
async function flushBeforeConfigVolumeOff(projectId: string, enabled: boolean | null): Promise<void> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row || !resolveFeatureFlag(row.metadata, 'config_volume')) return;
  if (enabled ?? resolveFeatureFlag({}, 'config_volume')) return;
  await flushConfigExportBeforeOff(projectId);
}

/**
 * A write that leaves `config_volume` on: the config volume first gets git's
 * default-branch tip (projects/config-volume/import.ts `importConfigForSwitch`),
 * so no change merged into git before the switch is lost when the volume
 * becomes the truth. It runs when the flag was off, or was on with no volume
 * yet (the platform default turned it on, nothing imported). "On" is the
 * value the flag resolves to after the write: a clear counts the platform
 * default, and under the kill switch `KORTIX_CONFIG_VOLUMES=off` a stored on
 * stays off, so nothing is imported that could go stale before the switch is
 * lifted (a flag on with no volume reads git).
 */
async function importBeforeConfigVolumeOn(projectId: string, enabled: boolean | null, actorUserId: string | null): Promise<{ gitSha: string } | null> {
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (!row || !resolveFeatureFlag(metadataAfterWrite(row.metadata, 'config_volume', enabled), 'config_volume')) return null;
  return importConfigForSwitch(projectId, { wasOn: resolveFeatureFlag(row.metadata, 'config_volume'), actorUserId });
}

/**
 * A write after which `path_access` resolves on, while it resolved off
 * before: every agent moves into its own file `agents/<name>.yaml` first, in
 * one config volume version (projects/agent-split.ts). It runs after the
 * import of a `config_volume` switch, so a write that turns `config_volume`
 * on under a stored `path_access` on splits the tree it just imported. The
 * split reads the project as it will be after the write (its `metadata`):
 * the volume serves it then. It throws its refusal, and nothing is written.
 * Before the split: a Drive that holds a top-level `Agents`, `Skills` or
 * `Config` (any case) refuses the switch (decision AD30,
 * drives/reserved-names.ts), and nothing is split or written. With
 * `kortix_bot` on, a Drive `/Agents` that holds only Bot folders passes:
 * they stay beside the agents' definitions (decision AD36).
 * Then each agent's live config rule is written as config grants and the
 * project is marked seeded (projects/path-access-seed.ts, A2.3): a seed that
 * fails throws too, and the flag stays off. Every off→on seeds again. Last,
 * the workspace's Drive shares with a person or a team made before
 * 2026-11-03 go (drives/service.ts `deleteOldPeopleGrants`, decision AD16):
 * with the flag on, a share with a person counts, and those must not. They
 * go after the seed, so a seed that fails deletes nothing. So do the grants
 * in the project folder (`/Project`) that count for nothing with the flag
 * off (drives/service.ts `deleteInertProjectFolderGrants`): with it on,
 * every grant there counts (A2.7), and a share that was inert must not
 * start to count at the switch. Only those made before the first switch
 * (`path_access_seed.at`): a share made while the flag was on before was
 * made to count. One log line names what the switch deleted.
 * A write that turns `path_access` off moves nothing back.
 */
async function splitBeforePathAccessOn(projectId: string, feature: FeatureFlagKey, enabled: boolean | null): Promise<void> {
  // Only these two keys decide what `path_access` resolves to (registry `requires`).
  if (feature !== 'path_access' && feature !== 'config_volume') return;
  const row = await loadProjectRow(projectId);
  if (!row || resolveFeatureFlag(row.metadata, 'path_access')) return;
  const metadata = metadataAfterWrite(row.metadata, feature, enabled);
  if (!resolveFeatureFlag(metadata, 'path_access')) return;
  await refuseReservedDriveNames(projectId, botFoldersInAgents(metadata));
  await splitAgentsForPathAccess({ ...row, metadata });
  const seed = await seedPathAccess({ ...row, metadata });
  // With the flag on, a merge of a session's held change names its revision: each open one gets revision 1.
  const stamped = await stampHeldRevisions(projectId);
  const oldPeople = await deleteOldPeopleGrants(projectId);
  // Only what was shared before the first switch: a share made while the flag was on before is the person's choice.
  const inertProjectFolder = await deleteInertProjectFolderGrants(projectId, projectFolderMade(row.metadata), seed.reseed ? new Date(seed.seededAt) : null);
  logger.info(
    `[path-access-switch] project ${projectId}: ${seed.pruned} stale config grant(s), ${oldPeople} Drive share(s) with a person or a team from before 2026-11-03 and ${inertProjectFolder} inert /Project grant(s) deleted; ${stamped} open held change(s) given revision 1`,
  );
}

/** `metadata` once `enabled` is written for `feature` (and its earlier keys cleared), as the SQL merge writes it. */
function metadataAfterWrite(metadata: unknown, feature: FeatureFlagKey, enabled: boolean | null): Record<string, unknown> {
  const base = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : {};
  const experimental = { ...(base.experimental && typeof base.experimental === 'object' ? (base.experimental as Record<string, unknown>) : {}) };
  for (const key of RENAMED_FROM[feature] ?? []) delete experimental[key];
  if (enabled === null) delete experimental[feature];
  else experimental[feature] = enabled;
  return { ...base, experimental };
}

/** A flag turned on while the flag it builds on resolves off: the route answers 409 `feature_requires_flag`. */
export class FeatureFlagRequiresError extends Error {
  readonly status = 409 as const;
  readonly code = 'feature_requires_flag' as const;
  constructor(
    readonly feature: FeatureFlagKey,
    readonly requires: FeatureFlagKey,
  ) {
    super(`'${feature}' needs '${requires}' on first.`);
    this.name = 'FeatureFlagRequiresError';
  }
}

/** Throws {@link FeatureFlagRequiresError} when `enabled` is true and the flag `feature` builds on resolves off. */
async function refuseWithoutRequiredFlag(projectId: string, feature: FeatureFlagKey, enabled: boolean | null): Promise<void> {
  const requires = requiredFeatureFlag(feature);
  if (!requires || enabled !== true) return;
  const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, projectId)).limit(1);
  if (row && !resolveFeatureFlag(row.metadata, requires)) throw new FeatureFlagRequiresError(feature, requires);
}
