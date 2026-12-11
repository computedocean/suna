/**
 * Write a Bot's agent block in kortix.yaml (v1, flag `kortix_bot`).
 *
 * The same store path `PUT /agents/:name/config` takes (`routes/agent-config.ts`):
 * the manifest is read for edit (`loadManifestForEdit`), the block is edited,
 * the result is parsed again by the runtime grant reader (`extractAgents`),
 * the grant-escalation rule bounds it against the writer, and the files are
 * saved in one change: on the config volume (`saveConfigChange`) or in one git
 * commit (`commitMultipleFilesToBranch`) with the read revision as the
 * expected one. The Bot service authorizes before it calls this file, so the
 * volume write is saved as Kortix (`systemConfigWriter`): the store's own
 * checks would refuse a member who creates a Personal Bot. The delegated
 * write is bounded here instead: the escalation rule asks about the
 * request's own actor, and a prompt file outside the caller's file scope is
 * never written (the rule of `PUT agents/:name/config`).
 *
 * Only identity keys are written: `title`, `description`, the prompt (into
 * the agent's `prompt_file` when it has one, else inline `prompt`), `model`,
 * `color`, `primary: true`, and, at create, `tools: "*"` (the one grant the
 * agent page also writes by default). A new Bot holds no connector, secret,
 * App, subagent or Kortix permission.
 */
import { EVERY_GRANT } from '@kortix/manifest-schema';
import type { AgentGrant } from '@kortix/db';
import { authorize } from '../../../iam/authorize';
import type { Actor } from '../../../iam/actor';
import { AGENT_DEFAULT_CEILING } from '../../../iam/agent-principal';
import { findGrantEscalation } from '../../../iam/grant-escalation';
import { extractAgents, grantsByAgent } from '../../agents';
import { rethrowConfigVolumeUnavailable } from '../../config-source';
import { GitFileRevisionConflictError, commitMultipleFilesToBranch } from '../../git/branches';
import { isRemotePushPolicyRejection } from '../../git/mirror';
import { ManifestWriteRefusedError } from '../../manifest-io';
import { MANIFEST_FILENAME, manifestWrites } from '../../triggers';
import type { ParsedManifest } from '../../trigger-types';
import { configCommitMessage } from '../config-commit-message';
import { isVolumeVersion, saveConfigChange, systemConfigWriter } from '../config-save';
import { withProjectGitAuth } from '../git';
import type { ProjectRow } from '../serializers';
import { loadManifestForEdit, manifestReadRefusal } from '../triggers';
import { botPromptScope } from './roster';
import { AgentBotError, AgentBotPassthroughError, botForbidden, botInvalid } from './types';

/** The identity keys of a Bot write. `undefined`: leave the key as it is. */
export interface BotBlockInput {
  title?: string;
  description?: string;
  prompt?: string;
  model?: string | null;
  color?: string | null;
}

type Table = Record<string, unknown>;
const isTable = (value: unknown): value is Table => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Read the manifest for edit; a refusal answers as the config routes answer it. */
async function manifestForEdit(project: ProjectRow): Promise<ParsedManifest> {
  try {
    return await loadManifestForEdit(project);
  } catch (error) {
    rethrowConfigVolumeUnavailable(error);
    const refused = manifestReadRefusal(error);
    if (refused) throw new AgentBotPassthroughError(refused.status, refused.body);
    throw new AgentBotPassthroughError(400, { error: error instanceof Error ? error.message : 'failed to read manifest', code: 'manifest_read' });
  }
}

/**
 * Apply `input` to `block`. A prompt goes into the agent's `prompt_file`
 * when it has one (the returned extra write), else inline. Pure.
 */
export function applyBotBlock(block: Table, input: BotBlockInput): { path: string; content: string } | null {
  if (input.title !== undefined) {
    if (input.title.trim()) block.title = input.title.trim();
    else delete block.title;
  }
  if (input.description !== undefined) {
    if (input.description.trim()) block.description = input.description.trim();
    else delete block.description;
  }
  if (input.model !== undefined) {
    if (input.model) block.model = input.model;
    else delete block.model;
  }
  if (input.color !== undefined) {
    if (input.color) block.color = input.color;
    else delete block.color;
  }
  block.primary = true;
  if (input.prompt === undefined) return null;
  const promptFile = typeof block.prompt_file === 'string' && block.prompt_file.trim() ? block.prompt_file : null;
  if (promptFile) return { path: promptFile, content: input.prompt.endsWith('\n') ? input.prompt : `${input.prompt}\n` };
  block.prompt = input.prompt;
  return null;
}

