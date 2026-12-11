/**
 * Integration test (real local DB, real routes, real git): the DM of a Bot
 * chat (flag `kortix_bot`, projects/lib/agent-bots/messages.ts).
 *
 * People: OWNER (account owner), A (a member with a grant on `ledger` and a
 * chat with it), B (a member with a grant and no chat).
 *
 * - A person's prompt into the chat session (`POST …/prompts`) is stored once,
 *   keyed on the prompt's id, also when the client retries it. A prompt into a
 *   task session is no DM message.
 * - The chat session and a task session of the chat post with their own token
 *   (`POST …/sessions/:id/chat-messages`, `kortix board post`). Another
 *   session's token is `403 bot_forbidden`; a session that is no part of a
 *   chat is `404 bot_not_found`. A retry with the same `message_id` is one row.
 * - History: oldest first, paged back by `seq` (`before`, `limit`,
 *   `has_more`), filtered by `q`. The person reads the same DM through
 *   `GET /bots/:botId/messages`; B has no chat (`404`).
 * - The turn-end post (`autoPostTurnReply`, the Slack rule): one auto row
 *   with the final text when the agent posted nothing; none when it posted the
 *   same text this turn; one when it posted other text; none for a task
 *   session; one per turn when the end is sent again; one for an aborted or
 *   failed turn that wrote text, also when a computer stop ended it and the
 *   text is read from the stored log.
 * - A person prompting through an OAuth token joins the DM; the chat
 *   session's own token does not.
 * - `seq` is strictly increasing with no gap, also under concurrent posts.
 * - The sidebar row reads the DM: the last message and the unread mark.
 * - Flag off: `403 feature_disabled`, and nothing stored.
 *
 * Stubbed: session creates (the real ones need a model and a sandbox) and the
 * drain kick of a prompt (it would deliver to a box).
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import * as realDrain from '../projects/session-lifecycle/drain';

mock.module('../projects/session-lifecycle/drain', () => ({ ...realDrain, drainSessionLifecycleQueue: async () => undefined }));
// The stored session log's last answer. Null (no log) unless a test sets it.
import * as realLastAnswer from '../projects/lib/session-last-answer';
let storedAnswer: string | null = null;
mock.module('../projects/lib/session-last-answer', () => ({
  ...realLastAnswer,
  readLastTurnAnswer: async () => (storedAnswer === null ? null : { id: 'msg_stored', text: storedAnswer, error: null }),
}));

const { accountMembers, accounts, oauthAccessTokens, oauthClients, projectMembers, projectSessionRuntimeContexts, projectSessions, projects, sessionSandboxes } = await import('@kortix/db');
const { agentChatMessages, agentChatTasks, agentChats } = await import('@kortix/db/schema');
const { and, asc, eq, sql } = await import('drizzle-orm');
const { app } = await import('../index');
const { grantBotToPerson } = await import('../projects/lib/agent-bots/grants');
const { ensureAgentChat } = await import('../projects/lib/agent-bots/chat');
const { recordAgentChatChildRun } = await import('../projects/lib/agent-bots/runs');
const { AGENT_CHAT_VERSION_CONTEXT_KEY } = await import('../projects/lib/agent-bots/session-hooks');
const { autoPostMessageId, autoPostTurnReply, insertPersonMessage, postStoppedTurnReplies } = await import('../projects/lib/agent-bots/messages');
const { createAccountToken } = await import('../repositories/account-tokens');
const { hashSecretKey } = await import('../shared/crypto');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
import type { AgentChatDeps } from '../projects/lib/agent-bots/chat';
import type { LocalGitUpstream } from './helpers/local-git-upstream';

const MANIFEST = `kortix_version: 3
default_agent: ledger
project:
  name: bot-messages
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

let chatSession = '';
let chatId = '';
let taskSession = '';
let taskId = '';
let plainSession = '';

async function req(method: string, path: string, key: string, body?: unknown, project = PROJECT) {
  const res = await app.request(`/v1/projects/${project}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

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

/** A session's own token, as its box holds it: the token is active while the session's box is. */
async function sessionKey(sessionId: string) {
  await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId: ACCOUNT, projectId: PROJECT, status: 'active', config: {}, metadata: {} });
  return (await createAccountToken({ accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId, name: 'bot-messages-session' })).secretKey;
}

