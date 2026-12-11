/**
 * Needs you (flag `kortix_bot`): `GET /v1/workspaces/:workspaceId/needs-you`.
 *
 * One list of what waits on the caller, from the stores that hold it, with no
 * store of its own (bots-as-agents D12). The stores are read at the same time,
 * one round each; every session they name is then attributed in one recursive
 * read (attribution.ts). A store that fails is logged, left out and named in
 * `failed_sources`, so one broken source never empties the whole list and the
 * client can say the list is partial.
 *
 * Stores (stores.ts): open and resolved session asks, Review items (native
 * items, change requests, connector calls held for approval), and goals that
 * wait on their creator. tasks-store.ts: the caller's Bot tasks that are ready
 * for review (`task_ready`), and the ones they marked done today.
 */
import type { NeedsYouResponse, NeedsYouSource } from '@kortix/api-contract';
import { type Actor, actorForUser } from '../../../iam/actor';
import { filterAccessibleObjects } from '../../../iam/authorize';
import { logger } from '../../../lib/logger';
import { loadProjectAgents } from '../../agents';
import type { ProjectRow } from '../serializers';
import { type AgentRoster, attributeChains, loadSessionChains, rosterOf } from './attribution';
import { type SourceItem, assembleNeedsYou, sessionIdsOf } from './map';
import {
  type NeedsYouCaller,
  readOpenAsks,
  readOpenGoals,
  readOpenReview,
  readResolvedAsks,
  readResolvedGoals,
  readResolvedReview,
} from './stores';
import { readOpenTasks, readResolvedTasks } from './tasks-store';

export type { NeedsYouCaller } from './stores';

