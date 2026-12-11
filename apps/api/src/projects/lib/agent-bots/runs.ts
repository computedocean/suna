/**
 * The runs of a Bot chat (v1, flag `kortix_bot`): one `agent_chat_runs` row
 * per session a chat owns. `chat`: the chat's own sessions (one per
 * generation), recorded by the create (`recordAgentChatSessionRun`) before the
 * box boots. `child`: background work a chat session (or one of its child
 * runs) starts with the `agent` tool, recorded when session create sees the
 * server-written spawn edge (`recordAgentChatChildRun`), and settled when its
 * turn ends (`finishAgentChatRun`, from `subagent-notice.ts`) or by the
 * `bot-runs` sweep (`sweepStaleAgentChatRuns`).
 *
 * Only the API writes these rows: a session's metadata, its runtime context or
 * a request body never make a session a Bot session.
 *
 * Session create and the subagent notice import this file, so it imports no
 * session-lifecycle code.
 */
import type { BotRun, BotRunStep } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { agentChatRuns, agentChats, agentChatTasks } from '@kortix/db/schema';
import { and, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { projectsView } from '../../../workspaces/rows';
import { listActiveRemindersOfSessions, rearmSessionReminders } from '../session-reminders';
import { captureBotTaskEvent } from './task-events';
import { loggedError } from './types';

type RunRow = typeof agentChatRuns.$inferSelect;

/** The longest run title. */
const TITLE_MAX = 200;
/** Child runs of the last this-many days count as a Bot's working sessions. */
export const RECENT_RUN_DAYS = 30;

const warn = (what: string, sessionId: string) => (error: unknown) => {
  logger.warn(`[agent-bots] ${what}`, { session_id: sessionId, error: loggedError(error) });
};

/**
 * A run's title from the brief its session was created with: the first
 * sentence (or line), whitespace collapsed, at most 200 characters. Pure.
 */
export function runTitleFromBrief(brief: string | null | undefined): string {
  const flat = (brief ?? '').trim();
  if (!flat) return '';
  const firstLine = flat.split(/\n/, 1)[0] ?? '';
  const sentence = /^(.*?[.!?])(\s|$)/.exec(firstLine)?.[1] ?? firstLine;
  const line = sentence.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

export interface AgentChatOwner {
  chatId: string;
  projectId: string;
  agentName: string;
  /** The person the chat belongs to: every run of it works for them. */
  userId: string;
  /** The session the chat continues now. */
  currentSessionId: string | null;
}

const ownerColumns = {
  chatId: agentChats.chatId,
  projectId: agentChats.projectId,
  agentName: agentChats.agentName,
  userId: agentChats.userId,
  currentSessionId: agentChats.currentSessionId,
};

/**
 * The chat that owns `sessionId`: a run of it (chat or child), or the chat's
 * current session. Null for every other session.
 */
export async function agentChatOwnerOfSession(sessionId: string): Promise<AgentChatOwner | null> {
  const [run] = await db
    .select(ownerColumns)
    .from(agentChatRuns)
    .innerJoin(agentChats, eq(agentChats.chatId, agentChatRuns.chatId))
    .where(eq(agentChatRuns.sessionId, sessionId))
    .limit(1);
  if (run) return run;
  const [chat] = await db.select(ownerColumns).from(agentChats).where(eq(agentChats.currentSessionId, sessionId)).limit(1);
  return chat ?? null;
}

/**
 * What a person's prompt into `sessionId` targets, for the `prompt_sent` event: a Bot chat (a chat's
 * own session), a Bot task (a task's session) or any other session. `session` while `kortix_bot` is
 * off, and when the read fails. Never throws.
 */
export async function agentChatPromptTarget(projectMetadata: unknown, sessionId: string): Promise<'session' | 'bot_chat' | 'bot_task'> {
  if (!resolveFeatureFlag(projectMetadata, 'kortix_bot')) return 'session';
  try {
    const [task] = await db.select({ taskId: agentChatTasks.taskId }).from(agentChatTasks).where(eq(agentChatTasks.sessionId, sessionId)).limit(1);
    if (task) return 'bot_task';
    const [chat] = await db
      .select({ trigger: agentChatRuns.trigger })
      .from(agentChatRuns)
      .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.trigger, 'chat')))
      .limit(1);
    return chat ? 'bot_chat' : 'session';
  } catch {
    return 'session';
  }
}

/**
 * A new chat session was created (`ensureAgentChat`). Its `chat` run is
 * recorded in the create, before provisioning starts, so the box that boots
 * already counts as the Bot's (its Drive folder, its children). Best effort:
 * a failure is logged and never fails the create; `ensureAgentChat` writes the
 * same row again.
 */
