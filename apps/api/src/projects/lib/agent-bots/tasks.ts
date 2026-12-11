import { createHash } from 'node:crypto';
/**
 * Bot tasks (v1, flag `kortix_bot`): one unit of Bot work a person sees,
 * opens, replies to and closes. One `agent_chat_tasks` row per task, in one
 * person's chat with one Bot (`agent_chats`); private to that person, also on
 * a Team Bot. The row holds the intent and the person's decisions (`state`);
 * the status shown is derived on every read (`deriveBotTaskStatus`) from the
 * task's run, the open asks of its session and its active reminders.
 *
 * - A person's task (`createAgentChatTask`, `origin: person`): a child session
 *   of the chat's current session, created with the key `taskSessionKey(chat_id, task_id)`,
 *   so a retried create makes one session. Session create records the child
 *   run and links it to the task (`recordAgentChatChildRun`, `botTaskId`), and
 *   applies the child cap of the chat session (`409 bot_task_limit`). The chat
 *   gets one hidden note that the task exists.
 * - A Bot's task (`origin: bot`): `recordAgentChatChildRun` writes it when the
 *   chat's current session starts a background child.
 * - Done and Archive switch off the task session's active reminders; a re-open turns them back on.
 *
 * Wire contract: @kortix/api-contract bots.ts (`BotTask`).
 */
import { BOT_TASK_LIMITS, type BotRunStep, type BotTask, type BotTaskCreateInput, type BotTaskDetail, type BotTaskListResponse, type BotTaskUpdateInput, type BotTaskView } from '@kortix/api-contract';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN } from '@kortix/shared';
import { sessionLifecycleCommands } from '@kortix/db';
import { agentChatRuns, agentChatTasks, agentChats } from '@kortix/db/schema';
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import type { Actor } from '../../../iam/actor';
import type { AnalyticsSource } from '../../../middleware/analytics-source';
import { logger } from '../../../lib/logger';
import { captureProductEvent } from '../../../shared/product-analytics';
import { db } from '../../../shared/db';
import { isUuid } from '../../../shared/validate';
import { buildContinueSessionCommandValues, createSession, drainSessionLifecycleQueue, stopSession } from '../../session-lifecycle';
import { sessionHoldsLiveTurn } from '../../session-lifecycle/inbox-admission';
import { trackDetached } from '../../../shared/drain';
import { BOT_SESSION_SOURCE } from '../bots/keys';
import { CHILD_SESSION_WINDOW_MS } from '../child-session-limit';
import type { ProjectRow } from '../serializers';
import { listOpenAsks } from '../session-asks';
import { disableActiveSessionReminders, listActiveRemindersOfSessions, rearmSessionReminders, serializeSessionReminder } from '../session-reminders';
import type { AgentChatDeps } from './chat';
import { agentChatOwnerOfSession } from './runs';
import { openAgentBotChat, usableAgentBotSlugs } from './service';
import { captureBotTaskEvent } from './task-events';
import { botTaskCounts, currentStepOf, deriveBotTaskStatus, taskSummaryOf } from './task-status';
import { AgentBotError, AgentBotPassthroughError, botForbidden, botInvalid, botTaskNotFound, type BotActor, loggedError } from './types';

type TaskRow = typeof agentChatTasks.$inferSelect;
type RunRow = typeof agentChatRuns.$inferSelect;
type ReminderRow = Awaited<ReturnType<typeof listActiveRemindersOfSessions>>[number];

/** A task with its run and the chat it belongs to. */
interface LoadedTask {
  task: TaskRow;
  run: RunRow | null;
  agentName: string;
  projectId: string;
}

/** The facts of the task sessions a status needs, read once per request. */
interface SessionFacts {
  /** Open ask ids by task session (its own asks and those of its running children). */
  asks: Map<string, string[]>;
  /** Active reminders by session, earliest next fire first. */
  reminders: Map<string, ReminderRow[]>;
}

/** Injected in tests; production passes none. */
export interface BotTaskDeps {
  /** The task session's create. */
  createSession?: typeof createSession;
  /** The chat open (`ensureAgentChat`). */
  chat?: AgentChatDeps;
}

