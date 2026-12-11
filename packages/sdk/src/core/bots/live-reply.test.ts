import { describe, expect, test } from 'bun:test';

import type { BotMessage } from '../rest/projects-client/bots';
import { SESSION_LOG_PROMPT_EXT, SESSION_LOG_PROMPT_EXT_VERSION } from '../session-log/prompts-view';
import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type SessionLogBlock, type SessionLogMessage } from '../session-log/types';
import { botChatRefreshMark, botLiveReply } from './live-reply';

const CHAT = 'kses_chat';
const TASK = 'kses_task';

function message(id: string, role: SessionLogMessage['role'], blocks: SessionLogBlock[], extra: Partial<SessionLogMessage> = {}): SessionLogMessage {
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
    created_at: '2026-12-11T10:00:00Z',
    completed_at: '2026-12-11T10:00:30Z',
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks,
    ...extra,
  };
}

const text = (id: string, value: string, synthetic = false): SessionLogBlock => ({ type: 'text', id, text: value, ...(synthetic ? { synthetic } : {}) });

function bash(id: string, status: 'running' | 'complete' = 'complete'): SessionLogBlock {
  return {
    type: 'tool_call',
    id,
    call_id: id,
    name: 'bash',
    kind: 'shell',
    input: { command: 'kortix board post "On it"' },
    status,
    ...(status === 'complete' ? { result: { content: [{ type: 'text', text: 'posted' }], is_error: false } } : {}),
    started_at: '2026-12-11T10:00:05Z',
    ...(status === 'complete' ? { ended_at: '2026-12-11T10:00:06Z' } : {}),
  } as SessionLogBlock;
}

const at = (seconds: number) => new Date(Date.parse('2026-12-11T10:00:00Z') + seconds * 1000).toISOString();

let seq = 0;
function post(text: string, extra: Partial<BotMessage> = {}): BotMessage {
  seq += 1;
  return {
    message_id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    chat_id: '00000000-0000-4000-8000-ffffffffffff',
    seq,
    author: 'agent',
    user_id: null,
    session_id: CHAT,
    run_id: null,
    task_id: null,
    text,
    files: [],
    source: 'auto',
    created_at: at(60),
    ...extra,
  };
}

/** A turn: the person's prompt at 0 s, a first step with text and a tool call at 2 s, the answer at 20 s. */
function turn(answer: string, status: SessionLogMessage['status'] = 'complete'): SessionLogMessage[] {
  return [
    message('m_user', 'user', [text('u1', 'Draft the weekly update')], { created_at: at(0), completed_at: at(0) }),
    message('m_step', 'assistant', [text('s1', 'Let me look.'), bash('c1')], { created_at: at(2), completed_at: at(6) }),
    message('m_answer', 'assistant', [text('a1', answer)], { created_at: at(20), completed_at: status === 'streaming' ? null : at(25), status }),
  ];
}

const idle = { sessionId: CHAT, busy: false };
const busy = { sessionId: CHAT, busy: true };

