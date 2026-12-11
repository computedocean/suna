/**
 * Integration test (real local DB): the life of a Bot task after it starts
 * (flag `kortix_bot`, projects/lib/agent-bots/runs.ts, chat.ts).
 *
 * - Settle: the run keeps the turn's report (at most 2,000 characters), the
 *   files it names and the settle time; a task that reaches Ready for review
 *   is returned for its notification, once.
 * - Re-open: a prompt into the task session runs its settled run again and
 *   opens a done task and turns back on the reminders its close switched off;
 *   an archived task stays archived; nothing with the flag off.
 * - Rotation: a chat that replaces its session moves the active reminders of
 *   the old session to the new one with their next fire; a paused one stays.
 *   A report for the replaced session goes to the current one.
 * - Sweep: a run whose session ended without a notice settles; its run and
 *   task take the sweep time as `updated_at`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accounts, projectSessions, projectTriggerRuntime, projects } from '@kortix/db';
import { agentChatRuns, agentChatTasks, agentChats } from '@kortix/db/schema';
import { reportOutputs } from '@kortix/shared';
import { and, eq } from 'drizzle-orm';
import { ensureAgentChat, type AgentChatDeps } from '../projects/lib/agent-bots/chat';
import { agentChatReportTarget, finishAgentChatRun, recordAgentChatChildRun, reopenAgentChatRun, RUN_REPORT_MAX, sweepStaleAgentChatRuns } from '../projects/lib/agent-bots/runs';
import { disableActiveSessionReminders, insertSessionReminder, newReminderId, reminderSpec } from '../projects/lib/session-reminders';
import { db } from '../shared/db';

const FLAGS = { experimental: { kortix_bot: true } };
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const BOT = { slug: 'ledger', name: 'Ledger', version: 'v1' };

async function insertSession(sessionId: string, parentSessionId: string | null, metadata: Record<string, unknown> = {}) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    agentName: BOT.slug,
    status: 'running',
    createdBy: PERSON,
    visibility: 'private',
    spaceId: null,
    metadata,
    parentSessionId,
  });
}

const creates: string[] = [];
const deps: AgentChatDeps = {
  createSession: (async () => {
    const sessionId = crypto.randomUUID();
    creates.push(sessionId);
    await insertSession(sessionId, null);
    return { row: { sessionId } };
  }) as never,
  stopSession: (async () => ({ status: 200 })) as never,
  holdsLiveTurn: async () => false,
};

const projectRow = async () => (await db.select().from(projects).where(eq(projects.projectId, PROJECT)))[0]!;

async function addReminder(sessionId: string, enabled = true) {
  const id = newReminderId();
  const now = new Date();
  const firstFireAt = new Date(now.getTime() + 2 * 60 * 60_000);
  const spec = reminderSpec({
    id,
    sessionId,
    agent: BOT.slug,
    draft: { prompt: 'Send the weekly total.', name: null, everySeconds: null, cron: null, timezone: 'UTC', firstFireAt },
    now,
  });
  await insertSessionReminder({ projectId: PROJECT, spec, createdBy: PERSON, firstFireAt, now });
  if (!enabled) await db.update(projectTriggerRuntime).set({ enabled: false }).where(and(eq(projectTriggerRuntime.projectId, PROJECT), eq(projectTriggerRuntime.slug, id)));
  return { id, firstFireAt };
}

const reminderRow = async (id: string) =>
  (await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, PROJECT), eq(projectTriggerRuntime.slug, id))))[0]!;

let chatSession = '';
let taskSession = '';
let taskId = '';

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-task-lifecycle-test' });
  await db.insert(projects).values({ splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'bot-task-lifecycle', repoUrl: 'file:///dev/null', metadata: FLAGS });
  chatSession = (await ensureAgentChat(await projectRow(), PERSON, BOT, deps)).session_id;
  taskSession = crypto.randomUUID();
  await insertSession(taskSession, chatSession, { notify_parent: true, spawned_by_session: chatSession });
  await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: taskSession, parentSessionId: chatSession, brief: 'Total the invoices.', notifyParent: true });
  taskId = (await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, taskSession)))[0]!.taskId;
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

const runOf = async (sessionId: string) => (await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, sessionId)))[0]!;
const taskRow = async () => (await db.select().from(agentChatTasks).where(eq(agentChatTasks.taskId, taskId)))[0]!;

describe('settle', () => {
  test('the run keeps the report (cut at 2,000), its files and the settle time; the ready task comes back once', async () => {
    const before = await runOf(taskSession);
    const report = `Reminder: send the total to finance. The sheet is /drives/me/Ledger/total.csv and the page /drives/me/Ledger/report.html.\n${'x'.repeat(3_000)}`;
    const ready = await finishAgentChatRun(taskSession, 'done', { report, outputs: reportOutputs(report) });
    expect(ready).toMatchObject({ taskId, userId: PERSON, projectId: PROJECT, sessionId: taskSession, runId: before.runId });
    const run = await runOf(taskSession);
    expect(run.status).toBe('done');
    expect(run.report).toHaveLength(RUN_REPORT_MAX);
    expect(run.report!.startsWith('Reminder: send the total to finance.')).toBe(true);
    expect(run.outputs).toEqual([
      { path: '/drives/me/Ledger/report.html', kind: 'html' },
      { path: '/drives/me/Ledger/total.csv', kind: 'csv' },
    ]);
    expect(run.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    // A second end of a settled run changes nothing and tells no one.
    expect(await finishAgentChatRun(taskSession, 'done', { report: 'Another report.', outputs: [] })).toBeNull();
    expect((await runOf(taskSession)).report!.startsWith('Reminder:')).toBe(true);
  });

  test('a failed settle keeps the report but returns no ready task', async () => {
    const failing = crypto.randomUUID();
    await insertSession(failing, chatSession, { notify_parent: true, spawned_by_session: chatSession });
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: failing, parentSessionId: chatSession, brief: 'Book the room.', notifyParent: true });
    expect(await finishAgentChatRun(failing, 'failed', { report: 'No room was free.', outputs: [] })).toBeNull();
    expect(await runOf(failing)).toMatchObject({ status: 'failed', report: 'No room was free.', outputs: [] });
  });
});

describe('re-open', () => {
  test('a prompt into a done task runs its run again and opens the task', async () => {
    await db.update(agentChatTasks).set({ state: 'done', doneAt: new Date() }).where(eq(agentChatTasks.taskId, taskId));
    expect(await reopenAgentChatRun(FLAGS, taskSession)).toBe(true);
    expect(await runOf(taskSession)).toMatchObject({ status: 'running', finishedAt: null });
    expect(await taskRow()).toMatchObject({ state: 'started', doneAt: null });
    // A run that already runs is left alone.
    expect(await reopenAgentChatRun(FLAGS, taskSession)).toBe(false);
  });

  test('a prompt into a done task turns back on the reminders its close switched off, with their next fire', async () => {
    await finishAgentChatRun(taskSession, 'done', { report: 'Sent.', outputs: [] });
    const reminder = await addReminder(taskSession);
    const doneAt = new Date();
    await db.update(agentChatTasks).set({ state: 'done', doneAt }).where(eq(agentChatTasks.taskId, taskId));
    expect(await disableActiveSessionReminders(PROJECT, taskSession, doneAt)).toBe(1);
    expect((await reminderRow(reminder.id)).enabled).toBe(false);
    expect(await reopenAgentChatRun(FLAGS, taskSession)).toBe(true);
    expect(await taskRow()).toMatchObject({ state: 'started', doneAt: null });
    const rearmed = await reminderRow(reminder.id);
    expect(rearmed.enabled).toBe(true);
    expect(rearmed.nextFireAt?.toISOString()).toBe(reminder.firstFireAt.toISOString());
    // The task's reminder is not part of the rotation case below.
    await db.delete(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, PROJECT), eq(projectTriggerRuntime.slug, reminder.id)));
  });

  test('an archived task stays archived; its run still runs again', async () => {
    await finishAgentChatRun(taskSession, 'done', { report: 'Sent.', outputs: [] });
    await db.update(agentChatTasks).set({ state: 'archived', archivedAt: new Date() }).where(eq(agentChatTasks.taskId, taskId));
    expect(await reopenAgentChatRun(FLAGS, taskSession)).toBe(true);
    expect((await taskRow()).state).toBe('archived');
    expect((await runOf(taskSession)).status).toBe('running');
    await db.update(agentChatTasks).set({ state: 'started', archivedAt: null }).where(eq(agentChatTasks.taskId, taskId));
  });

  test("nothing with kortix_bot off, for the chat's own session, or for any other session", async () => {
    await finishAgentChatRun(taskSession, 'done', { report: 'Sent.', outputs: [] });
    expect(await reopenAgentChatRun({}, taskSession)).toBe(false);
    expect((await runOf(taskSession)).status).toBe('done');
    await db.update(agentChatRuns).set({ status: 'done' }).where(eq(agentChatRuns.sessionId, chatSession));
    expect(await reopenAgentChatRun(FLAGS, chatSession)).toBe(false);
    expect((await runOf(chatSession)).status).toBe('done');
    await db.update(agentChatRuns).set({ status: 'running' }).where(eq(agentChatRuns.sessionId, chatSession));
    expect(await reopenAgentChatRun(FLAGS, crypto.randomUUID())).toBe(false);
  });
});

describe('rotation', () => {
  test('a new chat session takes the active reminders with their next fire; a paused one stays', async () => {
    const active = await addReminder(chatSession);
    const paused = await addReminder(chatSession, false);
    const taskReminder = await addReminder(taskSession);
    const replaced = chatSession;
    // The chat session failed: the next open replaces it.
    await db.update(projectSessions).set({ status: 'failed' }).where(eq(projectSessions.sessionId, replaced));
    chatSession = (await ensureAgentChat(await projectRow(), PERSON, BOT, deps)).session_id;
    expect(chatSession).not.toBe(replaced);
    expect(creates).toHaveLength(2);

    const moved = await reminderRow(active.id);
    expect(moved).toMatchObject({ sessionId: chatSession, enabled: true });
    expect(moved.nextFireAt?.toISOString()).toBe(active.firstFireAt.toISOString());
    expect((moved.scheduleSpec as { pinnedSessionId?: string }).pinnedSessionId).toBe(chatSession);
    expect(await reminderRow(paused.id)).toMatchObject({ sessionId: replaced, enabled: false });
    // A task session's reminders are the task's: a chat rotation leaves them.
    expect((await reminderRow(taskReminder.id)).sessionId).toBe(taskSession);
  });

  test("a report for the replaced chat session goes to the chat's current session; others keep their parent", async () => {
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.userId, PERSON)));
    const runs = await db.select({ sessionId: agentChatRuns.sessionId }).from(agentChatRuns).where(and(eq(agentChatRuns.chatId, chat!.chatId), eq(agentChatRuns.trigger, 'chat')));
    const replaced = runs.map((run) => run.sessionId).find((id) => id !== chatSession)!;
    expect(await agentChatReportTarget(replaced)).toBe(chatSession);
    expect(await agentChatReportTarget(chatSession)).toBe(chatSession);
    // A task session is no chat session: a grandchild's report stays with its task.
    expect(await agentChatReportTarget(taskSession)).toBe(taskSession);
    const other = crypto.randomUUID();
    expect(await agentChatReportTarget(other)).toBe(other);
  });
});


describe('sweep', () => {
  test('a run whose session ended without a notice settles, and its run and task move up (updated_at)', async () => {
    const ended = crypto.randomUUID();
    await insertSession(ended, chatSession, { notify_parent: true, spawned_by_session: chatSession });
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: ended, parentSessionId: chatSession, brief: 'File the receipts.', notifyParent: true });
    await db.update(projectSessions).set({ status: 'completed' }).where(eq(projectSessions.sessionId, ended));
    const [task] = await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, ended));
    const now = new Date(Date.now() + 60_000);
    expect((await sweepStaleAgentChatRuns(now)).settled).toBeGreaterThanOrEqual(1);
    const run = await runOf(ended);
    expect(run).toMatchObject({ status: 'done', report: null });
    expect(run.finishedAt?.toISOString()).toBe(now.toISOString());
    expect(run.updatedAt.toISOString()).toBe(now.toISOString());
    const [after] = await db.select().from(agentChatTasks).where(eq(agentChatTasks.taskId, task!.taskId));
    expect(after!.updatedAt.toISOString()).toBe(now.toISOString());
  });
});