const warn = (what: string, taskId: string) => (error: unknown) => {
  logger.warn(`[agent-bots] ${what}`, { task_id: taskId, error: loggedError(error) });
};

const iso = (value: Date | null | undefined) => value?.toISOString() ?? null;

/** The chats a caller's task reads cover. */
interface ChatScope {
  chatIds: string[];
  slugOf: Map<string, string>;
}

/**
 * The caller's chats in the workspace (`bot`: one Bot's), with a Bot the caller may use now.
 * A person sees all their chats. A session credential is read only as a Bot chat session: its own
 * chat. Any other session credential is `403 bot_forbidden`.
 */
async function chatScopeOf(project: ProjectRow, actor: BotActor, bot: string | null): Promise<ChatScope> {
  let onlyChat: string | null = null;
  if (actor.sessionBound) {
    const owner = actor.sessionId ? await agentChatOwnerOfSession(actor.sessionId) : null;
    if (!owner || owner.userId !== actor.userId || owner.projectId !== project.projectId || owner.currentSessionId !== actor.sessionId) {
      throw botForbidden("Only a person, or an agent chat session for its own chat, reads a person's tasks.");
    }
    onlyChat = owner.chatId;
  }
  const [rows, usable] = await Promise.all([
    db
      .select({ chatId: agentChats.chatId, agentName: agentChats.agentName })
      .from(agentChats)
      .where(
        and(
          eq(agentChats.projectId, project.projectId),
          eq(agentChats.userId, actor.userId),
          bot ? eq(agentChats.agentName, bot) : undefined,
          onlyChat ? eq(agentChats.chatId, onlyChat) : undefined,
        ),
      ),
    usableAgentBotSlugs(project, actor),
  ]);
  const kept = rows.filter((row) => usable.has(row.agentName));
  return { chatIds: kept.map((row) => row.chatId), slugOf: new Map(kept.map((row) => [row.chatId, row.agentName])) };
}

/** Tasks of `chatIds` with their run, newest update first, at most `limit`. */
async function loadTasks(chatIds: readonly string[], where: ReturnType<typeof and>, limit: number): Promise<LoadedTask[]> {
  if (chatIds.length === 0) return [];
  const rows = await db
    .select({ task: agentChatTasks, run: agentChatRuns, agentName: agentChats.agentName, projectId: agentChats.projectId })
    .from(agentChatTasks)
    .innerJoin(agentChats, eq(agentChats.chatId, agentChatTasks.chatId))
    // The task's run; a task whose run link was never written finds the child run of its session.
    .leftJoin(
      agentChatRuns,
      or(
        eq(agentChatRuns.runId, agentChatTasks.runId),
        and(isNull(agentChatTasks.runId), eq(agentChatRuns.sessionId, agentChatTasks.sessionId), eq(agentChatRuns.trigger, 'child')),
      ),
    )
    .where(and(inArray(agentChatTasks.chatId, [...chatIds]), where))
    .orderBy(desc(agentChatTasks.updatedAt), desc(agentChatTasks.taskId))
    .limit(limit);
  return rows;
}

/** The sessions of `tasks` the request's credential may open; every one when the actor has no check. */
async function visibleTasks(actor: BotActor, tasks: readonly LoadedTask[]): Promise<LoadedTask[]> {
  const ids = tasks.map((entry) => entry.task.sessionId).filter((id): id is string => !!id);
  if (!actor.visibleSessions || ids.length === 0) return [...tasks];
  const visible = await actor.visibleSessions(ids);
  return tasks.filter((entry) => !entry.task.sessionId || visible.has(entry.task.sessionId));
}

/**
 * Open asks and active reminders of the task sessions: one run query (their running children), one
 * ask read, one reminder read. Reminders count only while the `reminders` flag is on.
 */
