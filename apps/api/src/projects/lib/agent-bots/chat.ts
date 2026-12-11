/**
 * A person's one-to-one chat with a Bot (v1, flag `kortix_bot`): one
 * `agent_chats` row per (workspace, agent, person) and the one session it
 * continues (`current_session_id`, `generation`). The v0 mechanics
 * (`lib/bots/service.ts` `ensureBotChat`), keyed on the agent and the person:
 *
 * - The first open creates the session, as the caller, with the agent.
 * - A later open returns the same session while it can continue.
 *   `decideBotChatRotation` replaces a session that is gone, failed, runs an
 *   old identity (its `kortix.bot.version` stamp differs; a session with no
 *   stamp is kept and takes the current stamp), or whose log no
 *   longer restores with its model view (`sessionLogRestoreKeepsModelView`).
 *   A session that holds a live turn finishes it first.
 * - The create is keyed `agent-chat:<chat_id>:<generation>` (a new attempt's
 *   key after a failed create, chat-key.ts) and the switch is a
 *   compare-and-set on `generation`, so concurrent opens make one session.
 * - A rotation queues ONE hidden pointer note into the new session (the
 *   earlier session ids and the command that reads them; no copy of the
 *   conversation, no model call) in the same transaction as the generation
 *   switch, so no open sees the new session without its note. It stops the
 *   replaced session's box unless it holds a live turn. A note whose delivery
 *   failed for good is queued again on a later open (`repairAgentChatPointer`).
 */
import type { BotChat } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { projectSessions, sessionColleagueAccess, sessionLifecycleCommands, sessionPendingPermissions, sessionPendingQuestions } from '@kortix/db';
import { agentChatRuns, agentChats } from '@kortix/db/schema';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { logger } from '../../../lib/logger';
import { trackDetached } from '../../../shared/drain';
import { db } from '../../../shared/db';
import { buildContinueSessionCommandValues, createSession, drainSessionLifecycleQueue, stopSession } from '../../session-lifecycle';
import { sessionHoldsLiveTurn } from '../../session-lifecycle/inbox-admission';
import { sessionLogRestoreKeepsModelView } from '../../session-log-restore';
import { BOT_SESSION_SOURCE } from '../bots/keys';
import { decideBotChatRotation, type BotChatRotation } from '../bots/rotation';
import type { ProjectRow } from '../serializers';
import { moveActiveSessionReminders } from '../session-reminders';
import { loadSessionRuntimeContext } from '../session-runtime-context';
import { sessionIsTombstoned } from '../session-visibility';
import { agentChatCreateKey } from './chat-key';
import { agentChatPointerNote } from './chat-note';
import { AGENT_CHAT_VERSION_CONTEXT_KEY } from './session-hooks';
import { AgentBotPassthroughError, loggedError } from './types';

type ChatRow = typeof agentChats.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

/** The `metadata` key on a chat session that records its pointer note was queued once. */
export const AGENT_CHAT_POINTER_QUEUED_KEY = 'agent_chat_pointer_queued_at';
/** A chat session older than this that has no pointer note is not given one (a removed queue row is not a lost note). */
const POINTER_REPAIR_MAX_AGE_MS = 24 * 60 * 60_000;
/** How many times a pointer note whose delivery failed for good is queued again. */
export const POINTER_MAX_RETRIES = 3;

/** The queue key of the pointer note into `toSessionId`; `attempt` > 0 for a repair after a failed delivery. */
export function agentChatPointerKey(toSessionId: string, attempt = 0): string {
  return attempt === 0 ? `agent-chat-pointer:${toSessionId}` : `agent-chat-pointer:${toSessionId}:retry-${attempt}`;
}

/** Every key the pointer note into `toSessionId` can have, first attempt first. */
function agentChatPointerKeys(toSessionId: string): string[] {
  return Array.from({ length: POINTER_MAX_RETRIES + 1 }, (_, attempt) => agentChatPointerKey(toSessionId, attempt));
}