describe('botLiveReply', () => {
  test('the reply is the newest assistant message with text after the newest prompt, its text blocks joined by a line break', () => {
    const thread = [
      ...turn('Here is the draft.'),
      message('m_more', 'assistant', [text('x1', 'Part one.'), bash('c2'), text('x2', 'Part two.')], { created_at: at(30), completed_at: at(40) }),
    ];
    const reply = botLiveReply([], thread, idle);
    expect(reply).toEqual({ messageId: 'm_more', text: 'Part one.\nPart two.', streaming: false, at: at(40), activity: '', postedAs: null });
  });

  test('a settled reply the DM does not hold yet stays, so the chat never hides a reply before its post lands', () => {
    const reply = botLiveReply([post('Older answer', { created_at: at(-50) })], turn('Here is the draft.'), idle);
    expect(reply?.text).toBe('Here is the draft.');
    expect(reply?.postedAs).toBeNull();
  });

  test("the turn-end post of the chat session carries the reply: postedAs names it", () => {
    const auto = post('Here is the draft.', { created_at: at(26) });
    expect(botLiveReply([auto], turn('Here is the draft.'), idle)?.postedAs).toBe(auto.message_id);
  });

  test('an auto post written after the reply started carries it even when its text differs; while busy it does not', () => {
    const auto = post('Here is the draft (cut).', { created_at: at(26) });
    expect(botLiveReply([auto], turn('Here is the draft.'), idle)?.postedAs).toBe(auto.message_id);
    expect(botLiveReply([auto], turn('Here is the draft.', 'streaming'), busy)?.postedAs).toBeNull();
  });

  test('a cli post with the same text since the prompt carries it, whitespace collapsed, also while the turn still runs', () => {
    const cli = post('  Here is   the\ndraft. ', { source: 'cli', created_at: at(10) });
    expect(botLiveReply([cli], turn('Here is the draft.'), idle)?.postedAs).toBe(cli.message_id);
    expect(botLiveReply([cli], turn('Here is the draft.', 'streaming'), busy)?.postedAs).toBe(cli.message_id);
  });

  test('a post from before the prompt, a person message, or a post of another session never carries the reply', () => {
    const before = post('Here is the draft.', { created_at: at(-30) });
    const person = post('Here is the draft.', { author: 'person', source: 'person', user_id: '00000000-0000-4000-8000-0000000000aa', created_at: at(1) });
    const task = post('Here is the draft.', { session_id: TASK, created_at: at(26) });
    expect(botLiveReply([before, person, task], turn('Here is the draft.'), idle)?.postedAs).toBeNull();
  });

  test('while the reply is written it streams, and the activity is empty: the text itself shows the work', () => {
    const reply = botLiveReply([], turn('Here is the dr', 'streaming'), busy);
    expect(reply).toMatchObject({ messageId: 'm_answer', text: 'Here is the dr', streaming: true, activity: '', postedAs: null });
  });

  test('busy with no text after the prompt: no reply text, and the activity names the running step', () => {
    const thread = [
      ...turn('Here is the draft.'),
      message('m_user2', 'user', [text('u2', 'Now send it')], { created_at: at(100), completed_at: at(100) }),
      message('m_work', 'assistant', [bash('c3', 'running')], { created_at: at(102), completed_at: null, status: 'streaming' }),
    ];
    const reply = botLiveReply([], thread, busy);
    expect(reply?.text).toBe('');
    expect(reply?.messageId).toBeNull();
    expect(reply?.activity).not.toBe('');
    expect(reply?.postedAs).toBeNull();
  });

  test('a new prompt the runtime has not received (a queued provisional message) does not start a new turn', () => {
    const queued = message('m_queued', 'user', [text('q1', 'And the slides?')], {
      created_at: at(22),
      ext: { [SESSION_LOG_PROMPT_EXT]: { version: SESSION_LOG_PROMPT_EXT_VERSION, data: { delivery: 'queued', prompt_id: 'p2' } } },
    });
    const reply = botLiveReply([], [...turn('Here is the dr', 'streaming'), queued], busy);
    expect(reply?.text).toBe('Here is the dr');
  });

  test('hidden attempts and synthetic text are never the reply', () => {
    const thread = [
      message('m_user', 'user', [text('u1', 'Hi')], { created_at: at(0) }),
      message('m_ok', 'assistant', [text('o1', 'Hello.')], { created_at: at(1), completed_at: at(2) }),
      message('m_failed', 'assistant', [text('f1', 'Half a rep')], { created_at: at(3), hidden_reason: 'failed_attempt' }),
      message('m_syn', 'assistant', [text('y1', 'context', true)], { created_at: at(4) }),
    ];
    expect(botLiveReply([], thread, idle)?.messageId).toBe('m_ok');
  });

  test('a turn that ended with no stored post keeps its reply as `earlier` once the next prompt starts, until an agent post of the chat session written after it lands', () => {
    const thread = [
      ...turn('Here is the draft.'),
      message('m_user2', 'user', [text('u2', 'Now send it')], { created_at: at(100), completed_at: at(100) }),
      message('m_work', 'assistant', [bash('c3', 'running')], { created_at: at(102), completed_at: null, status: 'streaming' }),
    ];
    const ask = post('Now send it', { author: 'person', source: 'person', user_id: '00000000-0000-4000-8000-0000000000aa', created_at: at(100) });
    expect(botLiveReply([ask], thread, busy)?.earlier).toEqual({ messageId: 'm_answer', text: 'Here is the draft.', streaming: false, at: at(25), activity: '', postedAs: null });
    // The idle chat after an aborted next turn with no text still draws it.
    expect(botLiveReply([ask], thread.slice(0, 4), idle)?.earlier?.messageId).toBe('m_answer');
    // A post of another session, or from before the reply, does not carry it.
    const other = post('Sent.', { session_id: TASK, created_at: at(110) });
    const before = post('Earlier note', { source: 'cli', created_at: at(10) });
    expect(botLiveReply([before, ask, other], thread, busy)?.earlier?.messageId).toBe('m_answer');
    // An agent post of the chat session written after it does.
    const next = post('On it', { source: 'cli', created_at: at(105) });
    expect(botLiveReply([ask, next], thread, busy)?.earlier ?? null).toBeNull();
    // The turn-end post of that turn does too.
    const auto = post('Here is the draft.', { created_at: at(26) });
    expect(botLiveReply([auto, ask], thread, busy)?.earlier ?? null).toBeNull();
  });

  test('nothing to show: an idle turn with no text, or an empty thread, is null; an empty busy thread has no text and no activity', () => {
    const noText = [message('m_user', 'user', [text('u1', 'Hi')], { created_at: at(0) }), message('m_tool', 'assistant', [bash('c1')], { created_at: at(1) })];
    expect(botLiveReply([], noText, idle)).toBeNull();
    expect(botLiveReply([], [], idle)).toBeNull();
    expect(botLiveReply([], [], busy)).toEqual({ messageId: null, text: '', streaming: false, at: '', activity: '', postedAs: null });
  });
});

describe('botChatRefreshMark', () => {
  const base = turn('Here is the dr', 'streaming');

  test('a streamed word does not change it: the DM has nothing new to read', () => {
    const grown = base.map((m) => (m.message_id === 'm_answer' ? { ...m, blocks: [text('a1', 'Here is the draft, so far')] } : m));
    expect(botChatRefreshMark(grown)).toBe(botChatRefreshMark(base));
  });

  test('a finished tool call (a `kortix board post`), a delivered prompt and a turn that settles each change it', () => {
    const mark = botChatRefreshMark(base);
    const posted = base.map((m) => (m.message_id === 'm_answer' ? { ...m, blocks: [...m.blocks, bash('c9')] } : m));
    const prompted = [...base, message('m_user2', 'user', [text('u2', 'Thanks')], { created_at: at(40) })];
    const settled = base.map((m) => (m.message_id === 'm_answer' ? { ...m, status: 'complete' as const } : m));
    for (const next of [posted, prompted, settled]) expect(botChatRefreshMark(next)).not.toBe(mark);
  });

  test('a running tool call does not change it until it finishes', () => {
    const running = base.map((m) => (m.message_id === 'm_answer' ? { ...m, blocks: [...m.blocks, bash('c9', 'running')] } : m));
    expect(botChatRefreshMark(running)).toBe(botChatRefreshMark(base));
  });
});