async function loadSessionFacts(project: ProjectRow, sessionIds: readonly string[], extraReminderSessions: readonly string[] = []): Promise<SessionFacts> {
  const facts: SessionFacts = { asks: new Map(), reminders: new Map() };
  const remindersOn = resolveFeatureFlag(project.metadata, 'reminders');
  if (sessionIds.length === 0 && (!remindersOn || extraReminderSessions.length === 0)) return facts;
  const children =
    sessionIds.length === 0
      ? []
      : await db
          .select({ sessionId: agentChatRuns.sessionId, parent: agentChatRuns.parentSessionId })
          .from(agentChatRuns)
          .where(and(inArray(agentChatRuns.parentSessionId, [...sessionIds]), eq(agentChatRuns.status, 'running')));
  const taskOf = new Map<string, string>(sessionIds.map((id) => [id, id]));
  for (const child of children) if (child.parent && !taskOf.has(child.sessionId)) taskOf.set(child.sessionId, child.parent);
  const [asks, reminders] = await Promise.all([
    taskOf.size === 0 ? [] : listOpenAsks({ projectId: project.projectId, sessionIds: [...taskOf.keys()], limit: 500 }),
    remindersOn ? listActiveRemindersOfSessions(project.projectId, [...sessionIds, ...extraReminderSessions]) : [],
  ]);
  for (const ask of asks) {
    const taskSession = taskOf.get(ask.session_id) ?? taskOf.get(ask.surface_session_id);
    if (!taskSession) continue;
    facts.asks.set(taskSession, [...(facts.asks.get(taskSession) ?? []), ask.id]);
  }
  for (const row of reminders) {
    if (!row.sessionId) continue;
    facts.reminders.set(row.sessionId, [...(facts.reminders.get(row.sessionId) ?? []), row]);
  }
  return facts;
}

const runStatusOf = (run: RunRow | null): 'running' | 'done' | 'failed' | null =>
  !run ? null : run.status === 'done' || run.status === 'failed' ? run.status : 'running';

function serializeTask(entry: LoadedTask, facts: SessionFacts, now: Date = new Date()): BotTask {
  const { task, run } = entry;
  const session = task.sessionId;
  const reminders = session ? (facts.reminders.get(session) ?? []) : [];
  const steps: BotRunStep[] = run && Array.isArray(run.steps) ? run.steps : [];
  const status = deriveBotTaskStatus({
    state: task.state === 'done' || task.state === 'archived' || task.state === 'suggested' ? task.state : 'started',
    archivedAt: task.archivedAt,
    runStatus: runStatusOf(run),
    hasOpenAsk: !!session && (facts.asks.get(session)?.length ?? 0) > 0,
    hasActiveReminder: reminders.length > 0,
    createdAt: task.createdAt,
    now,
  });
  return {
    kind: 'task',
    task_id: task.taskId,
    bot_id: entry.agentName,
    title: task.title,
    brief: task.brief,
    state: task.state === 'done' || task.state === 'archived' || task.state === 'suggested' ? task.state : 'started',
    origin: task.origin === 'bot' || task.origin === 'suggestion' ? task.origin : 'person',
    status,
    session_id: session,
    run_id: task.runId ?? run?.runId ?? null,
    current_step: currentStepOf(steps),
    steps,
    summary: taskSummaryOf(run?.report),
    next_at: iso(reminders.find((row) => row.nextFireAt)?.nextFireAt),
    created_at: task.createdAt.toISOString(),
    updated_at: task.updatedAt.toISOString(),
    started_at: iso(task.startedAt),
    done_at: iso(task.doneAt),
    archived_at: iso(task.archivedAt),
  };
}

/** A chat session's own active reminder, as a `kind: reminder` row of the Scheduled view. */
function serializeChatReminder(row: ReminderRow, botId: string): BotTask {
  const wire = serializeSessionReminder(row);
  const prompt = (wire.prompt ?? '').replace(/\s+/g, ' ').trim();
  const title = (wire.name ?? prompt).slice(0, BOT_TASK_LIMITS.title_chars) || 'Reminder';
  const created = wire.created_at ?? row.updatedAt.toISOString();
  return {
    kind: 'reminder',
    task_id: row.slug,
    bot_id: botId,
    title,
    brief: '',
    state: 'started',
    origin: 'bot',
    status: 'scheduled',
    session_id: row.sessionId,
    run_id: null,
    current_step: null,
    steps: [],
    summary: null,
    next_at: wire.next_fire_at,
    created_at: created,
    updated_at: row.updatedAt.toISOString(),
    started_at: null,
    done_at: null,
    archived_at: null,
  };
}