/** Run one store read; a failure is logged, reads as no items and is added to `failed`. */
async function isolated(store: string, source: NeedsYouSource, failed: NeedsYouSource[], projectId: string, run: () => Promise<SourceItem[]>): Promise<SourceItem[]> {
  try {
    return await run();
  } catch (error) {
    logger.error('[needs-you] a store read failed; its items are left out', {
      store,
      projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    failed.push(source);
    return [];
  }
}

/** The project's Bots and default agent. An unreadable config reads as no Bots: items keep their agent, without a Bot. */
async function rosterFor(project: ProjectRow): Promise<AgentRoster> {
  const metadata = project.metadata && typeof project.metadata === 'object' ? (project.metadata as Record<string, unknown>) : {};
  try {
    return rosterOf(await loadProjectAgents(project, { memoByCommit: true }), metadata.default_agent);
  } catch (error) {
    logger.warn('[needs-you] the agent config could not be read; no item is attributed to a Bot', {
      projectId: project.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return rosterOf(null, metadata.default_agent);
  }
}

/**
 * The roster and, of its Bots, the ones the caller may use (the agent gate a
 * session create asks). A failed gate read reads as none: items keep their agent, without a Bot.
 */
async function rosterAndUsable(project: ProjectRow, userId: string, actor: Actor | undefined): Promise<{ roster: AgentRoster; usable: Set<string> }> {
  const roster = await rosterFor(project);
  try {
    const usable = await filterAccessibleObjects(actor ?? actorForUser(userId, project.accountId), project.projectId, 'agent', [...roster.primary]);
    return { roster, usable: new Set(usable) };
  } catch (error) {
    logger.warn('[needs-you] the agent gate could not be read; no item is attributed to a Bot', {
      projectId: project.projectId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { roster, usable: new Set() };
  }
}

/**
 * What waits on the caller, and what the caller resolved since `dayStart`.
 * `bot` keeps one Bot's items (an agent slug); null keeps all.
 */
export async function listNeedsYou(input: {
  project: ProjectRow;
  caller: NeedsYouCaller;
  dayStart: Date;
  bot: string | null;
  /** Skip the resolved stores (`resolved_today` empty): for a caller that reads only `by_bot`. */
  openOnly?: boolean;
}): Promise<NeedsYouResponse> {
  const { caller, dayStart, project } = input;
  const id = project.projectId;
  const none = async (): Promise<SourceItem[]> => [];
  const failed: NeedsYouSource[] = [];
  const [{ roster, usable }, openAsks, openReview, openGoals, openTasks, doneAsks, doneReview, doneGoals, doneTasks] = await Promise.all([
    rosterAndUsable(project, caller.userId, caller.actor),
    isolated('asks', 'asks', failed, id, () => readOpenAsks(caller)),
    isolated('review', 'review', failed, id, () => readOpenReview(caller)),
    isolated('goals', 'goals', failed, id, () => readOpenGoals(caller)),
    isolated('tasks', 'tasks', failed, id, () => readOpenTasks(project, caller)),
    input.openOnly ? none() : isolated('asks_resolved', 'asks', failed, id, () => readResolvedAsks(caller, dayStart)),
    input.openOnly ? none() : isolated('review_resolved', 'review', failed, id, () => readResolvedReview(caller, dayStart)),
    input.openOnly ? none() : isolated('goals_resolved', 'goals', failed, id, () => readResolvedGoals(caller, dayStart)),
    input.openOnly ? none() : isolated('tasks_resolved', 'tasks', failed, id, () => readResolvedTasks(project, caller, dayStart)),
  ]);
  const open = [...openAsks, ...openReview, ...openGoals, ...openTasks];
  const resolved = [...doneAsks, ...doneReview, ...doneGoals, ...doneTasks];
  let chains: Awaited<ReturnType<typeof loadSessionChains>> = [];
  try {
    chains = await loadSessionChains(id, sessionIdsOf(open, resolved), caller.userId);
  } catch (error) {
    logger.error('[needs-you] the attribution read failed; items carry no agent', {
      projectId: id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return assembleNeedsYou({ open, resolved, attribution: attributeChains(chains, roster, usable), bot: input.bot, failed });
}

/** How long one caller's per-Bot counts are reused: the Bot list's poll interval. */
export const BY_BOT_CACHE_MS = 15_000;
const BY_BOT_CACHE_MAX = 1_000;

// replica-local: a 15 s memo of per-Bot badge counts; each replica computes its own, a miss only recomputes.
const byBotCache = new Map<string, { at: number; value: Promise<Record<string, number>> }>();

/**
 * The cache key: everything the counts depend on. The project and the person;
 * the credential and its request context (a token's scope, an agent grant, the
 * MFA level change what the actor may use); the bound and calling session; and
 * the Review and goal authority the route resolved.
 */
export function byBotKey(projectId: string, caller: NeedsYouCaller): string {
  return JSON.stringify([
    projectId,
    caller.userId,
    caller.actor ? [caller.actor.credential, caller.actor.ctx.ip ?? null, caller.actor.ctx.mfaAal ?? null] : null,
    caller.boundSessionId,
    caller.visibility.callerSessionId,
    caller.reviewView !== null,
    caller.reviewAct,
    caller.goalUserId,
  ]);
}

/**
 * The caller's open items per Bot: `by_bot` of {@link listNeedsYou}, with the
 * same decision authority and stores, so a Bot's badge matches the feed. The
 * Bot list reads it once per list (`BotActor.needsYouByBot`). One result is
 * reused for {@link BY_BOT_CACHE_MS} per (project, authorization context), so the list's
 * mounts and polls do not each read every store. A read with a failed store
 * is not reused.
 */
export function needsYouByBot(project: ProjectRow, caller: NeedsYouCaller, now: () => number = Date.now): Promise<Record<string, number>> {
  const key = byBotKey(project.projectId, caller);
  const hit = byBotCache.get(key);
  if (hit && now() - hit.at < BY_BOT_CACHE_MS) return hit.value;
  const forget = () => {
    if (byBotCache.get(key)?.value === value) byBotCache.delete(key);
  };
  const value: Promise<Record<string, number>> = listNeedsYou({ project, caller, dayStart: new Date(), bot: null, openOnly: true }).then((body) => {
    if (body.failed_sources?.length) forget();
    return body.by_bot;
  });
  value.catch(forget);
  byBotCache.delete(key);
  byBotCache.set(key, { at: now(), value });
  if (byBotCache.size > BY_BOT_CACHE_MAX) byBotCache.delete(byBotCache.keys().next().value!);
  return value;
}

/** Drop every memoized count (tests). */
export function clearNeedsYouByBotCache(): void {
  byBotCache.clear();
}