const rowsOf = async () => db.select().from(agentChatMessages).where(eq(agentChatMessages.chatId, chatId)).orderBy(asc(agentChatMessages.seq));

/** A person's prompt through the real route, as web, mobile and the CLI send it. */
const prompt = (sessionId: string, text: string, clientMessageId = crypto.randomUUID(), parts: unknown[] = [{ type: 'text', text }]) =>
  req('POST', `/sessions/${sessionId}/prompts`, keys[A]!, { client_message_id: clientMessageId, parts });

beforeAll(async () => {
  upstream = createLocalGitUpstream('bot-messages', { 'kortix.yaml': MANIFEST });
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-messages-test' });
  await db.insert(projects).values([
    { splitPending: true, projectId: PROJECT, accountId: ACCOUNT, name: 'bot-messages', repoUrl: upstream.repoUrl, metadata: FLAGS },
    { splitPending: true, projectId: FLAG_OFF_PROJECT, accountId: ACCOUNT, name: 'bot-messages-off', repoUrl: upstream.repoUrl, metadata: {} },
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
    keys[id] = (await createAccountToken({ accountId: ACCOUNT, userId: id, name: 'bot-messages-test', agentGrant: null as any })).secretKey;
  }

  // A's chat with ledger, a task session it started, and a session that is no part of a chat.
  const project = (await db.select().from(projects).where(eq(projects.projectId, PROJECT)))[0]!;
  chatSession = (await ensureAgentChat(project, A, { slug: 'ledger', name: 'Ledger', version: 'v-test' }, chatDeps)).session_id!;
  chatId = (await db.select().from(agentChats).where(eq(agentChats.currentSessionId, chatSession)))[0]!.chatId;
  taskSession = crypto.randomUUID();
  await insertSession(taskSession, A, chatSession, { notify_parent: true, spawned_by_session: chatSession });
  await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: taskSession, parentSessionId: chatSession, brief: 'Total the invoices.', notifyParent: true });
  taskId = (await db.select().from(agentChatTasks).where(eq(agentChatTasks.sessionId, taskSession)))[0]!.taskId;
  plainSession = crypto.randomUUID();
  await insertSession(plainSession, A, null);
  keys.chat = await sessionKey(chatSession);
  keys.task = await sessionKey(taskSession);
  keys.plain = await sessionKey(plainSession);
});

afterAll(async () => {
  await db.execute(sql`delete from kortix.session_lifecycle_commands where account_id = ${ACCOUNT}::uuid`);
  await db.execute(sql`delete from kortix.account_tokens where account_id = ${ACCOUNT}`);
  await db.delete(sessionSandboxes).where(eq(sessionSandboxes.accountId, ACCOUNT));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  for (const id of USERS) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  upstream.remove();
});

describe('person messages', () => {
  test("a prompt into the chat session is stored once, keyed on the prompt's id, also when the client retries it", async () => {
    const client = crypto.randomUUID();
    const sent = await prompt(chatSession, '  Total the March invoices.  ', client, [
      { type: 'text', text: 'Total the March invoices.' },
      { type: 'file', filename: 'march.csv', mime: 'text/csv', url: 'data:text/csv;base64,YSxiCg==' },
    ]);
    expect(sent.status).toBe(202);
    const again = await prompt(chatSession, 'Total the March invoices.', client);
    expect([again.status, again.body.deduped, again.body.prompt_id]).toEqual([200, true, sent.body.prompt_id]);
    const rows = await rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      messageId: sent.body.prompt_id,
      seq: 1,
      author: 'person',
      source: 'person',
      userId: A,
      sessionId: chatSession,
      taskId: null,
      text: 'Total the March invoices.',
      // A file by its name only: the part's URL is never stored.
      files: [{ path: 'march.csv', kind: 'csv' }],
    });
  });

  test('a prompt into a task session, or by a session token, is no DM message', async () => {
    expect((await prompt(taskSession, 'Use the April rate.')).status).toBe(202);
    const agentPrompt = await req('POST', `/sessions/${chatSession}/prompts`, keys.task!, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'From the task.' }] });
    expect(agentPrompt.status).toBeLessThan(300);
    expect(await rowsOf()).toHaveLength(1);
  });

  test('flag off: nothing is stored', async () => {
    const stored = await insertPersonMessage({
      projectId: PROJECT, projectMetadata: {}, sessionId: chatSession, userId: A, promptId: crypto.randomUUID(), text: 'x', parts: [],
    });
    expect(stored).toBeNull();
    expect(await rowsOf()).toHaveLength(1);
  });
});