/** The chat sessions (current and earlier) of `chatIds`, for the reminders they hold themselves. */
async function chatSessionsOf(chatIds: readonly string[]): Promise<Map<string, string>> {
  if (chatIds.length === 0) return new Map();
  const rows = await db
    .select({ sessionId: agentChatRuns.sessionId, chatId: agentChatRuns.chatId })
    .from(agentChatRuns)
    .where(and(inArray(agentChatRuns.chatId, [...chatIds]), eq(agentChatRuns.trigger, 'chat')));
  return new Map(rows.map((row) => [row.sessionId, row.chatId]));
}

/**
 * The caller's tasks (`GET /bot-tasks`). `open`: every task not done or archived. `scheduled`: the
 * open tasks with an active reminder, plus the chat sessions' own active reminders as `kind:
 * reminder` rows (only while `reminders` is on). `done`: tasks marked done in the last 30 days.
 * `counts` covers the open tasks of every view: the `list_max` (200) updated last, as `open` lists them.
 */
export async function listBotTasks(
  project: ProjectRow,
  actor: BotActor,
  opts: { bot: string | null; view: BotTaskView; limit: number; now?: Date },
): Promise<BotTaskListResponse> {
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(opts.limit, 1), BOT_TASK_LIMITS.list_max);
  const scope = await chatScopeOf(project, actor, opts.bot);
  if (scope.chatIds.length === 0) return { tasks: [], counts: botTaskCounts([]) };
  const doneSince = new Date(now.getTime() - BOT_TASK_LIMITS.done_days * 24 * 60 * 60_000);
  const [open, done, chatSessions] = await Promise.all([
    loadTasks(scope.chatIds, and(eq(agentChatTasks.state, 'started')), BOT_TASK_LIMITS.list_max).then((rows) => visibleTasks(actor, rows)),
    opts.view === 'done'
      ? loadTasks(scope.chatIds, and(eq(agentChatTasks.state, 'done'), gte(agentChatTasks.doneAt, doneSince)), limit).then((rows) => visibleTasks(actor, rows))
      : Promise.resolve([]),
    opts.view === 'scheduled' ? chatSessionsOf(scope.chatIds) : Promise.resolve(new Map<string, string>()),
  ]);
  const taskSessions = open.map((entry) => entry.task.sessionId).filter((id): id is string => !!id);
  const visibleChatSessions = actor.visibleSessions ? await actor.visibleSessions([...chatSessions.keys()]) : new Set(chatSessions.keys());
  const facts = await loadSessionFacts(project, taskSessions, [...chatSessions.keys()].filter((id) => visibleChatSessions.has(id)));
  const openTasks = open.map((entry) => serializeTask(entry, facts));
  const counts = botTaskCounts(openTasks.map((task) => task.status));
  if (opts.view === 'done') return { tasks: done.map((entry) => serializeTask(entry, facts)).slice(0, limit), counts };
  if (opts.view === 'open') return { tasks: openTasks.slice(0, limit), counts };
  const reminderRows: BotTask[] = [];
  for (const [sessionId, chatId] of chatSessions) {
    if (!visibleChatSessions.has(sessionId)) continue;
    for (const row of facts.reminders.get(sessionId) ?? []) reminderRows.push(serializeChatReminder(row, scope.slugOf.get(chatId) ?? ''));
  }
  const scheduled = [...openTasks.filter((task) => task.status === 'scheduled'), ...reminderRows].sort(
    (a, b) => (a.next_at ?? '￿').localeCompare(b.next_at ?? '￿') || a.task_id.localeCompare(b.task_id),
  );
  return { tasks: scheduled.slice(0, limit), counts };
}