export async function recordAgentChatSessionRun(input: { chatId: string; sessionId: string; userId: string; title: string }): Promise<void> {
  await db
    .insert(agentChatRuns)
    .values({ chatId: input.chatId, sessionId: input.sessionId, trigger: 'chat', requestedByUserId: input.userId, title: input.title.slice(0, TITLE_MAX) })
    .onConflictDoNothing({ target: agentChatRuns.sessionId })
    .catch(warn('chat run not recorded at create', input.sessionId));
}

/** The longest brief a task keeps (`BOT_TASK_LIMITS.brief_chars`). */
const TASK_BRIEF_MAX = 8_000;

/**
 * A new session was created by its parent's own box (the server-written spawn
 * edge: the parent is the caller's session credential). When the parent is a
 * Bot chat session or a child run, record the new session as a `child` run of
 * that chat, before the create returns. Nothing while `kortix_bot` is off.
 *
 * Bot tasks, in the same transaction as the run:
 * - `botTaskId` (a person's task, `createAgentChatTask`): the run is linked to that task of the chat.
 * - Otherwise a background child (`notifyParent`) of the chat's current session is a Bot-started
 *   task (`origin: bot`). A grandchild stays a run: it shows as a subagent of its task.
 *
 * Best effort: a failure is logged and never fails the create.
 */
export async function recordAgentChatChildRun(input: {
  projectMetadata: unknown;
  sessionId: string;
  parentSessionId: string;
  brief: string | null;
  notifyParent?: boolean;
  botTaskId?: string | null;
}): Promise<void> {
  if (!resolveFeatureFlag(input.projectMetadata, 'kortix_bot')) return;
  try {
    const owner = await agentChatOwnerOfSession(input.parentSessionId);
    if (!owner) return;
    const now = new Date();
    const recorded = await db.transaction(async (tx) => {
      const [run] = await tx
        .insert(agentChatRuns)
        .values({
          chatId: owner.chatId,
          sessionId: input.sessionId,
          parentSessionId: input.parentSessionId,
          trigger: 'child',
          requestedByUserId: owner.userId,
          title: runTitleFromBrief(input.brief),
        })
        .onConflictDoNothing({ target: agentChatRuns.sessionId })
        .returning({ runId: agentChatRuns.runId });
      if (!run) return null;
      if (input.botTaskId) {
        const [task] = await tx
          .update(agentChatTasks)
          .set({ sessionId: input.sessionId, runId: run.runId, startedAt: now, updatedAt: now })
          .where(and(eq(agentChatTasks.taskId, input.botTaskId), eq(agentChatTasks.chatId, owner.chatId), isNull(agentChatTasks.sessionId)))
          .returning({ taskId: agentChatTasks.taskId, createdAt: agentChatTasks.createdAt });
        return task ? { taskId: task.taskId, created: false, waitMs: now.getTime() - task.createdAt.getTime() } : null;
      }
      if (!input.notifyParent || owner.currentSessionId !== input.parentSessionId) return null;
      const taskId = randomUUID();
      await tx.insert(agentChatTasks).values({
        taskId,
        chatId: owner.chatId,
        title: runTitleFromBrief(input.brief) || 'Task',
        brief: (input.brief ?? '').slice(0, TASK_BRIEF_MAX),
        state: 'started',
        origin: 'bot',
        sessionId: input.sessionId,
        runId: run.runId,
        createdBySessionId: input.parentSessionId,
        startedAt: now,
      });
      return { taskId, created: true, waitMs: 0 };
    });
    if (!recorded) return;
    const accountId = await accountOfProject(owner.projectId);
    const base = { userId: owner.userId, accountId, projectId: owner.projectId, taskId: recorded.taskId, agentName: owner.agentName };
    if (recorded.created) captureBotTaskEvent({ ...base, event: 'bot_task_created', properties: { origin: 'bot' } });
    captureBotTaskEvent({ ...base, event: 'bot_task_started', properties: { path: 'new', wait_ms: recorded.waitMs } });
  } catch (error) {
    warn('child run not recorded', input.sessionId)(error);
  }
}

/** The account of a project, for an event. Undefined when the read fails. */
async function accountOfProject(projectId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ accountId: projectsView.accountId })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1)
    .catch(() => []);
  return row?.accountId ?? undefined;
}

/** The longest report a run keeps (`agent_chat_runs.report`). */
export const RUN_REPORT_MAX = 2_000;