describe('agent posts', () => {
  test('the chat session posts with its own token; a retry with the same message_id is the same row', async () => {
    const messageId = crypto.randomUUID();
    const body = { text: 'Which currency?', files: [{ path: '/workspace/out/total.CSV' }], message_id: messageId };
    const posted = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, body);
    expect(posted.status).toBe(201);
    expect(posted.body.message).toMatchObject({
      message_id: messageId,
      chat_id: chatId,
      seq: 2,
      author: 'agent',
      source: 'cli',
      user_id: null,
      session_id: chatSession,
      task_id: null,
      text: 'Which currency?',
      files: [{ path: '/workspace/out/total.CSV', kind: 'csv' }],
    });
    const again = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, body);
    expect([again.status, again.body.message.seq]).toEqual([201, 2]);
    expect(await rowsOf()).toHaveLength(2);
  });

  test('a task session of the chat posts to the same DM, with its run and task', async () => {
    const posted = await req('POST', `/sessions/${taskSession}/chat-messages`, keys.task!, { text: 'March total: 4,210 EUR.' });
    expect(posted.status).toBe(201);
    expect(posted.body.message).toMatchObject({ chat_id: chatId, seq: 3, author: 'agent', source: 'cli', session_id: taskSession, task_id: taskId });
    expect(posted.body.message.run_id).toEqual(expect.any(String));
  });

  test("another session's token is 403 bot_forbidden; a session that is no part of a chat is 404; a person is 403", async () => {
    const foreignToken = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.task!, { text: 'x' });
    expect([foreignToken.status, foreignToken.body.code]).toEqual([403, 'bot_forbidden']);
    const person = await req('POST', `/sessions/${chatSession}/chat-messages`, keys[A]!, { text: 'x' });
    expect([person.status, person.body.code]).toEqual([403, 'bot_forbidden']);
    const plain = await req('POST', `/sessions/${plainSession}/chat-messages`, keys.plain!, { text: 'x' });
    expect([plain.status, plain.body.code]).toEqual([404, 'bot_not_found']);
    const plainRead = await req('GET', `/sessions/${plainSession}/chat-messages`, keys.plain!);
    expect([plainRead.status, plainRead.body.code]).toEqual([404, 'bot_not_found']);
    const empty = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: '' });
    expect([empty.status, empty.body.code]).toEqual([400, 'bot_invalid']);
    // A message id of another message (here: the person's) is no retry.
    const [personRow] = await rowsOf();
    const taken = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'x', message_id: personRow!.messageId });
    expect([taken.status, taken.body.code]).toEqual([400, 'bot_invalid']);
    expect(await rowsOf()).toHaveLength(3);
  });

  test('a Bot with no Kortix API access (`kortix_permissions` none: workspace.read only) still posts to and reads its own DM', async () => {
    const off = (
      await createAccountToken({
        accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId: chatSession, name: 'bot-messages-off-grant',
        agentGrant: { agent: 'ledger', connectors: [], permissions: [] },
      })
    ).secretKey;
    const posted = await req('POST', `/sessions/${chatSession}/chat-messages`, off, { text: 'Posted with no Kortix API access.' });
    expect([posted.status, posted.body.code]).toEqual([201, undefined]);
    const read = await req('GET', `/sessions/${chatSession}/chat-messages?q=${encodeURIComponent('no Kortix API access')}`, off);
    expect([read.status, read.body.messages?.length]).toEqual([200, 1]);
    // Its task session writes its own plan the same way.
    const taskOff = (
      await createAccountToken({
        accountId: ACCOUNT, userId: A, projectId: PROJECT, sessionId: taskSession, name: 'bot-messages-off-grant-task',
        agentGrant: { agent: 'ledger', connectors: [], permissions: [] },
      })
    ).secretKey;
    const plan = await req('PUT', `/sessions/${taskSession}/plan`, taskOff, { steps: [{ title: 'Total the invoices', status: 'in_progress' }] });
    expect([plan.status, plan.body.code, plan.body.steps?.length]).toEqual([200, undefined, 1]);
  });

  test('flag off: 403 feature_disabled', async () => {
    const off = await req('GET', '/bots/ledger/messages', keys[A]!, undefined, FLAG_OFF_PROJECT);
    expect([off.status, off.body.code]).toEqual([403, 'feature_disabled']);
  });
});

