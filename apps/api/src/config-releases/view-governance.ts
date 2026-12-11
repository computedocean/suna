/**
 * The compiled config of a view-mode session outside the release
 * (Drive-style Access Plan A5.1, gap G1): the box env
 * (`KORTIX_COMPILED_AGENT_CONFIG`), the hot push after a save, and the etag a
 * reload compares. It is the release's own compile (`compileViewGovernance`,
 * builder.ts), so the box never carries a second, wider copy (trap T22).
 *
 * Loaded only with `path_access` on (`sessionGovernance`,
 * projects/lib/session-governance.ts), and it runs only in view mode
 * (`viewVersion`): otherwise nothing here runs.
 */
import { observeWorkspaceManifest, type GitBackedProject } from '../projects/surface';
import { loadAgentRosterAtCommit } from './agent-roster';
import { buildConfigRelease, compileViewGovernance, EMPTY_GOVERNANCE, viewCompileError, type ConfigRelease } from './builder';
import { isViewVariant, VIEW_OF_OWNER } from './release-tree';
import { viewSessionAgent, viewVariantFor } from './session-agent';
import { loadConfigView, viewReaderAt, viewVersion, type ConfigView } from './view';

type CompileRead = Parameters<typeof compileViewGovernance>[4];

/**
 * The compiled config of the session's view at `ref`, or undefined when the
 * session takes today's compile: the workspace is not in view mode, the
 * config volume does not serve it, or the session runs My Kortix.
 *
 * The agent is resolved as the descriptor route resolves it in view mode
 * (`viewSessionAgent`): an agent the manifest dropped, or the `default`
 * binding, gets no agent's view. `owner` is read only for a workspace that
 * declares no agents (`view:*`). A session with no view (`none`, or a view
 * that did not load) gets the empty config, and `read.onManifest` the
 * workspace's runtime parts alone (`observeWorkspaceManifest`): its default
 * environment's setup and the required secret names, never an agent's own.
 * A compile error is thrown with the release's neutral text
 * (`viewCompileError`): the box env build stores its message on the session,
 * and the push returns it to the reload.
 */
export async function viewSessionGovernance(
  project: GitBackedProject & { metadata?: unknown },
  session: { agentName: string | null; owner: () => Promise<string | null> },
  ref: string | null | undefined,
  read?: CompileRead,
): Promise<string | null | undefined> {
  const version = await viewVersion(project, ref);
  if (!version) return undefined;
  const roster = await loadAgentRosterAtCommit(project, version);
  const variant = viewVariantFor(viewSessionAgent(session.agentName, roster), roster);
  if (variant === 'mykortix') return undefined;
  const view = isViewVariant(variant) ? await loadConfigView(project, variant, variant === VIEW_OF_OWNER ? await session.owner() : null) : null;
  try {
    if (!isViewVariant(variant) || !view) {
      await observeWorkspaceManifest(project, version, read);
      return EMPTY_GOVERNANCE;
    }
    return await compileViewGovernance(project, version, variant, await viewReaderAt(project, view, version), read);
  } catch (error) {
    throw viewCompileError(project, version, variant, error);
  }
}

/**
 * The release of a view-mode session's view at config volume version
 * `version`, its variant and its view; null when the session gets no view
 * (My Kortix, no usable agent, a view that did not load). The archive route's
 * check (gap G3, trap T25): a box downloads only the tree of its own view.
 * The agent is the session's stored one (`viewSessionAgent`), as for the
 * descriptor.
 */
export async function sessionViewRelease(
  project: GitBackedProject & { metadata?: unknown },
  session: { agentName: string | null; createdBy: string | null },
  version: string,
): Promise<{ release: ConfigRelease; variant: `view:${string}`; view: ConfigView } | null> {
  const roster = await loadAgentRosterAtCommit(project, version);
  const variant = viewVariantFor(viewSessionAgent(session.agentName, roster), roster);
  if (!isViewVariant(variant)) return null;
  const view = await loadConfigView(project, variant, session.createdBy);
  if (!view) return null;
  return { release: await buildConfigRelease(project, version, variant, { view }), variant, view };
}
