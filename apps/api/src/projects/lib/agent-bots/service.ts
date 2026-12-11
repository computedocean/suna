/**
 * Bots v1 (flag `kortix_bot`): a Bot is a primary agent of kortix.yaml. The
 * Bot routes (`routes/bots.ts`) call this file with a {@link BotActor}; it
 * reads the roster (roster.ts), the agent grants (grants.ts), the agent
 * profiles (profiles.ts) and the caller's chats, and never the v0 `bots` /
 * `bot_*` tables.
 *
 * The list is built from batched reads: one roster read, one profile query,
 * one grant read, one access check for every slug (the access facts), then
 * one query for the caller's chats, one for their child runs, one session
 * visibility read for those runs and one for the chat sessions (a session
 * the request may not open adds no count and no preview), one DM query and
 * one session-log query (chats with no stored message yet) for the last
 * messages, one open-ask query and one batch of prompt reads (the display
 * facts). A per-Bot action (chat, read, runs, the checks
 * of an update) reads the access facts only.
 */
import type { Bot, BotChat, BotCreateInput, BotMessagesQuery, BotMessagesResponse, BotRun, BotRunStep, BotUpdateInput } from '@kortix/api-contract';
import { agentChatRuns, agentChats, agentProfiles } from '@kortix/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { resolveAgentCapabilities } from '../../../connectors/kortix-agent/agent-capabilities';
import { agentFolderNamesOnDrive, onAgentDriveSwitch } from '../../../drives/agent-folder';
import { filterAccessibleObjects } from '../../../iam/authorize';
import { db } from '../../../shared/db';
import { personalFolderOf } from '../bots/context';
import type { ProjectRow } from '../serializers';
import { listOpenAsks } from '../session-asks';
import { agentBotAccess, botVisible, builtinBotRefusedKey } from './access';
import { writeBotBlock } from './agent-write';
import { ensureAgentChat, type AgentChatDeps } from './chat';
import { botVisibilityOf, grantBotToPerson, grantBotToWorkspace, loadAgentGrants, setBotVisibility, type ObjectGrantPrincipal } from './grants';
import { chatUnread, loadChatMessageTails, loadChatTails, type ChatTail } from './last-message';
import { listChatMessages } from './messages';
import {
  capabilityListToStore,
  finishBotProfile,
  loadAgentProfiles,
  releaseBotProfileOwner,
  reserveBotProfile,
  profileOf,
  setAgentProfileOwnerIfNone,
  upsertAgentProfileSwitches,
  type AgentProfile,
} from './profiles';
import { botPromptScope, botPrompts, loadBotRoster, type BotAgent, type BotRoster } from './roster';
import { loadChildRunCounts, loadChildRuns, serializeAgentChatRun, setAgentChatRunPlan } from './runs';
import { agentChatStamp } from './session-hooks';
import { botSlugFor } from './slug';
import { AgentBotError, AgentBotPassthroughError, botForbidden, botInvalid, botNotFound, type BotActor } from './types';

/** The instructions of a Bot created with none. */
const DEFAULT_INSTRUCTIONS = 'You are a helpful colleague. Do the work you are asked to do, and keep the person informed in short messages.';

/** The caller's chat with one Bot and its counts. */
interface ChatFacts {
  chatId: string;
  currentSessionId: string | null;
  lastReadAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  workingCount: number;
  sessionsCount: number;
}

/** What the caller's rights on a set of Bots need, read once for the set. */
interface BotAccessFactSet {
  roster: BotRoster;
  profiles: Map<string, AgentProfile>;
  grants: Map<string, ObjectGrantPrincipal[]>;
  mayRun: Set<string>;
}

/** What serializing a set of Bots needs, read once for the set: the access facts and the display facts. */
interface BotFacts extends BotAccessFactSet {
  chats: Map<string, ChatFacts>;
  /** By chat id: the newest stored DM message, else the newest message of the chat's current session log. */
  tails: Map<string, ChatTail>;
  needsYou: Map<string, number>;
  /** Null: the prompt file could not be read (`botPrompts`). */
  prompts: Map<string, string | null>;
  personalFolder: string;
  /** The chat sessions the request's credential may open (`visibleSessionsOf`). */
  visibleChats: ReadonlySet<string>;
}