describe('auto-post at turn end (the Slack rule)', () => {
  /** A person's prompt opens the turn: the floor of the already-posted check. */
  const openTurn = async (text: string) => expect((await prompt(chatSession, text)).status).toBe(202);
  const autoRows = async () => (await rowsOf()).filter((row) => row.source === 'auto');

  test('(a) the agent posted nothing: one auto row with the final text; the end sent again writes nothing', async () => {
    await openTurn('What did we spend on travel?');
    const before = (await autoRows()).length;
    const posted = await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: 'Travel: 1,180 EUR in March.', turnMessageId: 'msg_turn_a' });
    expect(posted).toMatchObject({ message_id: autoPostMessageId(chatSession, 'msg_turn_a'), author: 'agent', source: 'auto', session_id: chatSession, text: 'Travel: 1,180 EUR in March.' });
    expect(await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: 'Travel: 1,180 EUR in March.', turnMessageId: 'msg_turn_a' })).toBeNull();
    expect((await autoRows()).length).toBe(before + 1);
  });

  test('(b) the agent posted the same text this turn: no auto row', async () => {
    await openTurn('And on software?');
    const before = (await autoRows()).length;
    expect((await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'Software: 640 EUR.\n' })).status).toBe(201);
    // Whitespace differs; the text is the same.
    expect(await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: '  Software:   640 EUR. ', turnMessageId: 'msg_turn_b' })).toBeNull();
    expect((await autoRows()).length).toBe(before);
  });

  test('(c) the agent posted other text this turn (an interim post): one auto row with the final text', async () => {
    await openTurn('Compare both months.');
    const before = (await autoRows()).length;
    expect((await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'Reading both sheets now.' })).status).toBe(201);
    const posted = await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: 'April is 12% lower than March.', turnMessageId: 'msg_turn_c' });
    expect(posted?.text).toBe('April is 12% lower than March.');
    expect((await autoRows()).length).toBe(before + 1);
  });

  test('the same text posted in an earlier turn does not count for this one', async () => {
    await openTurn('Software again?');
    const posted = await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: 'Software: 640 EUR.', turnMessageId: 'msg_turn_e' });
    expect(posted?.text).toBe('Software: 640 EUR.');
  });

  test('(d) a task session, an end with no turn id and empty text post nothing', async () => {
    const before = (await rowsOf()).length;
    expect(await autoPostTurnReply({ sessionId: taskSession, status: 'idle', finalText: 'Task report.', turnMessageId: 'msg_turn_d' })).toBeNull();
    expect(await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: 'No id.', turnMessageId: null })).toBeNull();
    expect(await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: '   ', turnMessageId: 'msg_turn_g' })).toBeNull();
    expect(await autoPostTurnReply({ sessionId: plainSession, status: 'idle', finalText: 'Not a chat.', turnMessageId: 'msg_turn_h' })).toBeNull();
    expect((await rowsOf()).length).toBe(before);
  });

  test('(e) an aborted or failed turn that wrote text posts it: the person saw it stream; once per turn', async () => {
    await openTurn('Total May too.');
    const before = (await autoRows()).length;
    const posted = await autoPostTurnReply({ sessionId: chatSession, status: 'error', finalText: 'May so far: 2,300 EUR.', turnMessageId: 'msg_turn_f' });
    expect(posted).toMatchObject({ message_id: autoPostMessageId(chatSession, 'msg_turn_f'), source: 'auto', text: 'May so far: 2,300 EUR.' });
    expect(await autoPostTurnReply({ sessionId: chatSession, status: 'error', finalText: 'May so far: 2,300 EUR.', turnMessageId: 'msg_turn_f' })).toBeNull();
    // A failed turn with no text (and no stored log) posts nothing.
    expect(await autoPostTurnReply({ sessionId: chatSession, status: 'error', finalText: '', turnMessageId: 'msg_turn_i' })).toBeNull();
    expect((await autoRows()).length).toBe(before + 1);
  });

  test('(f) a turn a computer stop ended posts the text it wrote, read from the stored log; once, whichever end comes first', async () => {
    await openTurn('List three carriers.');
    const before = (await autoRows()).length;
    const turn = { token: 'tok_stop', state: 'active', runtimeSessionId: 'ses_stop', messageId: 'msg_turn_stop', startedAtMs: 1 };
    const metadata = { activeTurns: { tok_stop: turn, tok_none: { ...turn, token: 'tok_none', messageId: undefined } } };
    storedAnswer = '1. North Haul\n2. Blue Lane';
    try {
      await postStoppedTurnReplies(chatSession, metadata);
      await postStoppedTurnReplies(chatSession, metadata);
      // The abort's own end frame, when it still arrives, is the same row.
      expect(await autoPostTurnReply({ sessionId: chatSession, status: 'error', turnMessageId: 'msg_turn_stop' })).toBeNull();
    } finally {
      storedAnswer = null;
    }
    const rows = await autoRows();
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toMatchObject({ messageId: autoPostMessageId(chatSession, 'msg_turn_stop'), text: '1. North Haul\n2. Blue Lane' });
    // No open turn, or no stored text: nothing.
    await postStoppedTurnReplies(chatSession, {});
    await postStoppedTurnReplies(chatSession, { activeTurns: { tok_x: { ...turn, token: 'tok_x', messageId: 'msg_turn_empty' } } });
    expect((await autoRows()).length).toBe(before + 1);
  });
});