/** A person's own writer grant for the escalation rule: their IAM rights stand for the permission dimension. */
function personWriterGrant(userId: string): AgentGrant {
  return { agent: `user:${userId}`, permissions: 'all', connectors: 'all', env: 'all', apps: 'all' };
}

/**
 * Create (`create: true`, the slug must be free) or edit the block of agent
 * `slug`, as `actor` (the request's IAM actor). Throws {@link AgentBotError} (`bot_exists` when a
 * create finds the slug taken, `bot_forbidden` on a grant escalation,
 * `bot_invalid` for a block the runtime would refuse) or
 * {@link AgentBotPassthroughError} for a store refusal (a read-only config,
 * a conflict, a push rejection).
 */
export async function writeBotBlock(input: {
  project: ProjectRow;
  actor: Actor;
  slug: string;
  create: boolean;
  block: BotBlockInput;
}): Promise<void> {
  const { project, slug } = input;
  const manifest = await manifestForEdit(project);
  const before = grantsByAgent(extractAgents(manifest));
  const raw = structuredClone(manifest.raw);
  if (!isTable(raw.agents)) raw.agents = {};
  const agents = raw.agents as Table;
  const existing = agents[slug];
  if (input.create && existing !== undefined) throw new AgentBotError(409, 'bot_exists', `An agent named "${slug}" already exists.`);
  if (!input.create && !isTable(existing)) throw new AgentBotError(404, 'bot_not_found', 'Agent not found.');
  const block: Table = isTable(existing) ? existing : {};
  agents[slug] = block;
  const extraWrite = applyBotBlock(block, input.block);
  if (input.create && block.tools === undefined) block.tools = EVERY_GRANT;
  // The prompt file this manifest names, checked at the version it was read at: the roster's check may have read an older one.
  if (extraWrite && (await botPromptScope(project, input.actor, manifest)())?.isDenied(extraWrite.path)) {
    throw botForbidden("The agent's instructions file is outside the files you may change.");
  }

  const parsed = extractAgents({ ...manifest, raw });
  const problem = parsed.errors.find((error) => error.name === slug);
  if (problem) throw botInvalid(problem.error);
  const escalation = await findGrantEscalation({
    writer: personWriterGrant(input.actor.userId),
    writerMayPerform: async (action) => (await authorize(input.actor, action, { type: 'project', id: project.projectId })).allowed,
    allPermissions: AGENT_DEFAULT_CEILING,
    before,
    after: grantsByAgent(parsed),
  });
  if (escalation) throw botForbidden(`The agent would hold ${escalation.dimension} "${escalation.item}", which you do not hold.`);

  manifest.raw = raw;
  const manifestPath = manifest.path || project.manifestPath || MANIFEST_FILENAME;
  let writes;
  try {
    writes = manifestWrites(manifest, manifestPath);
  } catch (error) {
    if (error instanceof ManifestWriteRefusedError) throw botInvalid(error.message);
    throw error;
  }
  const files = [...writes.files.filter((file) => file.path !== extraWrite?.path), ...(extraWrite ? [extraWrite] : [])];
  const message = `chore: ${input.create ? 'create' : 'update'} agent ${slug}`;
  if (isVolumeVersion(manifest.commit)) {
    const saved = await saveConfigChange(
      systemConfigWriter(project.accountId),
      project,
      { files, removes: writes.deletes, base: manifest.commit, message, heldRead: manifest.held ?? null },
      manifestPath,
    );
    if (!saved.ok) throw new AgentBotPassthroughError(saved.status, saved.body as Record<string, unknown>);
    return;
  }
  try {
    await commitMultipleFilesToBranch(await withProjectGitAuth(project), {
      files,
      deletes: writes.deletes,
      alsoExpect: writes.alsoExpect,
      message: configCommitMessage(message),
      branch: project.defaultBranch,
      expectedFileRevision:
        manifest.revision === undefined ? undefined : { path: manifestPath, sha: manifest.revision, candidatePaths: manifest.candidatePaths },
    });
  } catch (error) {
    if (error instanceof GitFileRevisionConflictError) throw new AgentBotPassthroughError(409, { error: error.message });
    if (isRemotePushPolicyRejection(error)) {
      throw new AgentBotPassthroughError(409, {
        error: `The repository rejected the push to "${project.defaultBranch}". Allow the Kortix GitHub App to push to it, then try again.`,
        code: 'repository_push_rejected',
      });
    }
    throw error;
  }
}