/** The caller's chats in the workspace, by agent slug. One query. */
async function loadChats(projectId: string, userId: string): Promise<Map<string, Omit<ChatFacts, 'workingCount' | 'sessionsCount'> & { agentName: string }>> {
  const rows = await db
    .select({
      chatId: agentChats.chatId,
      agentName: agentChats.agentName,
      currentSessionId: agentChats.currentSessionId,
      lastReadAt: agentChats.lastReadAt,
      createdAt: agentChats.createdAt,
      updatedAt: agentChats.updatedAt,
    })
    .from(agentChats)
    .where(and(eq(agentChats.projectId, projectId), eq(agentChats.userId, userId)));
  return new Map(rows.map((row) => [row.agentName, row]));
}

/** The sessions of `ids` the caller may open (`BotActor.visibleSessions`); every one when the actor has no check. */
async function visibleSessionsOf(actor: BotActor, ids: readonly string[]): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set();
  return actor.visibleSessions ? actor.visibleSessions(ids) : new Set(ids);
}

/**
 * The caller's chats with their child-run counts: running, and started in the
 * last 30 days (`RECENT_RUN_DAYS`). A run counts only when the caller may
 * open its session. One chat query, one run query, one visibility read.
 */
async function loadChatFacts(projectId: string, actor: BotActor): Promise<Map<string, ChatFacts & { agentName: string }>> {
  const chats = await loadChats(projectId, actor.userId);
  const runs = await loadChildRunCounts([...chats.values()].map((chat) => chat.chatId));
  const visible = await visibleSessionsOf(actor, runs.map((run) => run.sessionId));
  const counts = new Map<string, { working: number; recent: number }>();
  for (const run of runs) {
    if (!visible.has(run.sessionId)) continue;
    const count = counts.get(run.chatId) ?? { working: 0, recent: 0 };
    if (run.running) count.working += 1;
    if (run.recent) count.recent += 1;
    counts.set(run.chatId, count);
  }
  return new Map(
    [...chats].map(([slug, chat]) => [slug, { ...chat, workingCount: counts.get(chat.chatId)?.working ?? 0, sessionsCount: counts.get(chat.chatId)?.recent ?? 0 }]),
  );
}

/**
 * Open asks in each chat's tree the caller may decide: asks of the chat's
 * sessions (current and earlier) and of its child runs, the sessions the caller
 * may open only. One run query, one visibility read, one ask query.
 */
async function loadNeedsYou(projectId: string, actor: BotActor, chats: ReadonlyMap<string, ChatFacts>): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const chatIdToSlug = new Map([...chats].map(([slug, chat]) => [chat.chatId, slug]));
  if (chatIdToSlug.size === 0) return counts;
  const sessionToSlug = new Map<string, string>();
  for (const [slug, chat] of chats) if (chat.currentSessionId) sessionToSlug.set(chat.currentSessionId, slug);
  const runs = await db
    .select({ chatId: agentChatRuns.chatId, sessionId: agentChatRuns.sessionId })
    .from(agentChatRuns)
    .where(and(inArray(agentChatRuns.chatId, [...chatIdToSlug.keys()]), sql`(${agentChatRuns.status} = 'running' or ${agentChatRuns.trigger} = 'chat')`));
  for (const run of runs) sessionToSlug.set(run.sessionId, chatIdToSlug.get(run.chatId)!);
  const visible = await visibleSessionsOf(actor, [...sessionToSlug.keys()]);
  for (const sessionId of [...sessionToSlug.keys()]) if (!visible.has(sessionId)) sessionToSlug.delete(sessionId);
  if (sessionToSlug.size === 0) return counts;
  const asks = await listOpenAsks({ projectId, sessionIds: [...sessionToSlug.keys()], limit: 500 });
  for (const ask of asks) {
    const slug = sessionToSlug.get(ask.session_id) ?? sessionToSlug.get(ask.surface_session_id);
    if (slug) counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  return counts;
}