/**
 * What a later open does about the pointer note of a session (pure):
 * `queued` statuses of its queue rows (any order), `marked` its metadata
 * marker. A row that is waiting, running or delivered is enough. All rows
 * failed for good: queue the next attempt, up to {@link POINTER_MAX_RETRIES}.
 * No row: the marker means a row that was pruned; no marker means none was
 * ever written.
 */
export function pointerRepairAction(statuses: readonly string[], marked: boolean): { repair: false } | { repair: true; attempt: number } {
  const terminal = new Set(['failed', 'dead_lettered']);
  if (statuses.some((status) => !terminal.has(status))) return { repair: false };
  if (statuses.length === 0) return marked ? { repair: false } : { repair: true, attempt: 0 };
  return statuses.length > POINTER_MAX_RETRIES ? { repair: false } : { repair: true, attempt: statuses.length };
}

const warn = (what: string, chatId: string, sessionId: string | null) => (error: unknown) => {
  logger.warn(`[agent-bots] ${what}`, { chat_id: chatId, session_id: sessionId, error: loggedError(error) });
};

/** The caller's chat row with agent `agentName`, created on first use. */
export async function upsertAgentChat(projectId: string, agentName: string, userId: string): Promise<ChatRow> {
  await db.insert(agentChats).values({ projectId, agentName, userId }).onConflictDoNothing({ target: [agentChats.projectId, agentChats.agentName, agentChats.userId] });
  const [row] = await db
    .select()
    .from(agentChats)
    .where(and(eq(agentChats.projectId, projectId), eq(agentChats.agentName, agentName), eq(agentChats.userId, userId)))
    .limit(1);
  if (!row) throw new Error('agent chat row missing after upsert');
  return row;
}

async function loadChat(chatId: string): Promise<ChatRow | null> {
  const [row] = await db.select().from(agentChats).where(eq(agentChats.chatId, chatId)).limit(1);
  return row ?? null;
}

