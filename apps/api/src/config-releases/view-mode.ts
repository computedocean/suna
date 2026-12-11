/**
 * View mode (Drive-style Access Plan A5.1): a session's box gets its view of
 * the config only when `path_access` is on AND the workspace is seeded.
 *
 * The seed (A2.3, projects/path-access-seed.ts) freezes each agent's live
 * config rule into config grants, then writes the project marker
 * `path_access_seed = { version, at }` (`pathAccessSeedOf`). Before it, an
 * agent has no grant that says what it reads, and a view built from the live
 * rule's floor would be the whole tree (trap T12: `KORTIX_PATH_ACCESS=on`
 * seeds nothing). So an unseeded workspace runs as with the flag off: today's
 * variants, today's repository access, no agent switch refusal.
 *
 * Pure: both terms come from the project row's metadata, with no query. The
 * session lifecycle (projects/lib) imports it without the config release
 * graph.
 */
import { resolveFeatureFlag } from '../feature-flags/registry';
import { pathAccessSeedOf } from '../iam/path-access';

/**
 * View mode: `path_access` resolves on for the project row and the workspace
 * is seeded. Whether the config volume serves the workspace is the caller's
 * next question (`viewVersion`, view.ts): one indexed read, asked only here.
 */
export function viewModeOn(project: { metadata?: unknown }): boolean {
  return resolveFeatureFlag(project.metadata, 'path_access') && pathAccessSeedOf(project.metadata) !== null;
}

/** Both switches on for a project: what {@link viewModePossible} asks the registry. */
const BOTH_ON = { experimental: { config_volume: true, path_access: true } };

/**
 * Can `path_access` resolve on for any project of this platform? False when
 * an operator turned it off for every project (`KORTIX_PATH_ACCESS=off`) or
 * `config_volume`, which it requires, is unavailable (no Platinum key, its
 * own kill switch). Then no workspace is in view mode, and a caller skips the
 * read of a project row. Pure: no query.
 */
export function viewModePossible(): boolean {
  return resolveFeatureFlag(BOTH_ON, 'path_access');
}
