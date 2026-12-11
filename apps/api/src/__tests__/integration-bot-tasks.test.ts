/**
 * Integration test (real local DB, real routes, real git): Bot tasks v1 (flag
 * `kortix_bot`, projects/lib/agent-bots/tasks.ts).
 *
 * People: OWNER (account owner), A and B (members with a grant on `ledger`).
 *
 * - Create (session creates faked: the real ones need a model and a sandbox):
 *   a child session of A's chat session, keyed `taskSessionKey(chat_id, task_id)`; a
 *   repeat with the same `task_id` returns the same task and makes no second
 *   session; one hidden note goes into the chat.
 * - A background child of the chat session is a Bot-started task.
 * - List and get derive the status: working, needs you (an open question),
 *   ready for review (the run settled done), scheduled (an active reminder).
 * - PATCH: done (the session's reminders switch off), re-open (`started`, the
 *   reminders its close switched off come back),
 *   rename, archive. Another person's task is `404 bot_task_not_found`.
 * - Needs you lists A's ready task as `task_ready`; a done task leaves it, and
 *   so do the open asks of a done task (Needs you and GET /asks); a re-open brings them back.
 * - Flag off: `403 feature_disabled`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, projectMembers, projectSessionRuntimeContexts, projectSessions, projectTriggerRuntime, projects, sessionLifecycleCommands, sessionPendingQuestions } from '@kortix/db';
import { agentChatRuns, agentChatTasks, agentChats } from '@kortix/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { app } from '../index';
import { actorForUser } from '../iam/actor';
import type { AgentChatDeps } from '../projects/lib/agent-bots/chat';
import { grantBotToPerson } from '../projects/lib/agent-bots/grants';
import { finishAgentChatRun, recordAgentChatChildRun } from '../projects/lib/agent-bots/runs';
import { AGENT_CHAT_VERSION_CONTEXT_KEY } from '../projects/lib/agent-bots/session-hooks';
import { createAgentChatTask, taskSessionKey, type BotTaskDeps } from '../projects/lib/agent-bots/tasks';
import { AgentBotPassthroughError, type BotActor } from '../projects/lib/agent-bots/types';
import { insertSessionReminder, newReminderId, reminderSpec } from '../projects/lib/session-reminders';
import { invalidateIamCacheForProjectResources } from '../iam/cache-invalidation';
import { deleteResourceGrant, listResourceGrants } from '../iam/resource-grants';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream, type LocalGitUpstream } from './helpers/local-git-upstream';

const MANIFEST = `kortix_version: 3
default_agent: ledger
project:
  name: bot-tasks
agents:
  ledger:
    title: Ledger
    description: Keeps the books.
    primary: true
    prompt: You keep the books.
    tools: "*"
`;

const FLAGS = { experimental: { kortix_bot: true } };
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const FLAG_OFF_PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const A = crypto.randomUUID();
const B = crypto.randomUUID();
const USERS = [OWNER, A, B];
const keys: Record<string, string> = {};
let upstream: LocalGitUpstream;

async function req(method: string, path: string, userId: string, body?: unknown, project = PROJECT) {
  const res = await app.request(`/v1/projects/${project}${path}`, {
    method,
    headers: { Authorization: `Bearer ${keys[userId]}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

beforeAll(async () => {
  upstream = createLocalGitUpstream('bot-tasks', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-tasks-test' });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'bot-tasks', repoUrl: upstream.repoUrl, metadata: FLAGS },
    { splitPending: true, projectId: FLAG_OFF_PROJECT, accountId: ACCOUNT, name: 'bot-tasks-off', repoUrl: upstream.repoUrl, metadata: {} },
  ]);
  for (const id of USERS) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    ...[A, B].map((userId) => ({ userId, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false })),
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: OWNER, projectRole: 'manager' as const },
    ...[A, B].map((userId) => ({ accountId: ACCOUNT, projectId: PROJECT, userId, projectRole: 'member' as const })),
    { accountId: ACCOUNT, projectId: FLAG_OFF_PROJECT, userId: A, projectRole: 'member' as const },
  ]);
  for (const userId of [A, B]) await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId, grantedBy: OWNER });
  for (const id of USERS) {
    keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'bot-tasks-test', agentGrant: null as any })).secretKey;
  }
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

const projectRow = async () => (await db.select().from(projects).where(eq(projects.projectId, PROJECT)))[0]!;
const actorOf = (userId: string): BotActor => ({ userId, iam: actorForUser(userId, ACCOUNT), mayWriteAgents: false, sessionId: null, sessionBound: false });

async function insertSession(sessionId: string, userId: string, parentSessionId: string | null, metadata: Record<string, unknown> = {}) {
  await db.insert(projectSessions).values({
    sessionId,
    accountId: ACCOUNT,
    projectId: PROJECT,
    branchName: sessionId,
    agentName: 'ledger',
    status: 'running',
    createdBy: userId,
    visibility: 'private',
    spaceId: null,
    metadata,
    parentSessionId,
  });
}

/** The chat create, faked: one session per idempotency key. */
const chatByKey = new Map<string, string>();
const chatDeps: AgentChatDeps = {
  createSession: (async (command: { idempotencyKey?: string | null; userId: string }) => {
    let sessionId = chatByKey.get(command.idempotencyKey!);
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      chatByKey.set(command.idempotencyKey!, sessionId);
      await insertSession(sessionId, command.userId, null);
      const context = { [AGENT_CHAT_VERSION_CONTEXT_KEY]: 'v-test' };
      await db.insert(projectSessionRuntimeContexts).values({ sessionId, context, byteSize: JSON.stringify(context).length });
    }
    return { row: { sessionId } };
  }) as unknown as NonNullable<AgentChatDeps['createSession']>,
  stopSession: (async () => ({ status: 200 })) as never,
  holdsLiveTurn: async () => false,
};

