/**
 * The Bots of a workspace (v1, flag `kortix_bot`): the primary agents of its
 * kortix.yaml, My Kortix first when `builtin_agents.my_kortix` is on. One rule
 * (D1): `agents.<slug>.primary: true`. A non-primary agent is never a Bot,
 * also when it is the `default_agent`.
 *
 * The roster is the one a running workspace applies: the manifest the access
 * path reads (`readAccessManifest`: the config volume head or git), validated
 * by `runtimeManifest` (an agent with an error is `enabled: false`) and
 * parsed by `extractAgents`, as `loadProjectAgents` does. The identity keys
 * (`title`, `description`, `color`, `model`, `prompt`) come from the same
 * merged blocks. A prompt in a `prompt_file` is read at the version the
 * manifest was read at, all files of one roster in one batch.
 *
 * Imports no session-lifecycle code: session create reads it (`session-hooks.ts`).
 */
import { MY_KORTIX_AGENT_NAME, MY_KORTIX_DISPLAY_NAME, agentDisplayName } from '@kortix/shared';
import type { Actor } from '../../../iam/actor';
import { logger } from '../../../lib/logger';
import { extractAgents } from '../../agents';
import { configReaderAt, type ConfigStoreProject } from '../../config-source';
import { isRepoFileNotFoundError } from '../../git';
import { runtimeManifest, synthesizeBlankManifest } from '../../manifest-io';
import type { ParsedManifest } from '../../trigger-types';
import { readAccessManifest } from '../config-volume-head';
import { MY_KORTIX_DESCRIPTION, projectBuiltinAgents } from '../my-kortix-agent';
import { resourceDenierAtRef, type ResourceDenier } from '../project-resources';
import type { ProjectRow } from '../serializers';
import { loggedError } from './types';

/** One Bot as the roster knows it: a primary agent, or My Kortix. */
export interface BotAgent {
  slug: string;
  /** `title || ` the derived name (`agentDisplayName`). */
  name: string;
  /** `agents.<slug>.title` as written; null when unset. */
  title: string | null;
  description: string;
  color: string | null;
  model: string | null;
  enabled: boolean;
  /** My Kortix: platform-owned prompt, name and model. */
  builtin: boolean;
  /** The inline `prompt`, or null when the agent names a `prompt_file` (or has no prompt). */
  inlinePrompt: string | null;
  /** `agents.<slug>.prompt_file`, or null. */
  promptFile: string | null;
}

export interface BotRoster {
  /** My Kortix first (when on), then the primary agents in kortix.yaml order. */
  bots: BotAgent[];
  /** Every agent key the manifest declares (primary or not), lowercase: a new Bot's slug avoids them. */
  agentKeys: Set<string>;
  /** The manifest the roster was read from; null when none could be read. */
  manifest: ParsedManifest | null;
  /** True when the read failed (not a workspace without a manifest): the roster is unknown, not empty. */
  readFailed?: boolean;
}

type Table = Record<string, unknown>;
const table = (value: unknown): Table => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Table) : {});
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);

/** The My Kortix entry: listed first, enabled, its prompt never served. */
function myKortixBot(): BotAgent {
  return {
    slug: MY_KORTIX_AGENT_NAME,
    name: MY_KORTIX_DISPLAY_NAME,
    title: null,
    description: MY_KORTIX_DESCRIPTION,
    color: null,
    model: null,
    enabled: true,
    builtin: true,
    inlinePrompt: null,
    promptFile: null,
  };
}

/** The Bots of `manifest` (a manifest as read; null: none committed yet). Pure apart from validation. */
export function botRosterOf(manifest: ParsedManifest | null, project: { name?: string; manifestPath?: string | null }): BotRoster {
  const read = manifest ?? synthesizeBlankManifest({ name: project.name, manifestPath: project.manifestPath });
  const applied = runtimeManifest(read);
  const specs = extractAgents(applied).specs;
  const blocks = table(applied.raw.agents);
  const bots: BotAgent[] = projectBuiltinAgents(manifest?.raw ?? null).my_kortix ? [myKortixBot()] : [];
  for (const spec of specs) {
    if (spec.primary !== true || spec.name === MY_KORTIX_AGENT_NAME) continue;
    const block = table(blocks[spec.name]);
    const title = text(block.title)?.trim() ?? null;
    bots.push({
      slug: spec.name,
      name: agentDisplayName(spec.name, title),
      title,
      description: text(block.description) ?? '',
      color: text(block.color),
      model: text(block.model),
      enabled: spec.enabled,
      builtin: false,
      inlinePrompt: text(block.prompt_file) ? null : (typeof block.prompt === 'string' ? block.prompt : null),
      promptFile: text(block.prompt_file),
    });
  }
  return { bots, agentKeys: new Set(Object.keys(blocks).map((key) => key.toLowerCase())), manifest };
}