/** A task that reached Ready for review in a settle: who to tell, about which session. */
export interface ReadyAgentChatTask {
  taskId: string;
  userId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  /** The settle time: one notification per settle. */
  finishedAt: Date;
}

/**
 * Settle the running run of `sessionId` (a chat's own run is never settled here). A settled run keeps its first result.
 * `result`: the turn's report (cut at {@link RUN_REPORT_MAX}) and the files it names (`reportOutputs`), written with the
 * status. A run of a task that is still open sends `bot_task_ready` or `bot_task_failed`; a done run whose session holds
 * an active reminder (the task is Scheduled) sends no ready event. Best effort. Returns the task when it reached Ready for review
 * in this call, else null.
 */
export async function finishAgentChatRun(
  sessionId: string,
  status: 'done' | 'failed',
  result?: { report: string; outputs: ReadonlyArray<{ path: string; kind: string }> },
): Promise<ReadyAgentChatTask | null> {
  const now = new Date();
  const report = result?.report.trim() ? result.report.trim().slice(0, RUN_REPORT_MAX) : null;
  const settled = await db
    .update(agentChatRuns)
    .set({ status, finishedAt: now, updatedAt: now, ...(result ? { report, outputs: [...result.outputs] } : {}) })
    .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.status, 'running'), eq(agentChatRuns.trigger, 'child')))
    .returning({ runId: agentChatRuns.runId, steps: agentChatRuns.steps, createdAt: agentChatRuns.createdAt })
    .catch((error: unknown) => {
      warn('run not settled', sessionId)(error);
      return [];
    });
  const run = settled[0];
  if (!run) return null;
  try {
    const [task] = await db
      .select({
        taskId: agentChatTasks.taskId,
        state: agentChatTasks.state,
        startedAt: agentChatTasks.startedAt,
        ...ownerColumns,
        accountId: projectsView.accountId,
        metadata: projectsView.metadata,
      })
      .from(agentChatTasks)
      .innerJoin(agentChats, eq(agentChats.chatId, agentChatTasks.chatId))
      .innerJoin(projectsView, eq(projectsView.projectId, agentChats.projectId))
      .where(eq(agentChatTasks.runId, run.runId))
      .limit(1);
    if (!task || task.state !== 'started') return null;
    await db.update(agentChatTasks).set({ updatedAt: now }).where(eq(agentChatTasks.taskId, task.taskId));
    // A turn that armed a reminder and ended is Scheduled, not ready (`deriveBotTaskStatus`): no ready push or event
    // until a later turn ends with no reminder left.
    if (status === 'done' && (await holdsActiveReminder(task.projectId, task.metadata, sessionId))) return null;
    const steps = Array.isArray(run.steps) ? run.steps : [];
    const durationMs = now.getTime() - (task.startedAt ?? run.createdAt).getTime();
    captureBotTaskEvent({
      userId: task.userId,
      accountId: task.accountId,
      projectId: task.projectId,
      taskId: task.taskId,
      agentName: task.agentName,
      event: status === 'done' ? 'bot_task_ready' : 'bot_task_failed',
      dedupeKey: `${task.taskId}:${run.runId}:${now.getTime()}`,
      properties:
        status === 'done'
          ? { duration_ms: durationMs, steps_total: steps.length, steps_completed: steps.filter((step) => step.status === 'completed').length }
          : { duration_ms: durationMs },
    });
    return status === 'done' ? { taskId: task.taskId, userId: task.userId, projectId: task.projectId, sessionId, runId: run.runId, finishedAt: now } : null;
  } catch (error) {
    warn('task settle not recorded', sessionId)(error);
    return null;
  }
}

/** The session holds an active reminder that its task status counts (only while `reminders` is on). */
async function holdsActiveReminder(projectId: string, projectMetadata: unknown, sessionId: string): Promise<boolean> {
  if (!resolveFeatureFlag(projectMetadata, 'reminders')) return false;
  return (await listActiveRemindersOfSessions(projectId, [sessionId])).length > 0;
}

/**
 * A prompt reached the session of a Bot task (a person's reply, a reminder fire, the Bot's follow-up): its settled run
 * runs again (`running`, `finished_at` null) and a done task is open again (`started`), with the reminders its close
 * switched off turned back on (`rearmSessionReminders`, as a re-open by PATCH). An archived task stays archived;
 * its run still runs, so its work is not lost. Nothing for any other session, or while `kortix_bot` is off. Best effort:
 * never throws. True when a run was re-opened.
 */