/** The task session create, faked as session create does it: the child row, then the child run linked to the task. */
const taskByKey = new Map<string, string>();
const taskCreates: string[] = [];
const taskDeps: BotTaskDeps = {
  chat: chatDeps,
  createSession: (async (command: { idempotencyKey?: string | null; userId: string; callerSessionId?: string | null; botTaskId?: string | null; body: Record<string, unknown> }) => {
    const key = command.idempotencyKey!;
    taskCreates.push(key);
    let sessionId = taskByKey.get(key);
    if (!sessionId) {
      sessionId = crypto.randomUUID();
      taskByKey.set(key, sessionId);
      await insertSession(sessionId, command.userId, command.callerSessionId ?? null, { notify_parent: true, spawned_by_session: command.callerSessionId });
      await recordAgentChatChildRun({
        projectMetadata: FLAGS,
        sessionId,
        parentSessionId: command.callerSessionId!,
        brief: String(command.body.initial_prompt ?? ''),
        notifyParent: true,
        botTaskId: command.botTaskId ?? null,
      });
    }
    return { row: { sessionId } };
  }) as never,
};

const TASK = crypto.randomUUID();
let taskSession = '';
let chatSession = '';

describe('create', () => {
  test('a task starts in a child session of the chat session, keyed by its chat and task ids, with one hidden note', async () => {
    const task = await createAgentChatTask(await projectRow(), actorOf(A), 'ledger', { task_id: TASK, title: 'Total the invoices', brief: 'Total the invoices of last month.' }, taskDeps);
    expect(task).toMatchObject({ kind: 'task', task_id: TASK, bot_id: 'ledger', title: 'Total the invoices', state: 'started', origin: 'person', status: 'working' });
    taskSession = task.session_id!;
    const [row] = await db.select().from(agentChatTasks).where(eq(agentChatTasks.taskId, TASK));
    // The key hashes in the private chat id: it is not the client's task id.
    expect(taskCreates).toEqual([taskSessionKey(row!.chatId, TASK)]);
    expect(taskCreates[0]).not.toContain(TASK);
    const [chat] = await db.select().from(agentChats).where(eq(agentChats.chatId, row!.chatId));
    chatSession = chat!.currentSessionId!;
    expect(chat).toMatchObject({ userId: A, agentName: 'ledger' });
    expect(row).toMatchObject({ sessionId: taskSession, brief: 'Total the invoices of last month.' });
    const [run] = await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, taskSession));
    expect(run).toMatchObject({ runId: row!.runId, parentSessionId: chatSession, trigger: 'child', status: 'running' });
    const notes = await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `agent-task-note:${chatSession}:${TASK}`));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.sessionId).toBe(chatSession);
    expect(JSON.stringify(notes[0]!.payload)).toContain(TASK);
    // A person's task is no Bot-started task too.
    expect(await db.select().from(agentChatTasks).where(eq(agentChatTasks.chatId, row!.chatId))).toHaveLength(1);
  });

  test('a repeat with the same task_id returns the same task: no second row, session or note', async () => {
    const again = await createAgentChatTask(await projectRow(), actorOf(A), 'ledger', { task_id: TASK, title: 'Total the invoices' }, taskDeps);
    expect(again.task_id).toBe(TASK);
    expect(again.session_id).toBe(taskSession);
    expect(taskCreates).toHaveLength(1);
    expect(await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `agent-task-note:${chatSession}:${TASK}`))).toHaveLength(1);
  });

  test("a task_id of another person's chat is 409 bot_task_exists", async () => {
    const error = await createAgentChatTask(await projectRow(), actorOf(B), 'ledger', { task_id: TASK, title: 'Mine now' }, taskDeps).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 409, code: 'bot_task_exists' });
  });

  test('the chat cap answers 409 bot_task_limit with retry_at, and keeps no task', async () => {
    const id = crypto.randomUUID();
    const capped: BotTaskDeps = {
      chat: chatDeps,
      createSession: (async () => ({ error: { status: 429, body: { error: 'cap', code: 'CHILD_SESSION_LIMIT' } } })) as never,
    };
    const error = await createAgentChatTask(await projectRow(), actorOf(A), 'ledger', { task_id: id, title: 'One more' }, capped).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentBotPassthroughError);
    expect((error as AgentBotPassthroughError).status).toBe(409);
    expect((error as AgentBotPassthroughError).body).toMatchObject({ code: 'bot_task_limit', retry_at: expect.any(String) });
    expect(await db.select().from(agentChatTasks).where(eq(agentChatTasks.taskId, id))).toHaveLength(0);
  });

  test("a background child of the chat session is a Bot-started task; a grandchild stays a run", async () => {
    // The test chat create stamps a version the real stamp differs from, so a later open rotated the chat: read its session now.
    const [chat] = await db.select().from(agentChats).where(and(eq(agentChats.projectId, PROJECT), eq(agentChats.agentName, 'ledger'), eq(agentChats.userId, A)));
    const earlier = chatSession;
    chatSession = chat!.currentSessionId!;
    if (earlier !== chatSession) {
      // A child of a replaced chat session is a run, never a task.
      const stale = crypto.randomUUID();
      await insertSession(stale, A, earlier, { notify_parent: true });
      await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: stale, parentSessionId: earlier, brief: 'Old work.', notifyParent: true });
      expect(await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, stale))).toHaveLength(0);
    }
    const child = crypto.randomUUID();
    await insertSession(child, A, chatSession, { notify_parent: true });
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: child, parentSessionId: chatSession, brief: 'Draft the weekly update. Keep it short.', notifyParent: true });
    const [botTask] = await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, child));
    expect(botTask).toMatchObject({ origin: 'bot', state: 'started', title: 'Draft the weekly update.', createdBySessionId: chatSession });
    const grandchild = crypto.randomUUID();
    await insertSession(grandchild, A, child, { notify_parent: true });
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: grandchild, parentSessionId: child, brief: 'Look up the dates.', notifyParent: true });
    expect(await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, grandchild))).toHaveLength(0);
    expect(await db.select().from(agentChatRuns).where(eq(agentChatRuns.sessionId, grandchild))).toHaveLength(1);
    // Archived here, so the rest of the file reads one open task.
    expect((await req('PATCH', `/bot-tasks/${botTask!.taskId}`, A, { state: 'archived' })).body).toMatchObject({ status: 'archived' });
  });
});