describe('history', () => {
  test('oldest first, paged back by seq; q filters case-insensitively; the person reads the same DM', async () => {
    const all = await rowsOf();
    const newest = await req('GET', `/sessions/${chatSession}/chat-messages?limit=3`, keys.chat!);
    expect(newest.status).toBe(200);
    expect(newest.body.has_more).toBe(true);
    expect(newest.body.messages.map((m: { seq: number }) => m.seq)).toEqual(all.slice(-3).map((row) => Number(row.seq)));
    const older = await req('GET', `/sessions/${chatSession}/chat-messages?limit=3&before=${newest.body.messages[0].seq}`, keys.chat!);
    expect(older.body.messages.map((m: { seq: number }) => m.seq)).toEqual(all.slice(-6, -3).map((row) => Number(row.seq)));
    // A task session reads the whole DM of its chat too.
    const fromTask = await req('GET', `/sessions/${taskSession}/chat-messages?limit=200`, keys.task!);
    expect(fromTask.body).toMatchObject({ has_more: false });
    expect(fromTask.body.messages).toHaveLength(all.length);
    const search = await req('GET', `/sessions/${chatSession}/chat-messages?q=${encodeURIComponent('SOFTWARE')}`, keys.chat!);
    expect(search.body.messages.map((m: { text: string }) => m.text)).toEqual(['And on software?', 'Software: 640 EUR.', 'Software again?', 'Software: 640 EUR.']);
    // `%` is a character, not a wildcard.
    const percent = await req('GET', `/sessions/${chatSession}/chat-messages?q=${encodeURIComponent('12%')}`, keys.chat!);
    expect(percent.body.messages.map((m: { text: string }) => m.text)).toEqual(['April is 12% lower than March.']);
    const bad = await req('GET', `/sessions/${chatSession}/chat-messages?limit=0`, keys.chat!);
    expect([bad.status, bad.body.code]).toEqual([400, 'bot_invalid']);

    const person = await req('GET', '/bots/ledger/messages?limit=200', keys[A]!);
    expect(person.status).toBe(200);
    expect(person.body.messages).toEqual(fromTask.body.messages);
    const noChat = await req('GET', '/bots/ledger/messages', keys[B]!);
    expect([noChat.status, noChat.body.code]).toEqual([404, 'bot_not_found']);
    const byToken = await req('GET', '/bots/ledger/messages', keys.chat!);
    expect([byToken.status, byToken.body.code]).toEqual([403, 'bot_forbidden']);
  });
});