export async function reopenAgentChatRun(projectMetadata: unknown, sessionId: string): Promise<boolean> {
  if (!resolveFeatureFlag(projectMetadata, 'kortix_bot')) return false;
  try {
    const now = new Date();
    const [run] = await db
      .update(agentChatRuns)
      .set({ status: 'running', finishedAt: null, updatedAt: now })
      .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.trigger, 'child'), ne(agentChatRuns.status, 'running')))
      .returning({ runId: agentChatRuns.runId });
    if (!run) return false;
    const [done] = await db
      .select({ taskId: agentChatTasks.taskId, doneAt: agentChatTasks.doneAt, projectId: agentChats.projectId })
      .from(agentChatTasks)
      .innerJoin(agentChats, eq(agentChats.chatId, agentChatTasks.chatId))
      .where(and(eq(agentChatTasks.runId, run.runId), eq(agentChatTasks.state, 'done')))
      .limit(1);
    if (!done) return true;
    const reopened = await db
      .update(agentChatTasks)
      .set({ state: 'started', doneAt: null, updatedAt: now })
      .where(and(eq(agentChatTasks.taskId, done.taskId), eq(agentChatTasks.state, 'done')))
      .returning({ taskId: agentChatTasks.taskId });
    // The same as a re-open by PATCH: the reminders the close switched off turn back on.
    if (reopened.length > 0 && done.doneAt) await rearmSessionReminders(done.projectId, sessionId, [done.doneAt], now);
    return true;
  } catch (error) {
    warn('run not re-opened', sessionId)(error);
    return false;
  }
}

/** True when `sessionId` is a Bot chat's own session (a `chat` run, current or replaced). */
export async function isAgentChatSession(sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ runId: agentChatRuns.runId })
    .from(agentChatRuns)
    .where(and(eq(agentChatRuns.sessionId, sessionId), eq(agentChatRuns.trigger, 'chat')))
    .limit(1);
  return !!row;
}

/**
 * Where a report for `parentSessionId` goes: a Bot chat session the chat has replaced since (a rotation) hands it to
 * the chat's current session, so the person still hears it. Any other parent keeps it. Never throws.
 */
export async function agentChatReportTarget(parentSessionId: string): Promise<string> {
  try {
    const [row] = await db
      .select({ currentSessionId: agentChats.currentSessionId })
      .from(agentChatRuns)
      .innerJoin(agentChats, eq(agentChats.chatId, agentChatRuns.chatId))
      .where(and(eq(agentChatRuns.sessionId, parentSessionId), eq(agentChatRuns.trigger, 'chat')))
      .limit(1);
    return row?.currentSessionId ?? parentSessionId;
  } catch {
    return parentSessionId;
  }
}

/** A session stopped this long ago is treated as ended (the v0 rule, `lib/bots/runs.ts`). */
const STOPPED_RUN_SETTLE_MS = 6 * 60 * 60_000;
/** Rows one sweep settles at most. A larger backlog drains over the next ticks. */
const SWEEP_BATCH = 500;

/**
 * Settle every running child run whose session ended without a subagent
 * notice (a crash, a deploy, a stop): `completed` settles `done`; `failed`, a
 * deleted session (no row, or a string `metadata.deletedAt`) settles
 * `failed`; `stopped` before `now - 6 h` settles `done`. Chat runs are never
 * swept. At most 500 rows per call. A tick of the `bot-runs` worker job.
 * The run and its task take `updated_at = now`, so the task moves up its list.
 * A swept run has no report and sends no push: its turn end was lost.
 */
export async function sweepStaleAgentChatRuns(now: Date = new Date()): Promise<{ settled: number }> {
  const stoppedBefore = new Date(now.getTime() - STOPPED_RUN_SETTLE_MS);
  const result = await db.execute(sql`
    WITH due AS (
      SELECT r.run_id,
             CASE
               WHEN s.session_id IS NULL OR jsonb_typeof(s.metadata -> 'deletedAt') = 'string' OR s.status = 'failed' THEN 'failed'
               ELSE 'done'
             END AS next_status
        FROM kortix.agent_chat_runs r
        LEFT JOIN kortix.project_sessions s ON s.session_id = r.session_id
       WHERE r.status = 'running'
         AND r.trigger = 'child'
         AND (
           s.session_id IS NULL
           OR jsonb_typeof(s.metadata -> 'deletedAt') = 'string'
           OR s.status IN ('completed', 'failed')
           OR (s.status = 'stopped' AND s.updated_at < ${stoppedBefore.toISOString()}::timestamptz)
         )
       ORDER BY r.created_at
       LIMIT ${SWEEP_BATCH}
       FOR UPDATE OF r SKIP LOCKED
    )
    , settled AS (
      UPDATE kortix.agent_chat_runs r
         SET status = due.next_status,
             finished_at = ${now.toISOString()}::timestamptz,
             updated_at = ${now.toISOString()}::timestamptz
        FROM due
       WHERE r.run_id = due.run_id
         AND r.status = 'running'
      RETURNING r.run_id
    ), touched AS (
      UPDATE kortix.agent_chat_tasks t
         SET updated_at = ${now.toISOString()}::timestamptz
        FROM settled
       WHERE t.run_id = settled.run_id
      RETURNING t.task_id
    )
    SELECT run_id FROM settled`);
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown[] } | null | undefined)?.rows;
  return { settled: rows?.length ?? 0 };
}