describe('list and get derive the status', () => {
  test('a running task lists as working, with its counts', async () => {
    const res = await req('GET', '/bot-tasks', A);
    expect(res.status).toBe(200);
    expect(res.body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([TASK]);
    expect(res.body.tasks[0]).toMatchObject({ status: 'working', session_id: taskSession, steps: [], current_step: null });
    expect(res.body.counts).toEqual({ needs_you: 0, ready: 0, working: 1, scheduled: 0 });
    expect((await req('GET', '/bot-tasks?bot=other', A)).body.tasks).toEqual([]);
    expect((await req('GET', '/bot-tasks?view=bad', A)).status).toBe(400);
  });

  test('an open question on the task session is needs_you; get lists its id', async () => {
    const [question] = await db
      .insert(sessionPendingQuestions)
      .values({ accountId: ACCOUNT, projectId: PROJECT, sessionId: taskSession, surfaceSessionId: taskSession, requestId: `q-${crypto.randomUUID()}`, questions: [{ question: 'Which month?', header: 'Month', options: [] }] })
      .returning();
    const list = await req('GET', '/bot-tasks', A);
    expect(list.body.tasks[0].status).toBe('needs_you');
    expect(list.body.counts).toMatchObject({ needs_you: 1, working: 0 });
    const detail = await req('GET', `/bot-tasks/${TASK}`, A);
    expect(detail.status).toBe(200);
    expect(detail.body.open_ask_ids).toEqual([`question:${question!.id}`]);
    // Mark as done takes the question out of Needs you and the open asks at once; a re-open brings it back.
    const askItem = `ask:question:${question!.id}`;
    const hasAsk = async () => ({
      feed: (await req('GET', '/needs-you', A)).body.items.some((entry: { id: string }) => entry.id === askItem),
      asks: (await req('GET', '/asks', A)).body.asks.some((ask: { id: string }) => ask.id === `question:${question!.id}`),
    });
    expect(await hasAsk()).toEqual({ feed: true, asks: true });
    expect((await req('PATCH', `/bot-tasks/${TASK}`, A, { state: 'done' })).body).toMatchObject({ status: 'done' });
    expect(await hasAsk()).toEqual({ feed: false, asks: false });
    expect((await req('PATCH', `/bot-tasks/${TASK}`, A, { state: 'started' })).body).toMatchObject({ status: 'needs_you' });
    expect(await hasAsk()).toEqual({ feed: true, asks: true });
    await db.update(sessionPendingQuestions).set({ answeredAt: new Date().toISOString() }).where(eq(sessionPendingQuestions.id, question!.id));
  });

  test('a settled run is ready for review, with its report summary and outputs', async () => {
    await db.update(agentChatRuns).set({ report: 'The total is 1,200. Two invoices had no date.', outputs: [{ path: '/drives/me/total.csv', kind: 'file' }] }).where(eq(agentChatRuns.sessionId, taskSession));
    await finishAgentChatRun(taskSession, 'done');
    const list = await req('GET', '/bot-tasks', A);
    expect(list.body.tasks[0]).toMatchObject({ status: 'ready_for_review', summary: 'The total is 1,200.' });
    expect(list.body.counts).toEqual({ needs_you: 0, ready: 1, working: 0, scheduled: 0 });
    const detail = await req('GET', `/bot-tasks/${TASK}`, A);
    expect(detail.body).toMatchObject({ report: 'The total is 1,200. Two invoices had no date.', outputs: [{ path: '/drives/me/total.csv', kind: 'file' }], reminders: [], open_ask_ids: [] });
  });

  test("Needs you lists the caller's ready task as task_ready, for that person only", async () => {
    const mine = await req('GET', '/needs-you', A);
    expect(mine.status).toBe(200);
    const item = mine.body.items.find((entry: { id: string }) => entry.id === `task:${TASK}`);
    expect(item).toMatchObject({ kind: 'task_ready', bot_id: 'ledger', title: 'Total the invoices', detail: 'The total is 1,200.', session_id: taskSession, href: `/tasks?task=${TASK}` });
    expect(mine.body.failed_sources ?? []).toEqual([]);
    const theirs = await req('GET', '/needs-you', B);
    expect(theirs.body.items.some((entry: { id: string }) => entry.id === `task:${TASK}`)).toBe(false);
  });

  test('a Bot the person may no longer use: its ready task leaves Needs you, as it leaves the task routes', async () => {
    const grant = (await listResourceGrants(PROJECT)).find((row) => row.resourceType === 'agent' && row.resourceId === 'ledger' && row.principalId === A);
    await deleteResourceGrant(grant!.grantId, PROJECT, ACCOUNT);
    invalidateIamCacheForProjectResources(PROJECT);
    try {
      expect((await req('GET', `/bot-tasks/${TASK}`, A)).status).toBe(404);
      const feed = await req('GET', '/needs-you', A);
      expect(feed.status).toBe(200);
      expect(feed.body.items.some((entry: { id: string }) => entry.id === `task:${TASK}`)).toBe(false);
    } finally {
      await grantBotToPerson({ accountId: ACCOUNT, projectId: PROJECT, slug: 'ledger', userId: A, grantedBy: OWNER });
      invalidateIamCacheForProjectResources(PROJECT);
    }
    expect((await req('GET', '/needs-you', A)).body.items.some((entry: { id: string }) => entry.id === `task:${TASK}`)).toBe(true);
  });

  test('an active reminder on the task session makes it scheduled, with next_at', async () => {
    const id = newReminderId();
    const firstFireAt = new Date(Date.now() + 60 * 60_000);
    const now = new Date();
    const spec = reminderSpec({
      id,
      sessionId: taskSession,
      agent: 'ledger',
      draft: { prompt: 'Send the total.', name: null, everySeconds: null, cron: null, timezone: 'UTC', firstFireAt },
      now,
    });
    await insertSessionReminder({ projectId: PROJECT, spec, createdBy: A, firstFireAt, now });
    const list = await req('GET', '/bot-tasks?view=scheduled', A);
    expect(list.body.tasks.map((task: { task_id: string; status: string }) => [task.task_id, task.status])).toEqual([[TASK, 'scheduled']]);
    expect(list.body.tasks[0].next_at).toBe(firstFireAt.toISOString());
    expect(list.body.counts).toMatchObject({ scheduled: 1, ready: 0 });
  });
});

describe('update', () => {
  test('done closes the task and switches off its active reminders', async () => {
    const res = await req('PATCH', `/bot-tasks/${TASK}`, A, { state: 'done' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'done', state: 'done', done_at: expect.any(String) });
    const reminders = await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, PROJECT), eq(projectTriggerRuntime.sessionId, taskSession)));
    expect(reminders.map((row) => row.enabled)).toEqual([false]);
    expect((await req('GET', '/bot-tasks', A)).body.tasks).toEqual([]);
    expect((await req('GET', '/bot-tasks?view=done', A)).body.tasks.map((task: { task_id: string }) => task.task_id)).toEqual([TASK]);
    const needsYou = await req('GET', '/needs-you', A);
    expect(needsYou.body.items.some((entry: { id: string }) => entry.id === `task:${TASK}`)).toBe(false);
    expect(needsYou.body.resolved_today.some((entry: { id: string }) => entry.id === `task:${TASK}`)).toBe(true);
  });

  test('started re-opens it without a new turn and turns its reminder back on, with its next fire: scheduled again', async () => {
    const [off] = await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, PROJECT), eq(projectTriggerRuntime.sessionId, taskSession)));
    expect(off!.nextFireAt).not.toBeNull();
    const res = await req('PATCH', `/bot-tasks/${TASK}`, A, { state: 'started' });
    expect(res.body).toMatchObject({ status: 'scheduled', state: 'started', done_at: null, next_at: off!.nextFireAt!.toISOString() });
    const [on] = await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, PROJECT), eq(projectTriggerRuntime.sessionId, taskSession)));
    expect(on).toMatchObject({ enabled: true, nextFireAt: off!.nextFireAt });
  });

  test('a rename keeps the status; an empty body is 400', async () => {
    expect((await req('PATCH', `/bot-tasks/${TASK}`, A, { title: 'Total the March invoices' })).body).toMatchObject({ title: 'Total the March invoices', status: 'scheduled' });
    expect((await req('PATCH', `/bot-tasks/${TASK}`, A, {})).status).toBe(400);
  });

  test('archive closes it', async () => {
    expect((await req('PATCH', `/bot-tasks/${TASK}`, A, { state: 'archived' })).body).toMatchObject({ status: 'archived', archived_at: expect.any(String) });
    expect((await req('GET', '/bot-tasks', A)).body.counts).toEqual({ needs_you: 0, ready: 0, working: 0, scheduled: 0 });
  });
});