/**
 * Open items per Bot slug: the Needs you feed's `by_bot` for the caller when the route passes it
 * (`BotActor.needsYouByBot`); else the open asks of the caller's chat trees.
 */
async function needsYouCounts(projectId: string, actor: BotActor, chats: ReadonlyMap<string, ChatFacts>): Promise<Map<string, number>> {
  const byBot = actor.needsYouByBot ? await actor.needsYouByBot().catch(() => null) : null;
  return byBot ? new Map(Object.entries(byBot)) : loadNeedsYou(projectId, actor, chats);
}

async function loadBotAccessFacts(project: ProjectRow, actor: BotActor, roster: BotRoster): Promise<BotAccessFactSet> {
  const slugs = roster.bots.map((bot) => bot.slug);
  const [profiles, grants, mayRun] = await Promise.all([
    loadAgentProfiles(project.projectId, slugs),
    loadAgentGrants(project.projectId),
    // The request's own actor: a scoped token or a session credential runs only the agents its credential allows.
    filterAccessibleObjects(actor.iam, project.projectId, 'agent', slugs),
  ]);
  return { roster, profiles, grants, mayRun: new Set(mayRun) };
}

async function loadBotDisplayFacts(project: ProjectRow, actor: BotActor, access: BotAccessFactSet): Promise<BotFacts> {
  const [chats, personalFolder, prompts] = await Promise.all([
    loadChatFacts(project.projectId, actor),
    personalFolderOf(project.projectId, actor.userId),
    botPrompts(project, access.roster.manifest, access.roster.bots, botPromptScope(project, actor.iam, access.roster.manifest)),
  ]);
  const currentSessions = [...chats.values()].map((chat) => chat.currentSessionId).filter((id): id is string => !!id);
  // A chat session the caller's credential may not open shows no preview and no unread mark.
  const visibleCurrent = await visibleSessionsOf(actor, currentSessions);
  const shown = [...chats.values()].filter((chat) => chat.currentSessionId && visibleCurrent.has(chat.currentSessionId));
  // The DM and the session log are read together: a chat with no stored message yet (every chat from
  // before the DM) shows its session log's last message, as before.
  const [dmTails, logTails, needsYou] = await Promise.all([
    loadChatMessageTails(shown.map((chat) => chat.chatId)),
    loadChatTails(shown.map((chat) => chat.currentSessionId!)),
    needsYouCounts(project.projectId, actor, chats),
  ]);
  const tails = new Map<string, ChatTail>();
  for (const chat of shown) {
    const tail = dmTails.get(chat.chatId) ?? logTails.get(chat.currentSessionId!);
    if (tail) tails.set(chat.chatId, tail);
  }
  return { ...access, chats, tails, needsYou, prompts, personalFolder, visibleChats: visibleCurrent };
}

async function loadBotFacts(project: ProjectRow, actor: BotActor, roster: BotRoster): Promise<BotFacts> {
  return loadBotDisplayFacts(project, actor, await loadBotAccessFacts(project, actor, roster));
}

function accessOf(bot: BotAgent, actor: BotActor, facts: BotAccessFactSet) {
  return agentBotAccess(
    { mayRun: facts.mayRun.has(bot.slug), enabled: bot.enabled, builtin: bot.builtin, ownerUserId: profileOf(facts.profiles, bot.slug).ownerUserId },
    actor,
  );
}

