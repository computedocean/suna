/**
 * Operator job, run once (Drive-style Access Plan A2.3): seed the workspaces
 * that turned `path_access` on before the switch seeded. The switch seeds on
 * every off→on itself (feature-flags/write.ts); a workspace that was on
 * already has no `path_access_seed` marker, so its agents keep their live
 * rule (T12) until this runs.
 *
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/path-access-seed.ts            # dry run
 *   dotenvx run -f apps/api/.env.<env> -- bun run apps/api/scripts/path-access-seed.ts --apply    # write
 *   ... --project <uuid>   one workspace
 *   ... --all              also re-seed a workspace that has a marker already
 *
 * A workspace qualifies when `path_access` resolves on and its config volume
 * serves it (a head). Without `--all` one that has a marker is skipped: the
 * switch seeded it. The seed itself is idempotent (projects/path-access-seed.ts):
 * it upserts its own rows (`source = 'seed'`), deletes the ones it no longer
 * derives, and never touches a row a person shared (T20). A dry run writes
 * nothing and makes no service account. It prints counts per workspace and
 * no name.
 */
import { resolveFeatureFlag } from '../src/feature-flags/registry';
import { pathAccessSeedOf } from '../src/iam/path-access';
import { loadProjectRow, seedPathAccess, servedConfigVolumeHead } from '../src/projects/surface';
import { db } from '../src/shared/db';
import { projectsView } from '../src/workspaces/rows';

const args = process.argv.slice(2);
for (const [i, a] of args.entries()) {
  if (a === '--apply' || a === '--all' || a === '--project' || args[i - 1] === '--project') continue;
  throw new Error(`unknown arg ${a}`);
}
const apply = args.includes('--apply');
const reseed = args.includes('--all');
const projectIndex = args.indexOf('--project');
const only = projectIndex >= 0 ? args[projectIndex + 1] : undefined;
if (projectIndex >= 0 && !/^[0-9a-f-]{36}$/i.test(only ?? '')) throw new Error('--project needs a project uuid');

const started = Date.now();
const rows = await db.select({ projectId: projectsView.projectId, metadata: projectsView.metadata }).from(projectsView);
const candidates = rows.filter((r) => (!only || r.projectId === only) && resolveFeatureFlag(r.metadata, 'path_access') && (reseed || !pathAccessSeedOf(r.metadata)));
let seeded = 0;
let failed = 0;
for (const candidate of candidates) {
  const project = await loadProjectRow(candidate.projectId);
  if (!project || !(await servedConfigVolumeHead(project))) {
    process.stdout.write(`  ${candidate.projectId}: skipped, the config volume serves no head\n`);
    continue;
  }
  try {
    const r = await seedPathAccess(project, { apply });
    seeded++;
    process.stdout.write(
      `  ${candidate.projectId}: ${r.agents} agent(s) at ${r.version}; ${apply ? '' : 'would '}add ${r.inserted}, change ${r.updated}, remove ${r.deleted}; ${r.kept} kept as a person set them\n`,
    );
  } catch (err) {
    failed++;
    process.stdout.write(`  ${candidate.projectId}: failed, ${err instanceof Error ? err.message : String(err)}\n`);
  }
}
process.stdout.write(
  `\n${apply ? 'APPLIED' : 'DRY RUN (no writes; pass --apply)'} in ${((Date.now() - started) / 1000).toFixed(1)} s: ${candidates.length} workspace(s) with path_access on${reseed ? '' : ' and no seed marker'}, ${seeded} seeded, ${failed} failed\n`,
);
process.exit(failed ? 1 : 0);