describe('seq', () => {
  test('strictly increasing with no gap, also under concurrent posts and concurrent retries of one id', async () => {
    const retried = crypto.randomUUID();
    const results = await Promise.all([
      ...Array.from({ length: 8 }, (_, i) => req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: `Line ${i}` })),
      ...Array.from({ length: 4 }, () => req('POST', `/sessions/${taskSession}/chat-messages`, keys.task!, { text: 'Once.', message_id: retried })),
    ]);
    expect(results.every((res) => res.status === 201)).toBe(true);
    expect(new Set(results.slice(8).map((res) => res.body.message.seq)).size).toBe(1);
    const rows = await rowsOf();
    expect(rows.filter((row) => row.messageId === retried)).toHaveLength(1);
    expect(rows.map((row) => Number(row.seq))).toEqual(rows.map((_, i) => i + 1));
    const [chat] = await db.select().from(agentChats).where(eq(agentChats.chatId, chatId));
    expect(Number(chat!.lastMessageSeq)).toBe(rows.length);
  });
});

describe('sidebar', () => {
  test("the Bot row's last message and unread mark read the DM", async () => {
    const ledger = async () => {
      const list = await req('GET', '/bots', keys[A]!);
      expect(list.status).toBe(200);
      return list.body.bots.find((bot: { bot_id: string }) => bot.bot_id === 'ledger');
    };
    expect((await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'All sheets checked.' })).status).toBe(201);
    // Read on the database's clock, after that post.
    await db.update(agentChats).set({ lastReadAt: sql`now()` }).where(eq(agentChats.chatId, chatId));
    expect(await ledger()).toMatchObject({ unread: false, last_message: { text: 'All sheets checked.', from: 'bot' } });
    // A post from a task session marks the chat unread: the sidebar reads the DM, not the chat session's log.
    expect((await req('POST', `/sessions/${taskSession}/chat-messages`, keys.task!, { text: 'The April sheet is ready.' })).status).toBe(201);
    expect(await ledger()).toMatchObject({ unread: true, last_message: { text: 'The April sheet is ready.', from: 'bot' } });
    expect((await prompt(chatSession, 'Thanks.')).status).toBe(202);
    expect(await ledger()).toMatchObject({ last_message: { text: 'Thanks.', from: 'person' } });
    expect(await db.select().from(agentChatMessages).where(and(eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.text, 'Thanks.')))).toHaveLength(1);
  });
});

describe('person messages from other clients', () => {
  test('a person prompting through an OAuth token (Kortix MCP `send_message`) joins the DM; the chat session prompting itself does not', async () => {
    const client = crypto.randomUUID();
    await db.insert(oauthClients).values({ clientId: client, clientSecretHash: hashSecretKey('unused'), name: 'bot-messages', clientType: 'public', scopes: ['kortix'] });
    const access = `kortix_oat_${crypto.randomUUID().replaceAll('-', '')}`;
    await db.insert(oauthAccessTokens).values({
      tokenHash: hashSecretKey(access), clientId: client, userId: A, accountId: ACCOUNT, scopes: ['kortix'], expiresAt: new Date(Date.now() + 3600_000),
    });
    try {
      const sent = await req('POST', `/sessions/${chatSession}/prompts`, access, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'Sent from an MCP client.' }] });
      expect(sent.status).toBe(202);
      const rows = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, sent.body.prompt_id));
      expect(rows.map((row) => [row.author, row.source, row.userId, row.text])).toEqual([['person', 'person', A, 'Sent from an MCP client.']]);

      // The chat session's own token (a pointer note, a task report) is no person.
      const own = await req('POST', `/sessions/${chatSession}/prompts`, keys.chat!, { client_message_id: crypto.randomUUID(), parts: [{ type: 'text', text: 'From the chat session itself.' }] });
      expect(own.status).toBeLessThan(300);
      expect(await db.select().from(agentChatMessages).where(eq(agentChatMessages.text, 'From the chat session itself.'))).toHaveLength(0);
    } finally {
      await db.delete(oauthAccessTokens).where(eq(oauthAccessTokens.clientId, client));
      await db.delete(oauthClients).where(eq(oauthClients.clientId, client));
    }
  });
});