function serializeBot(project: ProjectRow, bot: BotAgent, actor: BotActor, facts: BotFacts): Bot {
  const profile = profileOf(facts.profiles, bot.slug);
  const chat = facts.chats.get(bot.slug) ?? null;
  const tail = chat ? (facts.tails.get(chat.chatId) ?? null) : null;
  const needsYou = facts.needsYou.get(bot.slug) ?? 0;
  const working = chat?.workingCount ?? 0;
  const status = !bot.enabled ? 'archived' : needsYou > 0 ? 'waiting' : working > 0 ? 'working' : 'idle';
  const stamp = (chat?.updatedAt ?? profile.updatedAt ?? project.createdAt).toISOString();
  return {
    bot_id: bot.slug,
    project_id: project.projectId,
    name: bot.name,
    description: bot.description,
    instructions: facts.prompts.get(bot.slug) ?? '',
    // The prompt file could not be read: `instructions` is a blank stand-in, and a save of it is refused.
    instructions_unavailable: facts.prompts.get(bot.slug) === null,
    agent_name: bot.slug,
    owner_user_id: profile.ownerUserId ?? '',
    visibility: botVisibilityOf(facts.grants.get(bot.slug)),
    status,
    memory_paths: { bot: `/Agents/${bot.slug}/Memory`, mine: `${facts.personalFolder}/Memory/${bot.slug}` },
    memory_layer_keys: { bot: '', mine: '' },
    blocked_connectors: [],
    open_inbox_count: needsYou,
    access: accessOf(bot, actor, facts),
    created_at: (profile.createdAt ?? chat?.createdAt ?? project.createdAt).toISOString(),
    updated_at: stamp,
    archived_at: bot.enabled ? null : stamp,
    color: bot.color,
    builtin: bot.builtin,
    personal: !bot.builtin && profile.ownerUserId !== null && profile.ownerUserId === actor.userId,
    last_message: tail?.lastMessage ?? null,
    unread: tail ? chatUnread(tail, chat?.lastReadAt ?? null) : false,
    chat_session_id: chat?.currentSessionId && facts.visibleChats.has(chat.currentSessionId) ? chat.currentSessionId : null,
    needs_you_count: needsYou,
    working_count: working,
    sessions_count: chat?.sessionsCount ?? 0,
    // My Kortix never mounts an agent folder (`agentFolderEligible`): no folder, switch off.
    drive_enabled: bot.builtin ? false : profile.driveEnabled,
    ...(bot.builtin ? {} : { drive_path: `/Agents/${bot.slug}` }),
    capabilities: resolveAgentCapabilities(project.metadata, profile.capabilities),
    capabilities_limited: profile.capabilities !== null,
    model: bot.model,
  };
}

/**
 * The Bots the caller sees: an enabled Bot only when the caller may use it
 * (a Bot the caller may only configure opens no chat, so it is not listed).
 * A disabled agent (`archived`) lists only with `archived: true`, and only to
 * a person who may configure it. `GET /bots/:id` still answers a Bot the
 * caller may configure, for its settings.
 */
export async function listAgentBots(project: ProjectRow, actor: BotActor, opts: { archived: boolean }): Promise<Bot[]> {
  const roster = await loadBotRoster(project);
  const facts = await loadBotFacts(project, actor, roster);
  return roster.bots
    .filter((bot) => {
      const access = accessOf(bot, actor, facts);
      if (!bot.enabled) return opts.archived && access.configure;
      return access.use;
    })
    .map((bot) => serializeBot(project, bot, actor, facts));
}

/** One Bot and its access facts; `bot_not_found` when the caller may neither use nor configure it. */
async function visibleAgentBot(project: ProjectRow, actor: BotActor, botId: string): Promise<{ bot: BotAgent; facts: BotAccessFactSet }> {
  const roster = await loadBotRoster(project);
  const bot = roster.bots.find((entry) => entry.slug === botId);
  if (!bot) throw botNotFound();
  const facts = await loadBotAccessFacts(project, actor, { ...roster, bots: [bot] });
  if (!botVisible(accessOf(bot, actor, facts))) throw botNotFound();
  return { bot, facts };
}

export async function getAgentBot(project: ProjectRow, actor: BotActor, botId: string): Promise<Bot> {
  const { bot, facts } = await visibleAgentBot(project, actor, botId);
  return serializeBot(project, bot, actor, await loadBotDisplayFacts(project, actor, facts));
}

/**
 * The slugs a new Bot of `userId` may not take, and the creates of earlier
 * requests that stopped part way. One query each (the grant map is memoized).
 *
 * Taken: every slug a removed agent may have left state under: an
 * `agent_profiles` row, an `agent_chats` row (chat history, and the
 * `/Agents/<slug>` folder goes with the slug) or an IAM grant on object
 * `agent`. A new Bot never takes one: it would inherit that state.
 *
 * A pending create is a reservation (`reserveBotProfile`): a profile in the
 * create-time shape (capabilities `[]`, Drive on) that names its creator as
 * owner, and that no chat and no grant names. A finished Team Bot has no
 * owner, and an agent made outside Bots has no owner, so neither is ever a
 * pending create. The creator's own pending creates are free slugs for that
 * creator: a retry of a create that failed before its config write gets the
 * same slug. `pendingCreate(slug)` also finds one whose agent block was
 * written (a create that failed after its config write), for the resume.
 */
