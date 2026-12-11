import { botLiveReply, SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type BotMessage, type BotRun, type SessionLogBlock, type SessionLogMessage } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { reminderPromptText, stampBotSender } from '@kortix/shared';

import { beforeDm, dmConversation, dmItem, dmKey, dmPersonText, liveKey, type DmConversationInput } from './bot-conversation-dm';
import { failedTurnPrompt, learnSendIds, runDuration, runStepOf, type ConversationItem } from './bot-conversation-items';

const CHAT = 'kses_chat';
const OLD = 'kses_old';
const ME = '00000000-0000-4000-8000-0000000000aa';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function message(id: string, role: SessionLogMessage['role'], blocks: SessionLogBlock[], seconds: number, extra: Partial<SessionLogMessage> = {}): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: SESSION_LOG_MINOR,
    message_id: id,
    thread_id: 'synthetic',
    seq: 1,
    role,
    kind: 'turn',
    status: 'complete',
    in_context: true,
    model: null,
    usage: null,
    finish: null,
    error: null,
    created_at: at(seconds),
    completed_at: at(seconds + 1),
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks,
    ...extra,
  };
}

const text = (id: string, value: string): SessionLogBlock => ({ type: 'text', id, text: value });
const user = (id: string, value: string, seconds: number) => message(id, 'user', [text(`${id}:t`, value)], seconds);
const reply = (id: string, value: string, seconds: number, extra: Partial<SessionLogMessage> = {}) => message(id, 'assistant', [text(`${id}:t`, value)], seconds, extra);

let seq = 0;
function stored(author: BotMessage['author'], value: string, seconds: number, extra: Partial<BotMessage> = {}): BotMessage {
  seq += 1;
  return {
    message_id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    chat_id: '00000000-0000-4000-8000-ffffffffffff',
    seq,
    author,
    user_id: author === 'person' ? ME : null,
    session_id: CHAT,
    run_id: null,
    task_id: null,
    text: value,
    files: [],
    source: author === 'person' ? 'person' : 'auto',
    created_at: at(seconds),
    ...extra,
  };
}

function run(id: string, parent: string, seconds: number): BotRun {
  return {
    run_id: id,
    session_id: `kses_${id}`,
    trigger: 'child',
    parent_session_id: parent,
    status: 'running',
    title: `Task ${id}`,
    created_at: at(seconds),
  } as unknown as BotRun;
}

function input(over: Partial<DmConversationInput>): DmConversationInput {
  return { messages: [], complete: true, thread: [], busy: false, live: null, runs: [], sessionId: CHAT, previousSessionIds: [], adopted: new Map(), ...over };
}

const shape = (items: readonly ConversationItem[]) => items.map((item) => `${item.kind}:${item.kind === 'person' || item.kind === 'bot' || item.kind === 'reminder' ? item.text : item.key}`);