/**
 * The workspace's Bots now. Never throws for an unreadable manifest: it reads
 * as no project agent (My Kortix only when the file turns it on), as
 * `loadProjectAgents` without `rethrowReadErrors`.
 */
export async function loadBotRoster(project: ConfigStoreProject & { name?: string }): Promise<BotRoster> {
  let manifest: ParsedManifest | null;
  try {
    manifest = await readAccessManifest(project);
  } catch (error) {
    logger.warn('[agent-bots] manifest not read; no Bot listed', { project_id: project.projectId, error: loggedError(error) });
    return { bots: [], agentKeys: new Set(), manifest: null, readFailed: true };
  }
  return botRosterOf(manifest, project);
}

/** The caller's file scope (`resourceDenierAtRef`), read at most once; null hides nothing. */
export type BotPromptScope = () => Promise<ResourceDenier | null>;

/**
 * The file scope of `actor` at the version `manifest` was read at, the rule
 * `GET/PUT agents/:name/config` applies to a prompt file. Read lazily: a
 * roster with no prompt file reads no scope.
 */
export function botPromptScope(project: ProjectRow, actor: Actor, manifest: ParsedManifest | null): BotPromptScope {
  let denier: Promise<ResourceDenier | null> | undefined;
  return () => (denier ??= resourceDenierAtRef({ actor, projectId: project.projectId, row: project }, manifest?.commit ?? project.defaultBranch));
}

/**
 * The prompt text of each Bot in `bots`, by slug: the inline prompt, or its
 * `prompt_file` read at the version `manifest` was read at. Files are fetched
 * in one batch. A file that is gone reads as `''`. A read that fails reads as
 * `null` (logged): the prompt is unknown, not empty, so no caller may stamp,
 * show or save it as `''`. My Kortix's prompt is platform-owned: always `''`.
 * With `scope`, a file the caller's file scope hides is never read: `null`,
 * so it is neither shown nor saved.
 */
export async function botPrompts(
  project: ConfigStoreProject,
  manifest: ParsedManifest | null,
  bots: readonly BotAgent[],
  scope?: BotPromptScope,
): Promise<Map<string, string | null>> {
  const prompts = new Map<string, string | null>();
  // A prompt file stays unknown (null) until it is read or known to be gone.
  for (const bot of bots) prompts.set(bot.slug, bot.builtin ? '' : bot.promptFile ? null : (bot.inlinePrompt ?? ''));
  let withFile = bots.filter((bot) => !bot.builtin && bot.promptFile);
  if (withFile.length === 0) return prompts;
  if (scope) {
    // A scope that cannot be read hides every file: each prompt stays unknown.
    const denier = await scope().catch((error: unknown) => {
      logger.warn('[agent-bots] prompt file scope not read', { project_id: project.projectId, error: loggedError(error) });
      return 'unread' as const;
    });
    if (denier === 'unread') return prompts;
    if (denier) withFile = withFile.filter((bot) => !denier.isDenied(bot.promptFile!));
    if (withFile.length === 0) return prompts;
  }
  try {
    const reader = await configReaderAt(project, manifest?.commit ?? project.defaultBranch, { gitAuth: 'none' });
    await reader.prefetchFiles(withFile.map((bot) => bot.promptFile!));
    const results = await Promise.allSettled(withFile.map((bot) => reader.readFile(bot.promptFile!)));
    results.forEach((result, i) => {
      const slug = withFile[i]!.slug;
      if (result.status === 'fulfilled') prompts.set(slug, result.value);
      else if (isRepoFileNotFoundError(result.reason)) prompts.set(slug, '');
      else logger.warn('[agent-bots] prompt file not read', { project_id: project.projectId, agent: slug, error: String(result.reason) });
    });
  } catch (error) {
    logger.warn('[agent-bots] prompt files not read', { project_id: project.projectId, error: loggedError(error) });
  }
  return prompts;
}