async function agentSlugState(projectId: string, userId: string): Promise<{ taken: Set<string>; pendingCreate: (slug: string) => boolean }> {
  const [profiles, chats, grants] = await Promise.all([
    db
      .select({ name: agentProfiles.agentName, ownerUserId: agentProfiles.ownerUserId, driveEnabled: agentProfiles.driveEnabled, capabilities: agentProfiles.capabilities })
      .from(agentProfiles)
      .where(eq(agentProfiles.projectId, projectId)),
    db.selectDistinct({ name: agentChats.agentName }).from(agentChats).where(eq(agentChats.projectId, projectId)),
    loadAgentGrants(projectId),
  ]);
  const chatNames = new Set(chats.map((row) => row.name));
  const mine = new Set(
    profiles
      .filter(
        (row) =>
          row.ownerUserId === userId && row.driveEnabled && Array.isArray(row.capabilities) && row.capabilities.length === 0 && !chatNames.has(row.name) && !grants.has(row.name),
      )
      .map((row) => row.name),
  );
  const profileNames = profiles.filter((row) => !mine.has(row.name)).map((row) => row.name);
  return {
    taken: new Set([...profileNames, ...chatNames, ...grants.keys()].map((name) => name.toLowerCase())),
    pendingCreate: (slug) => mine.has(slug),
  };
}

/** Another create holds the profile of this slug: nothing of this request was written. */
function createRaced(): never {
  throw new AgentBotError(409, 'bot_exists', 'Another agent was created with this name at the same time. Try again.');
}

/** The Drive listing failed: never pick a slug blind (the folder it names may hold another agent's files). */
function driveUnread(): never {
  throw new AgentBotPassthroughError(503, { error: 'The workspace Drive could not be read. Try again.', code: 'drive_read' });
}

/**
 * Create a Bot: a new primary agent. Personal (`private`, the default): any
 * member; the agent is granted to the creator only. Team (`workspace`): needs
 * `project.agent.write`; the agent is granted to the whole workspace.
 */