/** One task of the caller, with its run; `404 bot_task_not_found` for any other task. */
async function ownedTask(project: ProjectRow, actor: BotActor, taskId: string): Promise<LoadedTask> {
  if (!isUuid(taskId)) throw botTaskNotFound();
  const scope = await chatScopeOf(project, actor, null);
  const [entry] = await loadTasks(scope.chatIds, and(eq(agentChatTasks.taskId, taskId)), 1);
  if (!entry) throw botTaskNotFound();
  const [visible] = await visibleTasks(actor, [entry]);
  if (!visible) throw botTaskNotFound();
  return entry;
}

/** One task (`GET /bot-tasks/:taskId`) with its report, outputs, active reminders and open ask ids. */
export async function getBotTask(project: ProjectRow, actor: BotActor, taskId: string): Promise<BotTaskDetail> {
  const entry = await ownedTask(project, actor, taskId);
  const session = entry.task.sessionId;
  const facts = await loadSessionFacts(project, session ? [session] : []);
  const outputs = Array.isArray(entry.run?.outputs) ? entry.run.outputs : [];
  return {
    ...serializeTask(entry, facts),
    report: entry.run?.report ?? null,
    outputs: outputs.map((output) => ({ path: String(output.path), kind: String(output.kind) })),
    reminders: (session ? (facts.reminders.get(session) ?? []) : []).map((row) => ({
      reminder_id: row.slug,
      session_id: row.sessionId ?? session ?? '',
      next_at: iso(row.nextFireAt),
      recurring: !(row.scheduleSpec as { runAt?: unknown } | null)?.runAt,
    })),
    open_ask_ids: session ? (facts.asks.get(session) ?? []) : [],
  };
}

/** The serialized task as stored now. */
async function readTask(project: ProjectRow, actor: BotActor, taskId: string): Promise<BotTask> {
  const entry = await ownedTask(project, actor, taskId);
  const facts = await loadSessionFacts(project, entry.task.sessionId ? [entry.task.sessionId] : []);
  return serializeTask(entry, facts);
}

/** The hidden note the chat session gets about a person's task. Pure. */
export function agentChatTaskNote(title: string, taskId: string): string {
  const body = [
    `The person added task «${title}» (${taskId}). It runs in its own session; you will get its report.`,
    'Do not reply to this note.',
  ];
  return `${BOT_HANDOFF_OPEN}\n${body.join('\n')}\n${BOT_HANDOFF_CLOSE}`;
}

/**
 * The create key of a task's session. The task id comes from the client, and session create keys share one
 * namespace, so the key hashes in the private chat id: no other caller's create can name it.
 */
export function taskSessionKey(chatId: string, taskId: string): string {
  return `agent-task:${createHash('sha256').update(`${chatId}:${taskId}`).digest('hex').slice(0, 40)}`;
}

/** Queue the hidden note into the chat session, once per task and chat session. Never throws. */
async function queueTaskNote(project: ProjectRow, userId: string, chatSessionId: string, title: string, taskId: string): Promise<void> {
  const idempotencyKey = `agent-task-note:${chatSessionId}:${taskId}`;
  try {
    await db
      .insert(sessionLifecycleCommands)
      .values(
        buildContinueSessionCommandValues({
          source: BOT_SESSION_SOURCE,
          projectId: project.projectId,
          accountId: project.accountId,
          actorUserId: userId,
          sessionId: chatSessionId,
          text: agentChatTaskNote(title, taskId),
          noReply: true,
          idempotencyKey,
        }),
      )
      .onConflictDoNothing({ target: sessionLifecycleCommands.idempotencyKey });
    drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => {});
  } catch (error) {
    warn('task note not queued', taskId)(error);
  }
}

