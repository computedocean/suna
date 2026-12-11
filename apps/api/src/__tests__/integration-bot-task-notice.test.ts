/**
 * Integration test (real local PostgreSQL): what a Bot task's turn end does
 * (`projects/subagent-notice.ts` with flag `kortix_bot`), and the push line of
 * a Bot chat turn a reminder fired (`reminderReportLine`).
 *
 * Real: the session, chat, run and task rows, the settle write and the
 * notice row, a reminder row. Stubbed: the stored log (`readSessionLogPage` answers a fixed
 * page), the drain kick and the notifier (it records the event).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as realLogRead from '../projects/session-log-read';
import * as realDrain from '../projects/session-lifecycle/drain';
import * as realSessionPush from '../notifications/session-push';
import type { SessionPushEvent } from '../notifications/session-push';
import { logPageOf, type LogTurnMessage } from './helpers/log-page';

let transcript: LogTurnMessage[] = [];
const pushed: SessionPushEvent[] = [];
mock.module('../projects/session-log-read', () => ({ ...realLogRead, readSessionLogPage: async () => logPageOf(transcript) }));
mock.module('../projects/session-lifecycle/drain', () => ({ ...realDrain, drainSessionLifecycleQueue: async () => undefined }));
mock.module('../notifications/session-push', () => ({
  ...realSessionPush,
  notifySessionEvent: async (event: SessionPushEvent) => {
    pushed.push(event);
    return { reason: 'delivered', recipients: event.recipients ?? [] };
  },
}));

const { db } = await import('../shared/db');
const { accounts, projectSessions, projects, sessionLifecycleCommands } = await import('@kortix/db');
const { agentChatRuns, agentChatTasks, agentChats } = await import('@kortix/db/schema');
const { and, eq } = await import('drizzle-orm');
const { notifyParentOfSubagentTurn } = await import('../projects/subagent-notice');
const { recordAgentChatChildRun } = await import('../projects/lib/agent-bots/runs');
const { reminderReportLine } = await import('../projects/lib/notification-recipients');
const { insertSessionReminder, newReminderId, reminderSpec } = await import('../projects/lib/session-reminders');

const FLAGS = { experimental: { kortix_bot: true } };
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const PERSON = crypto.randomUUID();
const REPLACED_CHAT = crypto.randomUUID();
const CHAT = crypto.randomUUID();
const TASK_SESSION = crypto.randomUUID();
let chatId = '';

async function insertSession(sessionId: string, parentSessionId: string | null, metadata: Record<string, unknown> = {}) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    agentName: 'ledger',
    status: 'running',
    createdBy: PERSON,
    visibility: 'private',
    spaceId: null,
    metadata,
    parentSessionId,
  });
}

const noticeRows = async (sessionId: string) =>
  db
    .select({ key: sessionLifecycleCommands.idempotencyKey })
    .from(sessionLifecycleCommands)
    .where(and(eq(sessionLifecycleCommands.sessionId, sessionId), eq(sessionLifecycleCommands.commandType, 'continue_session')));

beforeAll(async () => {
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-task-notice-test' });
  await db.insert(projects).values({ splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'bot-task-notice', repoUrl: 'https://example.invalid/r.git', metadata: FLAGS });
  await insertSession(REPLACED_CHAT, null);
  await insertSession(CHAT, null);
  // The chat started the task in its first session, then rotated to `CHAT`.
  const [chat] = await db.insert(agentChats).values({ projectId: PROJECT, agentName: 'ledger', userId: PERSON, currentSessionId: REPLACED_CHAT }).returning();
  chatId = chat!.chatId;
  await db.insert(agentChatRuns).values([
    { chatId, sessionId: REPLACED_CHAT, trigger: 'chat', requestedByUserId: PERSON, title: 'Chat with Ledger', status: 'done' },
    { chatId, sessionId: CHAT, trigger: 'chat', requestedByUserId: PERSON, title: 'Chat with Ledger' },
  ]);
  await insertSession(TASK_SESSION, REPLACED_CHAT, { notify_parent: true, spawned_by_session: REPLACED_CHAT, custom_name: 'Total the invoices' });
  await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: TASK_SESSION, parentSessionId: REPLACED_CHAT, brief: 'Total the invoices.', notifyParent: true });
  await db.update(agentChats).set({ currentSessionId: CHAT, generation: 1 }).where(eq(agentChats.chatId, chatId));
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

beforeEach(() => {
  pushed.length = 0;
});

describe('a Bot task turn end', () => {
  test('writes the report and its files, tells the current chat session, and pushes the first line to its person', async () => {
    const [task] = await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, TASK_SESSION));
    expect(task).toMatchObject({ origin: 'bot', state: 'started' });
    transcript = [msg('user', 'Total the invoices.'), msg('assistant', '## The total is 1,200.\nThe sheet is /drives/me/Ledger/total.csv.')];
    expect(await notifyParentOfSubagentTurn({ sessionId: TASK_SESSION, status: 'idle', turnMessageId: 'turn_1' })).toBe(true);

    const [run] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, TASK_SESSION));
    expect(run).toMatchObject({
      status: 'done',
      report: '## The total is 1,200.\nThe sheet is /drives/me/Ledger/total.csv.',
      outputs: [{ path: '/drives/me/Ledger/total.csv', kind: 'csv' }],
    });
    // The chat replaced the session that started the task: the report reaches its current session.
    expect((await noticeRows(CHAT)).map((row) => row.key)).toEqual([`subagent-finished:${TASK_SESSION}:turn_1`]);
    expect(await noticeRows(REPLACED_CHAT)).toEqual([]);

    await Bun.sleep(0);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ type: 'completion', sessionId: TASK_SESSION, projectId: PROJECT, recipients: [PERSON], body: 'The total is 1,200.' });
    expect(pushed[0]!.turnMessageId).toStartWith(`task-ready:${run!.runId}:`);
  });

  test('a turn that armed a reminder settles done but sends no ready push: the task is Scheduled', async () => {
    const scheduling = crypto.randomUUID();
    await insertSession(scheduling, CHAT, { notify_parent: true, spawned_by_session: CHAT });
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: scheduling, parentSessionId: CHAT, brief: 'Remind me at 4 PM to call.', notifyParent: true });
    const now = new Date();
    const firstFireAt = new Date(now.getTime() + 30 * 60_000);
    const spec = reminderSpec({
      id: newReminderId(),
      sessionId: scheduling,
      agent: 'ledger',
      draft: { prompt: 'Call the vendor.', name: null, everySeconds: null, cron: null, timezone: 'UTC', firstFireAt },
      now,
    });
    await insertSessionReminder({ projectId: PROJECT, spec, createdBy: PERSON, firstFireAt, now });
    transcript = [msg('user', 'Remind me at 4 PM to call.'), msg('assistant', 'I will remind you at 4 PM.')];
    await notifyParentOfSubagentTurn({ sessionId: scheduling, status: 'idle', turnMessageId: 'turn_s' });
    const [run] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, scheduling));
    expect(run).toMatchObject({ status: 'done', report: 'I will remind you at 4 PM.' });
    await Bun.sleep(0);
    expect(pushed).toEqual([]);
  });

  test('a failed turn settles failed and pushes nothing', async () => {
    const failing = crypto.randomUUID();
    await insertSession(failing, CHAT, { notify_parent: true, spawned_by_session: CHAT });
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: failing, parentSessionId: CHAT, brief: 'Book the room.', notifyParent: true });
    transcript = [msg('user', 'Book the room.'), msg('assistant', 'No room was free.', { name: 'APIError', message: 'upstream failed' })];
    await notifyParentOfSubagentTurn({ sessionId: failing, status: 'error', errorInfo: { name: 'APIError', message: 'upstream failed' }, turnMessageId: 'turn_f' });
    const [run] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, failing));
    expect(run).toMatchObject({ status: 'failed', report: 'No room was free.' });
    await Bun.sleep(0);
    expect(pushed).toEqual([]);
  });
});

describe('the push line of a Bot chat turn', () => {
  async function prompt(sessionId: string, source: string, wireMessageId: string) {
    await db.insert(sessionLifecycleCommands).values({
      accountId: ACCOUNT,
      projectId: PROJECT,
      sessionId,
      commandType: 'continue_session',
      source,
      idempotencyKey: `test:${wireMessageId}`,
      payload: { wireMessageId, text: 'Reminder' },
    });
  }

  test("a reminder's turn in a Bot chat says the answer's first line; a person's turn or another session says nothing", async () => {
    transcript = [msg('user', 'Reminder: call the vendor'), msg('assistant', '**Call the vendor** about the late invoice.\nTheir number is in the sheet.')];
    await prompt(CHAT, 'trigger:reminder', 'wire_r1');
    expect(await reminderReportLine(CHAT, 'wire_r1')).toBe('Call the vendor about the late invoice.');
    await prompt(CHAT, 'ui', 'wire_p1');
    expect(await reminderReportLine(CHAT, 'wire_p1')).toBeNull();
    expect(await reminderReportLine(CHAT, null)).toBeNull();
    await prompt(TASK_SESSION, 'trigger:reminder', 'wire_r2');
    expect(await reminderReportLine(TASK_SESSION, 'wire_r2')).toBeNull();
  });
});

function msg(role: LogTurnMessage['role'], text: string, error: LogTurnMessage['error'] = null): LogTurnMessage {
  return { role, text, error };
}