export async function createAgentBot(project: ProjectRow, actor: BotActor, input: BotCreateInput): Promise<Bot> {
  if (actor.sessionBound) throw botForbidden('A session credential cannot create an agent.');
  const visibility = input.visibility ?? 'private';
  if (visibility === 'workspace' && !actor.mayWriteAgents) throw botForbidden('Only a person who may edit agents creates a Team agent.');
  const roster = await loadBotRoster(project);
  // An unknown roster could hide the agent this slug names: never pick a slug, or touch a profile, blind.
  if (roster.readFailed) throw new AgentBotPassthroughError(503, { error: 'The workspace config could not be read. Try again.', code: 'manifest_read' });
  const ownerUserId = visibility === 'private' ? actor.userId : null;
  const [state, folders] = await Promise.all([agentSlugState(project.projectId, actor.userId), agentFolderNamesOnDrive(project.projectId).catch(driveUnread)]);
  const instructions = input.instructions?.trim() ? input.instructions : DEFAULT_INSTRUCTIONS;
  // A create of this name by this creator that wrote its agent block and then failed (no grant yet): finish that one, no second slug.
  const resumed = roster.bots.find((bot) => !bot.builtin && bot.title === input.name.trim() && state.pendingCreate(bot.slug))?.slug ?? null;
  // An `/Agents/<slug>` folder a removed agent left on the Drive: a new Bot never mounts another agent's files.
  const slug = resumed ?? botSlugFor(input.agent_name?.trim() || input.name, new Set([...roster.agentKeys, ...state.taken, ...folders]));
  // The reservation (owner, restrictive capability list) exists before the agent or its grant does: the agent never
  // runs, even for a moment, with every workspace capability, and never exists without an owner.
  // No reservation: another create holds this slug (a stale roster), so this request writes nothing.
  if (!(await reserveBotProfile(project.projectId, slug, actor.userId))) createRaced();
  if (!resumed) {
    await writeBotBlock({
      project,
      actor: actor.iam,
      slug,
      create: true,
      block: { title: input.name.trim(), description: input.description ?? '', prompt: instructions, model: input.model ?? undefined, color: input.color ?? undefined },
    });
  }
  // The grant makes the Bot complete; a failure before it leaves a pending create the next try resumes.
  const grant = { accountId: project.accountId, projectId: project.projectId, slug, grantedBy: actor.userId };
  if (visibility === 'workspace') await grantBotToWorkspace(grant);
  else await grantBotToPerson({ ...grant, userId: actor.userId });
  // Only this creator's reservation is finished: a Team Bot drops the creator as owner here.
  // The agent block and the grant exist, so the Bot is created even when the finish fails.
  // A failed finish means its profile was edited meanwhile (a capability switch): the edit is kept.
  if (!(await finishBotProfile(project.projectId, slug, ownerUserId, actor.userId)) && ownerUserId === null) {
    await releaseBotProfileOwner(project.projectId, slug, actor.userId);
  }
  try {
    return await getAgentBot(project, actor, slug);
  } catch (error) {
    // The config was written; a read that serves an older version answers the Bot as written.
    if (!(error instanceof AgentBotError) || error.code !== 'bot_not_found') throw error;
    const bot: BotAgent = {
      slug,
      name: input.name.trim(),
      title: input.name.trim(),
      description: input.description ?? '',
      color: input.color ?? null,
      model: input.model ?? null,
      enabled: true,
      builtin: false,
      inlinePrompt: instructions,
      promptFile: null,
    };
    const facts = await loadBotFacts(project, actor, { ...roster, bots: [bot] });
    facts.mayRun.add(slug);
    facts.grants.set(slug, visibility === 'workspace' ? [{ principalType: 'project', principalId: project.projectId }] : [{ principalType: 'user', principalId: actor.userId }]);
    facts.profiles.set(slug, { ownerUserId: visibility === 'private' ? actor.userId : null, driveEnabled: true, capabilities: [], createdAt: new Date(), updatedAt: new Date() });
    facts.prompts.set(slug, instructions);
    return serializeBot(project, bot, actor, facts);
  }
}

/** Change a Bot. Needs `configure`. My Kortix takes only `capabilities`. */
export async function updateAgentBot(project: ProjectRow, actor: BotActor, botId: string, input: BotUpdateInput): Promise<Bot> {
  const { bot, facts } = await visibleAgentBot(project, actor, botId);
  const profile = profileOf(facts.profiles, bot.slug);
  // Every check runs before the first write.
  if (!accessOf(bot, actor, facts).configure) throw botForbidden('Only the agent owner or a person who may edit agents changes it.');
  if (bot.builtin) {
    const refused = builtinBotRefusedKey(input as Record<string, unknown>);
    if (refused) throw botForbidden(`My Kortix is built in: "${refused}" cannot be changed.`);
  }
  if (input.blocked_connectors && input.blocked_connectors.length > 0) {
    throw botInvalid("Change the agent's connectors in its settings, under Connections.");
  }
  const visibilityChange = input.visibility !== undefined && input.visibility !== botVisibilityOf(facts.grants.get(bot.slug)) ? input.visibility : null;
  if (visibilityChange === 'workspace' && !actor.mayWriteAgents) throw botForbidden('Only a person who may edit agents makes an agent a Team agent.');
  const block = {
    title: input.name,
    description: input.description,
    prompt: await instructionsToWrite(project, actor, facts.roster, bot, input.instructions),
    model: input.model,
    color: input.color,
  };
  if (Object.values(block).some((value) => value !== undefined)) {
    await writeBotBlock({ project, actor: actor.iam, slug: bot.slug, create: false, block });
  }
  if (visibilityChange) {
    const ownerUserId = profile.ownerUserId ?? actor.userId;
    await setBotVisibility({
      accountId: project.accountId,
      projectId: project.projectId,
      slug: bot.slug,
      visibility: visibilityChange,
      ownerUserId,
      grantedBy: actor.userId,
    });
    // A Personal Bot always has an owner: the person its grant names.
    if (visibilityChange === 'private') await setAgentProfileOwnerIfNone(project.projectId, bot.slug, ownerUserId);
  }
  const capabilities = input.capabilities === undefined ? undefined : capabilityListToStore(project.metadata, input.capabilities, profile.capabilities);
  await upsertAgentProfileSwitches(project.projectId, bot.slug, { driveEnabled: input.drive_enabled, capabilities });
  const driveSwitched = input.drive_enabled !== undefined && input.drive_enabled !== profile.driveEnabled;
  // Made Personal: the people who lost the workspace grant lose the folder in their running sessions too.
  if (driveSwitched || visibilityChange === 'private') {
    // Running sessions attach or detach /drives/agent now; a failure never fails the update.
    await onAgentDriveSwitch(project.projectId, bot.slug).catch(() => 0);
  }
  return getAgentBot(project, actor, bot.slug);
}