describe('access', () => {
  test("another person's task is 404 bot_task_not_found, to read and to change", async () => {
    expect((await req('GET', `/bot-tasks/${TASK}`, B)).body).toMatchObject({ code: 'bot_task_not_found' });
    const res = await req('PATCH', `/bot-tasks/${TASK}`, B, { state: 'done' });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'bot_task_not_found' });
    expect((await req('GET', '/bot-tasks/not-a-uuid', A)).status).toBe(404);
    expect((await req('GET', '/bot-tasks', B)).body.tasks).toEqual([]);
  });

  test('flag off: 403 feature_disabled on every task route', async () => {
    const off = (method: string, path: string, body?: unknown) => req(method, path, A, body, FLAG_OFF_PROJECT);
    expect((await off('GET', '/bot-tasks')).status).toBe(403);
    expect((await off('GET', `/bot-tasks/${TASK}`)).status).toBe(403);
    expect((await off('POST', '/bots/ledger/tasks', { task_id: crypto.randomUUID(), title: 'x' })).status).toBe(403);
    expect((await off('PATCH', `/bot-tasks/${TASK}`, { state: 'done' })).status).toBe(403);
  });

  test('a create body with an attachment or no title is 400 bot_invalid', async () => {
    expect((await req('POST', '/bots/ledger/tasks', A, { task_id: crypto.randomUUID(), title: '' })).body).toMatchObject({ code: 'bot_invalid' });
    expect((await req('POST', '/bots/ledger/tasks', A, { task_id: crypto.randomUUID(), title: 'x', attachment_ids: ['a'] })).status).toBe(400);
  });
});