/** Whether the chat's session can take another message: it exists in the project, is not failed and not deleted. */
async function sessionContinues(projectId: string, sessionId: string | null): Promise<'continues' | 'failed' | 'gone'> {
  if (!sessionId) return 'gone';
  const [row] = await db
    .select({ status: projectSessions.status, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(and(eq(projectSessions.sessionId, sessionId), eq(projectSessions.projectId, projectId)))
    .limit(1);
  if (!row || sessionIsTombstoned(row)) return 'gone';
  return row.status === 'failed' ? 'failed' : 'continues';
}

/** The chat as the API answers it. `previous_session_ids`: the chat's older sessions, newest first (`earlierChatSessions`). */
export async function serializeAgentChat(chat: ChatRow): Promise<BotChat> {
  const current = chat.currentSessionId ?? '';
  return {
    bot_id: chat.agentName,
    session_id: current,
    generation: Math.max(1, chat.generation),
    previous_session_ids: await earlierChatSessions(db, chat.chatId, current),
    member_count: 1,
  };
}

/** An open ask younger than this holds the chat's session; an older one no longer delays a rotation. */
const OPEN_ASK_HOLD_MS = 24 * 60 * 60_000;

/**
 * Whether `sessionId` (or a task it surfaces) waits on the person: an open
 * question, permission or access ask asked in the last 24 h.
 */
export async function sessionHoldsOpenAsk(sessionId: string): Promise<boolean> {
  const since = new Date(Date.now() - OPEN_ASK_HOLD_MS).toISOString();
  const rows = await db.execute<{ held: boolean }>(sql`
    select exists (
      select 1 from ${sessionPendingQuestions}
       where (${sessionPendingQuestions.sessionId} = ${sessionId} or ${sessionPendingQuestions.surfaceSessionId} = ${sessionId})
         and ${sessionPendingQuestions.answeredAt} is null and ${sessionPendingQuestions.askedAt} >= ${since}
      union all
      select 1 from ${sessionPendingPermissions}
       where (${sessionPendingPermissions.sessionId} = ${sessionId} or ${sessionPendingPermissions.surfaceSessionId} = ${sessionId})
         and ${sessionPendingPermissions.decidedAt} is null and ${sessionPendingPermissions.askedAt} >= ${since}
      union all
      select 1 from ${sessionColleagueAccess}
       where (${sessionColleagueAccess.sessionId} = ${sessionId} or ${sessionColleagueAccess.surfaceSessionId} = ${sessionId})
         and ${sessionColleagueAccess.decidedAt} is null and ${sessionColleagueAccess.askedAt} >= ${since}
    ) as held
  `);
  return [...rows][0]?.held === true;
}

/** Facts `ensureAgentChat` needs about the Bot; the service resolves them. */
export interface AgentChatBot {
  slug: string;
  name: string;
  /** `agentChatVersion` of the Bot now (chat-note.ts); null when unknown (a prompt file not read): the session is kept. */
  version: string | null;
}

/** Injected in tests; production passes none. */
export interface AgentChatDeps {
  createSession?: typeof createSession;
  stopSession?: typeof stopSession;
  holdsLiveTurn?: typeof sessionHoldsLiveTurn;
}

/**
 * The caller's chat with `bot`, its session created or replaced as needed.
 * The service checked that the caller may use the Bot. Throws
 * {@link AgentBotPassthroughError} with the create's own status and body when
 * the session could not be created.
 */
export async function ensureAgentChat(project: ProjectRow, userId: string, bot: AgentChatBot, deps: AgentChatDeps = {}): Promise<BotChat> {
  const chat = await upsertAgentChat(project.projectId, bot.slug, userId);
  const current = chat.currentSessionId;
  const session = await sessionContinues(project.projectId, current);
  // An unknown version is no evidence of a change: a failed prompt read never replaces the session.
  // Neither is a session with no stamp (created while the prompt could not be read): only a different stamp is.
  const stamp =
    session === 'continues' && current && bot.version !== null ? (await loadSessionRuntimeContext(current))?.[AGENT_CHAT_VERSION_CONTEXT_KEY] : undefined;
  const promptCurrent = stamp === undefined || stamp === null || stamp === bot.version;
  const restoreFits =
    session === 'continues' && promptCurrent && current ? await db.transaction((tx) => sessionLogRestoreKeepsModelView(tx, current)) : true;
  // A reply still being written finishes in this session first.
  // So does an open question or approval: a replaced session could no longer answer it in the chat.
  const busy =
    session === 'continues' && current && !(promptCurrent && restoreFits)
      ? (await (deps.holdsLiveTurn ?? sessionHoldsLiveTurn)(current).catch(() => false)) ||
        (await sessionHoldsOpenAsk(current).catch(() => false))
      : false;
  const decision = decideBotChatRotation({ session, promptCurrent, restoreFits, busy });
  if (!decision.rotate && current) {
    // A kept session with no stamp takes the current one, so a later prompt or model edit rotates it.
    if (session === 'continues' && bot.version !== null && (stamp === undefined || stamp === null)) await stampAgentChatVersion(current, bot.version);
    await repairAgentChatPointer(project, chat, current);
    return serializeAgentChat(chat);
  }
  return rotateAgentChat(project, userId, bot, chat, decision, deps);
}

/**
 * Write `version` as the session's `kortix.bot.version` stamp, the same
 * runtime_context row session create writes. Other keys are kept; a stamp
 * written meanwhile is not replaced. Best effort: a failed write keeps the open.
 */
async function stampAgentChatVersion(sessionId: string, version: string): Promise<void> {
  const added = JSON.stringify({ [AGENT_CHAT_VERSION_CONTEXT_KEY]: version });
  try {
    await db.execute(sql`
      INSERT INTO kortix.project_session_runtime_contexts AS ctx (session_id, context, byte_size)
      VALUES (${sessionId}, ${added}::jsonb, ${new TextEncoder().encode(added).byteLength})
      ON CONFLICT (session_id) DO UPDATE
        SET context = ctx.context || excluded.context,
            byte_size = octet_length((ctx.context || excluded.context)::text),
            updated_at = now()
        WHERE ctx.context ->> ${AGENT_CHAT_VERSION_CONTEXT_KEY} IS NULL
    `);
  } catch (error) {
    logger.warn('[agent-bots] chat version stamp not written', { session_id: sessionId, error: loggedError(error) });
  }
}

/** Create the chat's next session and move the chat onto it (compare-and-set on the generation). */
async function rotateAgentChat(
  project: ProjectRow,
  userId: string,
  bot: AgentChatBot,
  chat: ChatRow,
  decision: BotChatRotation,
  deps: AgentChatDeps,
): Promise<BotChat> {
  const current = chat.currentSessionId;
  const previousGeneration = chat.generation;
  const generation = previousGeneration + 1;
  const result = await (deps.createSession ?? createSession)({
    source: BOT_SESSION_SOURCE,
    project,
    userId,
    requestingPrincipalType: 'human',
    // `space_id: null`: the chat is filed in no channel.
    body: { agent_name: bot.slug, space_id: null },
    metadata: { name: bot.name },
    // The `agent_chats` id: session create gives the session the chat note and records its `chat` run.
    botChatId: chat.chatId,
    visibility: 'private',
    inSession: false,
    callerSessionId: null,
    idempotencyKey: await agentChatCreateKey(project.projectId, chat.chatId, generation),
  });
  const sessionId = result.row?.sessionId ?? result.sessionId ?? null;
  if (result.error || !sessionId) {
    throw new AgentBotPassthroughError(result.error?.status ?? 503, result.error?.body ?? { error: 'The agent chat session was not created.' });
  }
  const now = new Date();
  const switched = db.transaction(async (tx) => {
    const [row] = await tx
      .update(agentChats)
      .set({ currentSessionId: sessionId, generation, updatedAt: now })
      .where(and(eq(agentChats.chatId, chat.chatId), eq(agentChats.generation, previousGeneration)))
      .returning();
    if (!row) return null;
    if (current && current !== sessionId) {
      await tx
        .update(agentChatRuns)
        .set({ status: decision.rotate && decision.reason === 'failed' ? 'failed' : 'done', finishedAt: now })
        .where(and(eq(agentChatRuns.sessionId, current), eq(agentChatRuns.status, 'running')));
      // The chat's reminders follow it to the new session, with their schedule (`moveActiveSessionReminders`).
      // In a savepoint: a failed move never rolls back the switch; the reminders then stay on the old session.
      await tx
        .transaction((savepoint) => moveActiveSessionReminders(project.projectId, current, sessionId, now, savepoint))
        .catch(warn('reminders not moved at rotation', chat.chatId, sessionId));
    }
    // Session create recorded the run; written again in case that best-effort insert failed.
    await tx
      .insert(agentChatRuns)
      .values({ chatId: chat.chatId, sessionId, trigger: 'chat', requestedByUserId: userId, title: `Chat with ${bot.name}`.slice(0, 200) })
      .onConflictDoNothing({ target: agentChatRuns.sessionId });
    // The pointer note commits with the switch: an open never sees the new session without it. In a savepoint:
    // a failed note never rolls back the switch to a session already created; the next open queues it again
    // (`repairAgentChatPointer`, no marker written).
    const pointer =
      current && current !== sessionId && decision.rotate
        ? await tx
            .transaction((savepoint) => insertAgentChatPointer(savepoint, project, chat.chatId, sessionId, userId, 0))
            .catch((error: unknown) => {
              warn('pointer note not queued at rotation', chat.chatId, sessionId)(error);
              return null;
            })
        : null;
    return { row, pointer };
  });
  // The switch failed after the create: the session is left as it is. A concurrent open with the same create key
  // can adopt it, and the next open reuses that key (the generation did not move), so it adopts it then.
  const moved = await switched;
  const latest = moved?.row ?? (await loadChat(chat.chatId)) ?? chat;
  // Lost the compare-and-set with a session of its own (a different create key): that session is not the chat.
  if (!moved && latest.currentSessionId !== sessionId) {
    await settleLostAgentChatCreate({ project, chatId: chat.chatId, sessionId, userId }, deps);
  }
  if (moved?.pointer) drainSessionLifecycleQueue({ idempotencyKey: moved.pointer, burst: false }).catch(() => {});
  if (moved && current && current !== sessionId && decision.rotate && decision.reason !== 'gone') {
    trackDetached(stopReplacedAgentChatSession({ project, chatId: chat.chatId, sessionId: current, userId }, deps));
  }
  return serializeAgentChat(latest);
}

/**
 * The chat's earlier sessions, newest first (at most `BOT_LIMITS.previous_sessions_max`), all but `current`.
 * A session the chat left has a settled run (the switch settles it). A run still `running` that is not current
 * is staged: created, but its switch did not commit. It waits for adoption and is no earlier chat.
 */
async function earlierChatSessions(executor: Executor, chatId: string, current: string): Promise<string[]> {
  const rows = await executor
    .select({ sessionId: agentChatRuns.sessionId })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.chatId, chatId), eq(agentChatRuns.trigger, 'chat'), ne(agentChatRuns.sessionId, current), ne(agentChatRuns.status, 'running')))
    .orderBy(desc(agentChatRuns.createdAt))
    .limit(BOT_LIMITS.previous_sessions_max);
  return rows.map((row) => row.sessionId);
}