/**
 * The prompt an update writes. A prompt file that cannot be read now, or that
 * the caller's file scope hides, was served as a blank stand-in (`instructions_unavailable: true`), so no write of it is
 * taken: `409 bot_prompt_unreadable`, nothing written, the file kept. Any other
 * value is written.
 */
async function instructionsToWrite(project: ProjectRow, actor: BotActor, roster: BotRoster, bot: BotAgent, instructions: string | undefined): Promise<string | undefined> {
  if (instructions === undefined || !bot.promptFile) return instructions;
  // A file outside the caller's file scope reads as unknown too: it was never served, so it is never overwritten.
  const current = (await botPrompts(project, roster.manifest, [bot], botPromptScope(project, actor.iam, roster.manifest))).get(bot.slug);
  if (current === null) {
    throw new AgentBotError(409, 'bot_prompt_unreadable', "The agent's instructions could not be read, so they were not changed. Try again.");
  }
  return instructions;
}

/**
 * The slugs of the Bots the caller may use now (the rule of `listAllAgentBotRuns`): a Bot whose
 * grant was taken away, or that left the roster, lists no task.
 */
export async function usableAgentBotSlugs(project: ProjectRow, actor: BotActor): Promise<Set<string>> {
  const roster = await loadBotRoster(project);
  const facts = await loadBotAccessFacts(project, actor, roster);
  return new Set(roster.bots.filter((bot) => accessOf(bot, actor, facts).use).map((bot) => bot.slug));
}

/** The caller's chat with a Bot, its session created or replaced as needed (chat.ts). */
export async function openAgentBotChat(project: ProjectRow, actor: BotActor, botId: string, deps: AgentChatDeps = {}): Promise<BotChat> {
  // The chat is a person's root session: a session credential never opens it (it would drop the caller's agent scope).
  if (actor.sessionBound) throw botForbidden("A session credential cannot open a person's chat with an agent.");
  const { bot, facts } = await visibleAgentBot(project, actor, botId);
  if (!accessOf(bot, actor, facts).use) throw botForbidden(bot.enabled ? 'You may not use this agent.' : 'This agent is archived.');
  const stamp = await agentChatStamp(project, facts.roster.manifest, bot, profileOf(facts.profiles, bot.slug));
  return ensureAgentChat(project, actor.userId, { slug: bot.slug, name: bot.name, version: stamp.version }, deps);
}

/** The runs of `rows` whose session the caller may open. */
async function visibleRuns<T extends { sessionId: string }>(actor: BotActor, rows: readonly T[]): Promise<T[]> {
  const visible = await visibleSessionsOf(actor, rows.map((row) => row.sessionId));
  return rows.filter((row) => visible.has(row.sessionId));
}

/**
 * The child runs of the caller's chat with a Bot, newest first. Only while
 * the caller may use the Bot, and only the runs whose session the caller may
 * open: a Bot the caller may only configure lists no run.
 */