/** The task row of a create: inserted, or the one an earlier try with the same id wrote. `409 bot_task_exists` when it is another chat's. */
async function insertPersonTask(chatId: string, input: BotTaskCreateInput, now: Date): Promise<{ row: TaskRow; inserted: boolean }> {
  const title = input.title.trim();
  const brief = (input.brief ?? '').trim();
  const [inserted] = await db
    .insert(agentChatTasks)
    .values({ taskId: input.task_id, chatId, title, brief, state: 'started', origin: 'person', createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: agentChatTasks.taskId })
    .returning();
  if (inserted) return { row: inserted, inserted: true };
  const [existing] = await db.select().from(agentChatTasks).where(eq(agentChatTasks.taskId, input.task_id)).limit(1);
  if (!existing || existing.chatId !== chatId) throw new AgentBotError(409, 'bot_task_exists', 'Another task has this id. Create the task with a new id.');
  return { row: existing, inserted: false };
}

/** A create that made no session removes its row, so a retry with the same id starts over. */
async function dropSessionlessTask(taskId: string): Promise<void> {
  await db
    .delete(agentChatTasks)
    .where(and(eq(agentChatTasks.taskId, taskId), isNull(agentChatTasks.sessionId)))
    .catch(warn('task without session not removed', taskId));
}

/**
 * A person adds a task for a Bot (`POST /bots/:botId/tasks`). Needs `use`; a session credential
 * never creates one. Opens (or creates) the person's chat, writes the task (`started`, `person`),
 * then creates its child session of the chat session with the key `taskSessionKey`. A repeat
 * with the same `task_id` returns the same task. The chat session's child cap answers
 * `409 bot_task_limit` with `retry_at`, and the task is not kept.
 */
export async function createAgentChatTask(
  project: ProjectRow,
  actor: BotActor,
  botId: string,
  input: BotTaskCreateInput,
  deps: BotTaskDeps = {},
  /** A person's create (`personUserId` in the route): counts as `prompt_sent` from `source`. Null: no event. */
  promptEvent: { source: AnalyticsSource } | null = null,
): Promise<BotTask> {
  if (actor.sessionBound) throw botForbidden('A session credential cannot add a task for a person.');
  const chat = await openAgentBotChat(project, actor, botId, deps.chat);
  const [chatRow] = await db
    .select({ chatId: agentChats.chatId })
    .from(agentChats)
    .where(and(eq(agentChats.projectId, project.projectId), eq(agentChats.agentName, chat.bot_id), eq(agentChats.userId, actor.userId)))
    .limit(1);
  if (!chatRow || !chat.session_id) throw new AgentBotPassthroughError(503, { error: 'The agent chat is not ready. Try again.', code: 'bot_chat_unavailable' });
  const now = new Date();
  const { row, inserted } = await insertPersonTask(chatRow.chatId, input, now);
  if (!row.sessionId) {
    const prompt = row.brief || row.title;
    const result = await (deps.createSession ?? createSession)({
      source: BOT_SESSION_SOURCE,
      project,
      userId: actor.userId,
      requestingPrincipalType: 'human',
      body: { agent_name: chat.bot_id, name: row.title, initial_prompt: prompt, space_id: null, metadata: { notify_parent: true } },
      metadata: { name: row.title },
      visibility: 'private',
      inSession: false,
      callerSessionId: chat.session_id,
      botTaskId: row.taskId,
      idempotencyKey: taskSessionKey(chatRow.chatId, row.taskId),
    });
    const sessionId = result.row?.sessionId ?? result.sessionId ?? null;
    if (result.error || (!sessionId && result.status !== 'queued' && result.status !== 'pending')) {
      await dropSessionlessTask(row.taskId);
      const body = result.error?.body ?? { error: 'The task session was not created.' };
      if (result.error?.status === 429 && body.code === 'CHILD_SESSION_LIMIT') {
        throw new AgentBotPassthroughError(409, {
          error: 'Too many tasks were started in the last minutes. Try again later.',
          code: 'bot_task_limit',
          retry_at: new Date(now.getTime() + CHILD_SESSION_WINDOW_MS).toISOString(),
        });
      }
      throw new AgentBotPassthroughError(result.error?.status ?? 503, body);
    }
    // Session create linked the run (`recordAgentChatChildRun`); written again in case that best-effort write failed.
    if (sessionId) {
      const [run] = await db.select({ runId: agentChatRuns.runId }).from(agentChatRuns).where(eq(agentChatRuns.sessionId, sessionId)).limit(1);
      await db
        .update(agentChatTasks)
        .set({ sessionId, runId: run?.runId ?? null, startedAt: sql`coalesce(${agentChatTasks.startedAt}, now())`, updatedAt: new Date() })
        .where(and(eq(agentChatTasks.taskId, row.taskId), isNull(agentChatTasks.sessionId)))
        .catch(warn('task session not linked', row.taskId));
    }
  }
  if (inserted) {
    await queueTaskNote(project, actor.userId, chat.session_id, row.title, row.taskId);
    const base = { userId: actor.userId, accountId: project.accountId, projectId: project.projectId, taskId: row.taskId, agentName: chat.bot_id };
    captureBotTaskEvent({ ...base, event: 'bot_task_created', properties: { origin: 'person', attachment_count: 0 } });
    if (promptEvent) {
      captureProductEvent({
        userId: actor.userId,
        accountId: project.accountId,
        event: 'prompt_sent',
        dedupeKey: `agent-task:${row.taskId}`,
        properties: { project_id: project.projectId, model: 'default', attachment_count: 0, at_create: true, target: 'bot_task', source: promptEvent.source },
      });
    }
  }
  return readTask(project, actor, row.taskId);
}