/**
 * Replace the plan of a child run (`PUT …/sessions/:id/plan`). Null when
 * `sessionId` is no child run of a Bot chat in `projectId`.
 */
export async function setAgentChatRunPlan(projectId: string, sessionId: string, steps: readonly BotRunStep[]): Promise<{ run: RunRow; agentName: string } | null> {
  const [run] = await db
    .update(agentChatRuns)
    .set({ steps: steps.map((step) => ({ title: step.title, status: step.status })), updatedAt: new Date() })
    .where(
      and(
        eq(agentChatRuns.sessionId, sessionId),
        eq(agentChatRuns.trigger, 'child'),
        inArray(agentChatRuns.chatId, db.select({ chatId: agentChats.chatId }).from(agentChats).where(eq(agentChats.projectId, projectId))),
      ),
    )
    .returning();
  if (!run) return null;
  const [chat] = await db.select({ agentName: agentChats.agentName }).from(agentChats).where(eq(agentChats.chatId, run.chatId)).limit(1);
  return { run, agentName: chat?.agentName ?? '' };
}

/** A run on the wire: `bot_id` is the agent slug, no channel. Pure. */
export function serializeAgentChatRun(row: RunRow, botId: string): BotRun {
  return {
    run_id: row.runId,
    bot_id: botId,
    session_id: row.sessionId,
    parent_session_id: row.parentSessionId,
    trigger: row.trigger === 'chat' ? 'chat' : 'child',
    requested_by_user_id: row.requestedByUserId,
    space_id: null,
    title: row.title,
    status: row.status === 'done' || row.status === 'failed' ? row.status : 'running',
    created_at: row.createdAt.toISOString(),
    finished_at: row.finishedAt?.toISOString() ?? null,
    steps: Array.isArray(row.steps) ? row.steps : [],
  };
}

/**
 * The child runs of `chatIds`, newest first, at most `BOT_LIMITS.list_max`.
 * `recentOnly`: only runs created in the last {@link RECENT_RUN_DAYS} days.
 */
export async function loadChildRuns(chatIds: readonly string[], opts: { recentOnly: boolean; now?: Date } = { recentOnly: false }): Promise<RunRow[]> {
  if (chatIds.length === 0) return [];
  const since = new Date((opts.now ?? new Date()).getTime() - RECENT_RUN_DAYS * 24 * 60 * 60_000);
  return db
    .select()
    .from(agentChatRuns)
    .where(
      and(
        inArray(agentChatRuns.chatId, [...chatIds]),
        eq(agentChatRuns.trigger, 'child'),
        opts.recentOnly ? gte(agentChatRuns.createdAt, since) : undefined,
      ),
    )
    .orderBy(desc(agentChatRuns.createdAt))
    .limit(BOT_LIMITS.list_max);
}

/**
 * The child runs of `chatIds` a Bot's counts read: each running run and each
 * run started in the last {@link RECENT_RUN_DAYS} days, with its session.
 */
export async function loadChildRunCounts(
  chatIds: readonly string[],
  now: Date = new Date(),
): Promise<Array<{ chatId: string; sessionId: string; running: boolean; recent: boolean }>> {
  if (chatIds.length === 0) return [];
  const since = new Date(now.getTime() - RECENT_RUN_DAYS * 24 * 60 * 60_000);
  const rows = await db
    .select({ chatId: agentChatRuns.chatId, sessionId: agentChatRuns.sessionId, status: agentChatRuns.status, createdAt: agentChatRuns.createdAt })
    .from(agentChatRuns)
    .where(
      and(
        inArray(agentChatRuns.chatId, [...chatIds]),
        eq(agentChatRuns.trigger, 'child'),
        sql`(${agentChatRuns.status} = 'running' or ${agentChatRuns.createdAt} >= ${since.toISOString()}::timestamptz)`,
      ),
    );
  return rows.map((row) => ({ chatId: row.chatId, sessionId: row.sessionId, running: row.status === 'running', recent: row.createdAt >= since }));
}