export async function listAgentBotRuns(project: ProjectRow, actor: BotActor, botId: string): Promise<BotRun[]> {
  const { bot, facts } = await visibleAgentBot(project, actor, botId);
  if (!accessOf(bot, actor, facts).use) return [];
  const [chat] = await db
    .select({ chatId: agentChats.chatId })
    .from(agentChats)
    .where(and(eq(agentChats.projectId, project.projectId), eq(agentChats.agentName, bot.slug), eq(agentChats.userId, actor.userId)))
    .limit(1);
  if (!chat) return [];
  return (await visibleRuns(actor, await loadChildRuns([chat.chatId], { recentOnly: false }))).map((row) => serializeAgentChatRun(row, bot.slug));
}

/**
 * The child runs of every chat of the caller in the workspace, last 30 days,
 * newest first, at most 200. Only the chats of Bots the caller may use now
 * (the rule of `listAgentBotRuns`), and only the runs whose session the
 * caller may open: a Bot whose grant was taken away, or that left the roster,
 * lists no run.
 */
export async function listAllAgentBotRuns(project: ProjectRow, actor: BotActor): Promise<BotRun[]> {
  const [chats, roster] = await Promise.all([loadChats(project.projectId, actor.userId), loadBotRoster(project)]);
  if (chats.size === 0) return [];
  const facts = await loadBotAccessFacts(project, actor, roster);
  const usable = new Set(roster.bots.filter((bot) => accessOf(bot, actor, facts).use).map((bot) => bot.slug));
  const slugOf = new Map([...chats.values()].filter((chat) => usable.has(chat.agentName)).map((chat) => [chat.chatId, chat.agentName]));
  if (slugOf.size === 0) return [];
  const rows = await visibleRuns(actor, await loadChildRuns([...slugOf.keys()], { recentOnly: true }));
  return rows.map((row) => serializeAgentChatRun(row, slugOf.get(row.chatId) ?? ''));
}

/** Mark the caller's chat with a Bot read now. No chat yet: nothing to mark, no row created. */
export async function markAgentBotRead(project: ProjectRow, actor: BotActor, botId: string): Promise<void> {
  const { bot } = await visibleAgentBot(project, actor, botId);
  await db
    .update(agentChats)
    .set({ lastReadAt: new Date() })
    .where(and(eq(agentChats.projectId, project.projectId), eq(agentChats.agentName, bot.slug), eq(agentChats.userId, actor.userId)));
}

/**
 * The caller's DM with a Bot, one page (`GET …/bots/:botId/messages`), oldest first. A person only: a
 * session credential reads its chat through its own session (`GET …/sessions/:id/chat-messages`).
 * `404 bot_not_found` when the caller may not use the Bot or has no chat with it.
 */
export async function listAgentBotMessages(project: ProjectRow, actor: BotActor, botId: string, query: BotMessagesQuery): Promise<BotMessagesResponse> {
  if (actor.sessionBound) throw botForbidden("A session credential reads its own chat's messages through its session.");
  const { bot, facts } = await visibleAgentBot(project, actor, botId);
  if (!accessOf(bot, actor, facts).use) throw botNotFound();
  const [chat] = await db
    .select({ chatId: agentChats.chatId })
    .from(agentChats)
    .where(and(eq(agentChats.projectId, project.projectId), eq(agentChats.agentName, bot.slug), eq(agentChats.userId, actor.userId)))
    .limit(1);
  if (!chat) throw botNotFound();
  return listChatMessages(chat.chatId, query);
}

/**
 * Replace a Bot task's plan. Only the task's own session writes it, with its
 * own token: 403 `bot_forbidden` for any other caller, 404 `bot_not_found`
 * when the session is no child run of a Bot chat in this workspace.
 */
export async function setAgentBotRunPlan(project: ProjectRow, actor: BotActor, sessionId: string, steps: BotRunStep[]): Promise<BotRun> {
  if (actor.sessionId !== sessionId) throw botForbidden("Only the task's own session writes its plan.");
  const updated = await setAgentChatRunPlan(project.projectId, sessionId, steps);
  if (!updated) throw new AgentBotError(404, 'bot_not_found', 'This session is not a task of an agent.');
  return serializeAgentChatRun(updated.run, updated.agentName);
}