/**
 * Change a task (`PATCH /bot-tasks/:taskId`), the owner only (a person). `title` renames it.
 * `state`: `done` and `archived` close it and switch off its session's active reminders; `started`
 * re-opens it without a new turn and turns back on the reminders its close switched off.
 */
export async function updateBotTask(project: ProjectRow, actor: BotActor, taskId: string, input: BotTaskUpdateInput): Promise<BotTask> {
  if (actor.sessionBound) throw botForbidden("A session credential cannot change a person's task.");
  if (input.title === undefined && input.state === undefined) throw botInvalid('Give a title or a state.');
  const before = await ownedTask(project, actor, taskId);
  const now = new Date();
  const fromStatus = serializeTask(before, await loadSessionFacts(project, before.task.sessionId ? [before.task.sessionId] : [])).status;
  const stateChange = input.state && input.state !== before.task.state ? input.state : null;
  const set: Partial<typeof agentChatTasks.$inferInsert> = { updatedAt: now };
  if (input.title !== undefined) set.title = input.title.trim();
  if (stateChange === 'done') Object.assign(set, { state: 'done', doneAt: now, archivedAt: null });
  if (stateChange === 'archived') Object.assign(set, { state: 'archived', archivedAt: now });
  if (stateChange === 'started') Object.assign(set, { state: 'started', doneAt: null, archivedAt: null });
  // A state change writes only over the state it was computed from: a concurrent change (another PATCH, a reply's
  // re-open) wins, and this request answers the row as it is now, with no side effect and no event.
  const written = await db
    .update(agentChatTasks)
    .set(set)
    .where(and(eq(agentChatTasks.taskId, taskId), stateChange ? eq(agentChatTasks.state, before.task.state) : undefined))
    .returning({ taskId: agentChatTasks.taskId });
  if (written.length === 0) return readTask(project, actor, taskId);
  if ((stateChange === 'done' || stateChange === 'archived') && before.task.sessionId) {
    await disableActiveSessionReminders(project.projectId, before.task.sessionId, now).catch(warn('task reminders not switched off', taskId));
    // Its box stops when it is idle; the transcript stays. A reply or `started` re-opens it.
    // Checked inside the request (the check reads it); the stop itself runs detached.
    if (await actor.mayStopSessions?.().catch(() => false)) trackDetached(stopIdleTaskSession(project, actor.userId, before.task.sessionId));
  }
  if (stateChange === 'started' && before.task.sessionId) {
    // A re-open (Undo, Re-open) turns back on the reminders its close switched off.
    const closedAt = [before.task.doneAt, before.task.archivedAt].filter((at): at is Date => !!at);
    await rearmSessionReminders(project.projectId, before.task.sessionId, closedAt, now).catch(warn('task reminders not turned back on', taskId));
  }
  const base = { userId: actor.userId, accountId: project.accountId, projectId: project.projectId, taskId, agentName: before.agentName };
  if (stateChange === 'done') {
    captureBotTaskEvent({
      ...base,
      event: 'bot_task_done',
      dedupeKey: `${taskId}:${now.getTime()}`,
      properties: { from_status: fromStatus, created_to_done_ms: now.getTime() - before.task.createdAt.getTime() },
    });
  }
  if (stateChange === 'archived') captureBotTaskEvent({ ...base, event: 'bot_task_archived', properties: { from_status: fromStatus } });
  return readTask(project, actor, taskId);
}