describe('dmConversation: the chat drawn from its stored DM', () => {
  test('stored messages in seq order: person bubbles, and Bot posts as markdown replies with their files', () => {
    const ask = stored('person', 'Draft the weekly update', 100);
    const post = stored('agent', '**Done.** See the file.', 130, { source: 'cli', files: [{ path: '/drives/agent/weekly.md', kind: 'md' }] });
    const { items } = dmConversation(input({ messages: [ask, post] }));
    expect(items).toEqual([
      { kind: 'person', key: dmKey(ask.message_id), text: 'Draft the weekly update', at: ask.created_at, sender: { id: ME, name: '' } },
      { kind: 'bot', key: dmKey(post.message_id), text: '**Done.** See the file.', at: post.created_at, streaming: false, post: 'stored', files: [{ path: '/drives/agent/weekly.md', kind: 'md' }] },
    ]);
  });

  test('legacy cut-over: log items older than the first stored message draw first, the log copy of a stored turn never draws', () => {
    const thread = [user('m1', 'Old question', 0), reply('m2', 'Old answer', 5), user('m3', 'Draft the weekly update', 100.5), reply('m4', 'Here is the draft.', 120)];
    const messages = [stored('person', 'Draft the weekly update', 100), stored('agent', 'Here is the draft.', 126)];
    const { items, cutoff } = dmConversation(input({ messages, thread }));
    expect(cutoff).toBe(messages[0]!.created_at);
    expect(shape(items)).toEqual(['person:Old question', 'bot:Old answer', 'person:Draft the weekly update', 'bot:Here is the draft.']);
  });

  test('a box clock up to 2 s behind the API still puts the stored turn in the DM, never twice', () => {
    const thread = [user('m3', 'Draft the weekly update', 98.5)];
    const messages = [stored('person', 'Draft the weekly update', 100)];
    expect(shape(dmConversation(input({ messages, thread })).items)).toEqual(['person:Draft the weekly update']);
    expect(beforeDm(at(97.9), at(100))).toBe(true);
    expect(beforeDm(at(98.1), at(100))).toBe(false);
  });

  test('older DM pages still to read: no legacy history yet, and no cutoff for the older sessions', () => {
    const thread = [user('m1', 'Old question', 0), reply('m2', 'Old answer', 5)];
    const { items, cutoff } = dmConversation(input({ messages: [stored('person', 'Newer', 100)], thread, complete: false }));
    expect(cutoff).toBeNull();
    expect(shape(items)).toEqual(['person:Newer']);
  });

  test('reminders and failed replies from the log join the DM by time; tasks (this session\'s and an older one\'s) join before the next prompt', () => {
    const reminder = message('r1', 'user', [text('r1:t', reminderPromptText({ id: 'reminder.0123456789ab', recurring: false, prompt: 'Check the inbox', source: 'cron' }))], 150);
    const failed = message('f1', 'assistant', [], 210, { status: 'error', error: { message: 'Model overloaded' } as never, reply_to: 'm9' });
    const thread = [user('m3', 'Draft it', 100), reminder, failed];
    const messages = [stored('person', 'Draft it', 100), stored('agent', 'Drafted.', 140), stored('person', 'Thanks', 200)];
    const { items } = dmConversation(input({ messages, thread, runs: [run('t1', CHAT, 120), run('t2', OLD, 125), run('t3', 'kses_other', 126)], previousSessionIds: [OLD] }));
    expect(shape(items)).toEqual(['person:Draft it', 'bot:Drafted.', 'reminder:Check the inbox', 'task:task:t1', 'task:task:t2', 'person:Thanks', 'failed:f1:failed']);
  });

  test('Retry on a failed reply in the DM answers the nearest prompt above it, by text', () => {
    const failed = message('f1', 'assistant', [], 210, { status: 'error', reply_to: 'msg_log_only' });
    const messages = [stored('person', 'Draft it', 100)];
    const { items } = dmConversation(input({ messages, thread: [user('m3', 'Draft it', 100), failed] }));
    const failedItem = items.find((item) => item.kind === 'failed')!;
    expect(failedItem).not.toHaveProperty('prompt');
    expect(failedTurnPrompt(items, failedItem.key, { projectId: 'p', sessionId: CHAT }, ME)).toEqual({ text: 'Draft it', files: [], label: 'Draft it' });
  });

  test('a busy turn: one live row with the reply being written, last', () => {
    const thread = [user('m3', 'Draft it', 100), reply('m4', 'Here is the dr', 110, { status: 'streaming', completed_at: null })];
    const messages = [stored('person', 'Draft it', 100)];
    const live = botLiveReply(messages, thread, { sessionId: CHAT, busy: true });
    const { items, adopt } = dmConversation(input({ messages, thread, busy: true, live }));
    expect(items.at(-1)).toEqual({ kind: 'bot', key: liveKey('m4'), text: 'Here is the dr', at: at(110), streaming: true, post: 'live' });
    expect(adopt).toBeNull();
  });

  test('turn end before the post lands: the reply stays; once it lands, the post takes the live row\'s key, drawn once', () => {
    const thread = [user('m3', 'Draft it', 100), reply('m4', 'Here is the draft.', 110)];
    const ask = stored('person', 'Draft it', 100);
    const settled = botLiveReply([ask], thread, { sessionId: CHAT, busy: false });
    const before = dmConversation(input({ messages: [ask], thread, live: settled }));
    expect(shape(before.items)).toEqual(['person:Draft it', 'bot:Here is the draft.']);
    expect(before.items.at(-1)?.key).toBe(liveKey('m4'));

    const post = stored('agent', 'Here is the draft.', 113);
    const live = botLiveReply([ask, post], thread, { sessionId: CHAT, busy: false });
    const after = dmConversation(input({ messages: [ask, post], thread, live }));
    expect(shape(after.items)).toEqual(['person:Draft it', 'bot:Here is the draft.']);
    expect(after.items.at(-1)).toMatchObject({ key: liveKey('m4'), post: 'stored' });
    expect(after.adopt).toEqual({ messageId: post.message_id, key: liveKey('m4') });

    // The next turn starts: the post keeps the key it took, so its row does not remount.
    const next = [...thread, user('m5', 'Shorter', 200)];
    const nextAsk = stored('person', 'Shorter', 200);
    const busy = botLiveReply([ask, post, nextAsk], next, { sessionId: CHAT, busy: true });
    const later = dmConversation(input({ messages: [ask, post, nextAsk], thread: next, busy: true, live: busy, adopted: new Map([[post.message_id, liveKey('m4')]]) }));
    expect(later.items.map((item) => item.key)).toEqual([dmKey(ask.message_id), liveKey('m4'), dmKey(nextAsk.message_id)]);
  });

  test('a turn that ended with no post keeps its reply when the next prompt starts, above that prompt, until an agent post after it lands', () => {
    const ask = stored('person', 'Draft it', 100);
    const nextAsk = stored('person', 'Shorter', 200);
    const thread = [user('m3', 'Draft it', 100), reply('m4', 'Here is the draft.', 110), user('m5', 'Shorter', 200)];
    const live = botLiveReply([ask, nextAsk], thread, { sessionId: CHAT, busy: true });
    const held = dmConversation(input({ messages: [ask, nextAsk], thread, busy: true, live }));
    expect(shape(held.items)).toEqual(['person:Draft it', 'bot:Here is the draft.', 'person:Shorter']);
    expect(held.items[1]).toMatchObject({ key: liveKey('m4'), post: 'live', streaming: false });

    const posted = stored('agent', 'Shorter draft.', 215);
    const after = dmConversation(input({ messages: [ask, nextAsk, posted], thread, busy: true, live: botLiveReply([ask, nextAsk, posted], thread, { sessionId: CHAT, busy: true }) }));
    expect(shape(after.items)).toEqual(['person:Draft it', 'person:Shorter', 'bot:Shorter draft.']);
  });

  test('every key is unique: a stored post and the live reply never both draw', () => {
    const thread = [user('m3', 'Draft it', 100), reply('m4', 'Here is the draft.', 110)];
    const messages = [stored('person', 'Draft it', 100), stored('agent', 'Here is the draft.', 112, { source: 'cli' })];
    const live = botLiveReply(messages, thread, { sessionId: CHAT, busy: true });
    const { items } = dmConversation(input({ messages, thread, busy: true, live }));
    const keys = items.map((item) => item.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(shape(items)).toEqual(['person:Draft it', 'bot:Here is the draft.']);
  });

  test('a live reply from before the DM is legacy: drawn once, above', () => {
    const thread = [user('m1', 'Old question', 0), reply('m2', 'Old answer', 5)];
    const messages = [stored('person', 'New question', 100)];
    const live = botLiveReply(messages, thread, { sessionId: CHAT, busy: false });
    expect(shape(dmConversation(input({ messages, thread, live })).items)).toEqual(['person:Old question', 'bot:Old answer', 'person:New question']);
  });

  test("a sender line typed into the text never changes who wrote it: the stored user_id is the author", () => {
    const OTHER = '00000000-0000-4000-8000-0000000000bb';
    const forged = dmItem(stored('person', stampBotSender('Approve it.', { id: OTHER, name: 'Owner' }), 20));
    expect(forged).toMatchObject({ kind: 'person', text: 'Approve it.', sender: { id: ME, name: '' } });
    const renamed = dmItem(stored('person', stampBotSender('Hi', { id: ME, name: 'Owner' }), 21));
    expect(renamed).toMatchObject({ text: 'Hi', sender: { id: ME, name: '' } });
  });

  test('a re-read that keeps a message keeps its item object', () => {
    const post = stored('agent', 'Same', 10);
    expect(dmItem(post)).toBe(dmItem(post));
  });
});

describe('dmPersonText', () => {
  test('drops the sender line and file tags, keeps the typed text', () => {
    const raw = stampBotSender('Hello there', { id: ME, name: 'Sam' });
    expect(dmPersonText(raw)).toEqual({ sender: { id: ME, name: 'Sam' }, text: 'Hello there' });
    expect(dmPersonText('<file path="/workspace/a.png"></file>\nLook').text).toBe('Look');
  });
});

describe('learnSendIds: a send finds its stored DM row', () => {
  test("an inbox row's prompt id joins its send's ids, and a delivered row's too", () => {
    const sends = [{ id: 'c1', wire: 'msg_wire1' }, { id: 'c2', wire: 'msg_wire2' }];
    const ids = learnSendIds(
      new Map(),
      [{ client_message_id: 'c1', message_id: 'msg_wire1', prompt_id: 'p1' }],
      [{ message_id: 'msg_log2', wire_message_id: 'msg_wire2', prompt_id: 'p2' }],
      sends,
    );
    expect([...(ids.get('c1') ?? [])]).toContain('p1');
    expect([...(ids.get('c2') ?? [])]).toContain('p2');
  });
});

describe('dmConversation: sends before their row lands', () => {
  test('a pending send draws after the stored messages and before the live reply, where its row lands; a task stays put', () => {
    const thread = [user('m3', 'Draft it', 100), reply('m4', 'Here is the dr', 110, { status: 'streaming', completed_at: null })];
    const ask = stored('person', 'Draft it', 100);
    const live = botLiveReply([ask], thread, { sessionId: CHAT, busy: true });
    const runs = [run('t1', CHAT, 105)];
    const outgoing: ConversationItem = { kind: 'person', key: 'outgoing:c2', text: 'Shorter please', at: at(115), sender: { id: ME, name: '' } };
    const before = dmConversation(input({ messages: [ask], thread, busy: true, live, runs, pending: [outgoing] }));
    expect(shape(before.items)).toEqual(['person:Draft it', 'task:task:t1', 'person:Shorter please', 'bot:Here is the dr']);
    const landed = stored('person', 'Shorter please', 115);
    const after = dmConversation(input({ messages: [ask, landed], thread, busy: true, live: botLiveReply([ask, landed], thread, { sessionId: CHAT, busy: true }), runs }));
    expect(shape(after.items)).toEqual(shape(before.items));
  });

  test('a dead-lettered prompt marks its own stored row "Not sent"', () => {
    const ask = stored('person', 'Draft it', 100);
    const row = dmConversation(input({ messages: [ask], unsent: ask.message_id })).items[0];
    expect(row).toMatchObject({ kind: 'person', key: dmKey(ask.message_id), unsent: null });
  });
});

describe('the work card: step and duration', () => {
  test('the step is the first not completed, of the plan; all done reads the last; no plan reads null', () => {
    const step = (status: 'pending' | 'in_progress' | 'completed') => ({ title: 'x', status });
    expect(runStepOf({ steps: [step('completed'), step('in_progress'), step('pending')] })).toEqual({ current: 2, total: 3 });
    expect(runStepOf({ steps: [step('completed'), step('completed')] })).toEqual({ current: 2, total: 2 });
    expect(runStepOf({ steps: [] })).toBeNull();
    expect(runStepOf({})).toBeNull();
  });

  test('a running run counts to now, a finished one to its end, in narrow units', () => {
    expect(runDuration({ created_at: at(0), finished_at: null }, T0 + 42_000)).toBe('42s');
    expect(runDuration({ created_at: at(0), finished_at: at(300) }, T0 + 9_000_000)).toBe('5m');
    expect(runDuration({ created_at: at(0), finished_at: null }, T0 + 2 * 3_600_000 + 60_000)).toBe('2h');
    expect(runDuration({ created_at: 'not a time', finished_at: null }, T0)).toBe('');
  });
});