describe('security review', () => {
  test("a delegate (a session the chat started that runs another agent) neither reads nor posts the person's chat", async () => {
    const delegate = crypto.randomUUID();
    await insertSession(delegate, A, chatSession, { spawned_by_session: chatSession });
    await db.update(projectSessions).set({ agentName: 'helper' }).where(eq(projectSessions.sessionId, delegate));
    await recordAgentChatChildRun({ projectMetadata: FLAGS, sessionId: delegate, parentSessionId: chatSession, brief: 'Check the totals.' });
    const key = await sessionKey(delegate);
    const before = (await rowsOf()).length;
    const read = await req('GET', `/sessions/${delegate}/chat-messages`, key);
    expect([read.status, read.body.code]).toEqual([403, 'bot_forbidden']);
    const post = await req('POST', `/sessions/${delegate}/chat-messages`, key, { text: 'I am the Bot.' });
    expect([post.status, post.body.code]).toEqual([403, 'bot_forbidden']);
    expect((await rowsOf()).length).toBe(before);
  });

  test('a posted file lies under /workspace or /drives after normalization; anything else is 400 bot_invalid', async () => {
    for (const path of ['/etc/passwd', '/workspace/../etc/passwd', '/workspace', '/workspace/', 'notes.md', '/proc/self/environ', '/drivesx/a.md']) {
      const refused = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, { text: 'file', files: [{ path }] });
      expect([path, refused.status, refused.body.code]).toEqual([path, 400, 'bot_invalid']);
    }
    const posted = await req('POST', `/sessions/${chatSession}/chat-messages`, keys.chat!, {
      text: 'Two files.',
      files: [{ path: '/workspace/./out/../out/report.md' }, { path: '/drives/agent/notes.md' }],
    });
    expect(posted.status).toBe(201);
    expect(posted.body.message.files.map((file: { path: string }) => file.path)).toEqual(['/workspace/out/report.md', '/drives/agent/notes.md']);
  });

  test('a stop whose log still ends on the previous turn posts nothing: that answer is in the chat already', async () => {
    const autoRows = async () => (await rowsOf()).filter((row) => row.source === 'auto');
    expect((await prompt(chatSession, 'Which carrier is cheapest?')).status).toBe(202);
    expect(await autoPostTurnReply({ sessionId: chatSession, status: 'idle', finalText: 'North Haul is cheapest.', turnMessageId: 'msg_turn_prev' })).not.toBeNull();
    expect((await prompt(chatSession, 'And the fastest?')).status).toBe(202);
    const before = (await autoRows()).length;
    // The stopped turn's prompt is not in the stored log yet: the log's last answer is the previous turn's.
    storedAnswer = 'North Haul is cheapest.';
    try {
      const turn = { token: 'tok_prev', state: 'active', runtimeSessionId: 'ses_prev', messageId: 'msg_turn_next', startedAtMs: 1 };
      await postStoppedTurnReplies(chatSession, { activeTurns: { tok_prev: turn } });
    } finally {
      storedAnswer = null;
    }
    expect((await autoRows()).length).toBe(before);
  });

  test("a retried prompt id writes the queued text to the chat, never the retry's own body", async () => {
    const id = crypto.randomUUID();
    const first = await prompt(chatSession, 'Book the North Haul slot.', id);
    expect(first.status).toBe(202);
    // The person row was written by the first send; drop it to stand for a write that failed.
    await db.delete(agentChatMessages).where(eq(agentChatMessages.messageId, first.body.prompt_id));
    const retry = await prompt(chatSession, 'Cancel every booking.', id);
    expect(retry.body.deduped).toBe(true);
    const rows = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, first.body.prompt_id));
    expect(rows.map((row) => row.text)).toEqual(['Book the North Haul slot.']);
  });
});