/** Stop the box of a closed task's session when no turn runs in it. Never throws. */
async function stopIdleTaskSession(project: ProjectRow, userId: string, sessionId: string): Promise<'stopped' | 'busy' | 'failed'> {
  try {
    if (await sessionHoldsLiveTurn(sessionId)) return 'busy';
    const result = await stopSession({ projectId: project.projectId, accountId: project.accountId, sessionId, userId, stoppedBy: null });
    return result.status < 300 ? 'stopped' : 'failed';
  } catch (error) {
    warn('task session not stopped', sessionId)(error);
    return 'failed';
  }
}

/** A task of the person for the Needs you feed (`task_ready`). */
export interface NeedsYouTaskFact {
  taskId: string;
  title: string;
  summary: string | null;
  sessionId: string | null;
  agentName: string;
  /** When it became ready (its run settled), or its last update. */
  readyAt: Date;
  doneAt: Date | null;
}

const needsYouFactOf = (entry: LoadedTask): NeedsYouTaskFact => ({
  taskId: entry.task.taskId,
  title: entry.task.title,
  summary: taskSummaryOf(entry.run?.report),
  sessionId: entry.task.sessionId,
  agentName: entry.agentName,
  readyAt: entry.run?.finishedAt ?? entry.task.updatedAt,
  doneAt: entry.task.doneAt,
});

/**
 * The person's chats in the workspace with a Bot they may use now: the same scope as the task
 * routes (`chatScopeOf`), so the feed never lists a task the person cannot open or close.
 */
async function personChatIds(project: ProjectRow, userId: string, iam: Actor): Promise<string[]> {
  const actor: BotActor = { userId, iam, mayWriteAgents: false, sessionId: null, sessionBound: false };
  return (await chatScopeOf(project, actor, null)).chatIds;
}

/**
 * The person's open tasks whose status is `ready_for_review` (Needs you, `task_ready`). A task with
 * an open ask is `needs_you` and reaches the feed through that ask instead. At most 200. `iam`: the
 * request's actor, for the agent gate of the Bots.
 */
export async function readyBotTasksOf(project: ProjectRow, userId: string, iam: Actor): Promise<NeedsYouTaskFact[]> {
  const chatIds = await personChatIds(project, userId, iam);
  const open = await loadTasks(chatIds, and(eq(agentChatTasks.state, 'started'), eq(agentChatRuns.status, 'done')), BOT_TASK_LIMITS.list_max);
  if (open.length === 0) return [];
  const facts = await loadSessionFacts(project, open.map((entry) => entry.task.sessionId).filter((id): id is string => !!id));
  return open.filter((entry) => serializeTask(entry, facts).status === 'ready_for_review').map(needsYouFactOf);
}

/** The person's tasks marked done since `since` (Needs you `resolved_today`), newest first, at most `limit`. */
export async function doneBotTasksSince(project: ProjectRow, userId: string, iam: Actor, since: Date, limit: number): Promise<NeedsYouTaskFact[]> {
  const chatIds = await personChatIds(project, userId, iam);
  const done = await loadTasks(chatIds, and(eq(agentChatTasks.state, 'done'), gte(agentChatTasks.doneAt, since)), limit);
  return done.map(needsYouFactOf);
}