/**
 * Write the pointer note into `toSessionId` (hidden, `noReply`) as a queue row
 * keyed {@link agentChatPointerKey}, so two writers queue one, and mark the
 * session's metadata. Runs in the caller's transaction. Returns the key, or
 * null when the chat has no earlier session (no note).
 */
async function insertAgentChatPointer(tx: Tx, project: ProjectRow, chatId: string, toSessionId: string, userId: string, attempt: number): Promise<string | null> {
  const previous = await earlierChatSessions(tx, chatId, toSessionId);
  if (previous.length === 0) return null;
  const idempotencyKey = agentChatPointerKey(toSessionId, attempt);
  await tx
    .insert(sessionLifecycleCommands)
    .values(
      buildContinueSessionCommandValues({
        source: BOT_SESSION_SOURCE,
        projectId: project.projectId,
        accountId: project.accountId,
        actorUserId: userId,
        sessionId: toSessionId,
        text: agentChatPointerNote(previous),
        noReply: true,
        idempotencyKey,
      }),
    )
    .onConflictDoNothing({ target: sessionLifecycleCommands.idempotencyKey });
  await tx
    .update(projectSessions)
    .set({ metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || jsonb_build_object(${AGENT_CHAT_POINTER_QUEUED_KEY}::text, now())` })
    .where(eq(projectSessions.sessionId, toSessionId));
  return idempotencyKey;
}

/**
 * On an open that keeps the session (`generation > 1`, session at most 24 h
 * old), queue the pointer note again when it was never written (a rotation by
 * an older build) or every attempt failed for good (`pointerRepairAction`).
 * Never throws.
 */
async function repairAgentChatPointer(project: ProjectRow, chat: ChatRow, current: string): Promise<void> {
  if (chat.generation <= 1) return;
  try {
    const [rows, [session], [run]] = await Promise.all([
      db
        .select({ status: sessionLifecycleCommands.status })
        .from(sessionLifecycleCommands)
        .where(inArray(sessionLifecycleCommands.idempotencyKey, agentChatPointerKeys(current))),
      db
        .select({ queued: sql<boolean>`(${projectSessions.metadata} ? ${AGENT_CHAT_POINTER_QUEUED_KEY})` })
        .from(projectSessions)
        .where(eq(projectSessions.sessionId, current))
        .limit(1),
      db.select({ createdAt: agentChatRuns.createdAt }).from(agentChatRuns).where(eq(agentChatRuns.sessionId, current)).limit(1),
    ]);
    const action = pointerRepairAction(
      rows.map((row) => row.status),
      session?.queued === true,
    );
    if (!action.repair) return;
    const age = run ? Date.now() - run.createdAt.getTime() : Infinity;
    if (age > POINTER_REPAIR_MAX_AGE_MS) return;
    const key = await db.transaction((tx) => insertAgentChatPointer(tx, project, chat.chatId, current, chat.userId, action.attempt));
    if (key) drainSessionLifecycleQueue({ idempotencyKey: key, burst: false }).catch(() => {});
  } catch (error) {
    warn('pointer note not repaired', chat.chatId, current)(error);
  }
}

/**
 * Stop the replaced session's box, so a rotation does not leave one running:
 * the normal stop (disk kept, log readable). A session that holds a live
 * turn, or whose turn state cannot be read, keeps running; the idle reaper
 * stops it later. Never throws.
 */
async function stopReplacedAgentChatSession(
  input: { project: ProjectRow; chatId: string; sessionId: string; userId: string },
  deps: AgentChatDeps,
): Promise<'stopped' | 'busy' | 'failed'> {
  const busy = await (deps.holdsLiveTurn ?? sessionHoldsLiveTurn)(input.sessionId).catch(() => true);
  if (busy) return 'busy';
  try {
    const result = await (deps.stopSession ?? stopSession)({
      projectId: input.project.projectId,
      accountId: input.project.accountId,
      sessionId: input.sessionId,
      userId: input.userId,
      stoppedBy: null,
    });
    return result.status < 300 ? 'stopped' : 'failed';
  } catch (error) {
    warn('replaced session not stopped', input.chatId, input.sessionId)(error);
    return 'failed';
  }
}

/**
 * A create that lost the generation compare-and-set made a session that never
 * became the chat. Its `running` chat run is removed (so it never lists as an
 * earlier session) and its box stops in the background. Only a run that is
 * still `running` and whose session is no chat's current one is removed.
 * Never throws.
 */
export async function settleLostAgentChatCreate(
  input: { project: ProjectRow; chatId: string; sessionId: string; userId: string },
  deps: AgentChatDeps = {},
): Promise<{ stop: Promise<'stopped' | 'failed' | 'skipped'> }> {
  const { project, chatId, sessionId } = input;
  const removed = await db
    .delete(agentChatRuns)
    .where(
      and(
        eq(agentChatRuns.sessionId, sessionId),
        eq(agentChatRuns.chatId, chatId),
        eq(agentChatRuns.trigger, 'chat'),
        eq(agentChatRuns.status, 'running'),
        sql`not exists (select 1 from ${agentChats} where ${agentChats.currentSessionId} = ${sessionId})`,
      ),
    )
    .returning({ sessionId: agentChatRuns.sessionId })
    .catch((error: unknown) => {
      warn('lost chat create not settled', chatId, sessionId)(error);
      return null;
    });
  if (removed && removed.length === 0) return { stop: Promise.resolve('skipped' as const) };
  const stop = (deps.stopSession ?? stopSession)({ projectId: project.projectId, accountId: project.accountId, sessionId, userId: input.userId, stoppedBy: null })
    .then((result) => (result.status < 300 ? ('stopped' as const) : ('failed' as const)))
    .catch((error: unknown) => {
      warn('lost chat session not stopped', chatId, sessionId)(error);
      return 'failed' as const;
    });
  trackDetached(stop);
  return { stop };
}
