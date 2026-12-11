/**
 * `useBotMessages`: the stored DM of the caller's chat with a Bot. Pages are
 * read newest first and come back oldest first, each message once. The chat
 * session's own log tells the hook when the DM may hold something new: a
 * delivered prompt, a finished tool call (a `kortix board post`), a turn that
 * settles. A streamed word never re-reads it.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { BotMessage, BotMessagesResponse } from '../core/rest/projects-client/bots';
import { EMPTY_SESSION_LOG_STATE, type SessionLogState } from '../core/session-log/store';
import { SESSION_LOG_MINOR, SESSION_LOG_SCHEMA, type SessionLogBlock, type SessionLogMessage } from '../core/session-log/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { QueryClient, QueryClientProvider, environmentManager, notifyManager } = await import('@tanstack/react-query');
const { useBotMessages } = await import('./use-bot-messages');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');
const { useSyncStore } = await import('../browser/stores/sync-store');

// React Query flushes its notifications on a 0 ms timer; with a fake clock they run as microtasks instead.
notifyManager.setScheduler((callback) => queueMicrotask(callback));
// bun has no `window`, so React Query would take this for a server and schedule no refetch interval.
environmentManager.setIsServer(() => false);

const CHAT = 'kses_chat';
const base = 'http://test.local/workspaces/P1/bots/b1/messages';

function row(seq: number, extra: Partial<BotMessage> = {}): BotMessage {
  return {
    message_id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    chat_id: '00000000-0000-4000-8000-ffffffffffff',
    seq,
    author: seq % 2 ? 'person' : 'agent',
    user_id: null,
    session_id: CHAT,
    run_id: null,
    task_id: null,
    text: `message ${seq}`,
    files: [],
    source: seq % 2 ? 'person' : 'auto',
    created_at: new Date(Date.parse('2026-12-11T10:00:00Z') + seq * 60_000).toISOString(),
    ...extra,
  };
}

let pages: Record<string, BotMessagesResponse> = {};
let calls: string[] = [];
beforeEach(() => {
  pages = {};
  calls = [];
  useSyncStore.getState().reset();
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = (async (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    const body = pages[url];
    if (!body) return new Response(JSON.stringify({ error: 'bot_not_found', message: 'Not found.' }), { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});

let renderer: ReactTestRenderer | null = null;
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  jest.useRealTimers();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

type View = ReturnType<typeof useBotMessages>;
async function mount(args: Parameters<typeof useBotMessages>, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  const seen: View[] = [];
  function Probe() {
    seen.push(useBotMessages(...args));
    return null;
  }
  await act(async () => {
    renderer = create(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
  });
  await flush();
  return { seen, client, last: () => seen[seen.length - 1]! };
}

function message(id: string, role: SessionLogMessage['role'], blocks: SessionLogBlock[], status: SessionLogMessage['status'] = 'complete'): SessionLogMessage {
  return {
    schema: SESSION_LOG_SCHEMA,
    v: SESSION_LOG_MINOR,
    message_id: id,
    thread_id: 'root',
    seq: 1,
    role,
    kind: 'turn',
    status,
    in_context: true,
    model: null,
    usage: null,
    finish: null,
    error: null,
    created_at: '2026-12-11T10:00:00Z',
    completed_at: null,
    producer: { harness: 'pi', harness_version: '1', adapter_version: '1' },
    blocks,
  };
}

const text = (id: string, value: string): SessionLogBlock => ({ type: 'text', id, text: value });
const done = (id: string): SessionLogBlock =>
  ({ type: 'tool_call', id, call_id: id, name: 'bash', kind: 'shell', input: {}, status: 'complete', result: { content: [], is_error: false } }) as SessionLogBlock;

/** Put the chat session's root thread into the sync store, as its live stream would. */
function setLog(messages: SessionLogMessage[]) {
  const state: SessionLogState = {
    ...EMPTY_SESSION_LOG_STATE,
    session: { session_id: CHAT } as SessionLogState['session'],
    threads: { root: { thread_id: 'root', parent_thread_id: null } as SessionLogState['threads'][string] },
    messages: { root: messages },
  };
  act(() => {
    useSyncStore.setState((s) => ({ sessionLogs: { ...s.sessionLogs, [CHAT]: state } }));
  });
}

describe('useBotMessages', () => {
  test('reads the newest page first, then older ones by seq, and lists every message once, oldest first', async () => {
    pages[`${base}?limit=50`] = { messages: [row(3), row(4)], has_more: true };
    pages[`${base}?before=3&limit=50`] = { messages: [row(1), row(2), row(3)], has_more: false };
    const { last } = await mount(['P1', 'b1']);
    expect(last().messages.map((m) => m.seq)).toEqual([3, 4]);
    expect(last().hasOlder).toBe(true);
    expect(last().isLoading).toBe(false);
    await act(async () => {
      await last().loadOlder();
    });
    await flush();
    expect(last().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(last().hasOlder).toBe(false);
    expect(calls).toEqual([`${base}?limit=50`, `${base}?before=3&limit=50`]);
  });

  test('caches under qk.project.botMessages: inside the bots prefix, never under the Bot entry itself', async () => {
    pages[`${base}?limit=50`] = { messages: [], has_more: false };
    const { client, last } = await mount(['P1', 'b1']);
    const key = qk.project.botMessages('P1', 'b1');
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeDefined();
    const startsWith = (k: readonly unknown[], prefix: readonly unknown[]) => prefix.every((segment, i) => k[i] === segment);
    expect(startsWith(key, qk.project.bots('P1'))).toBe(true);
    expect(startsWith(key, qk.project.bot('P1', 'b1'))).toBe(false);
    expect(last().messages).toEqual([]);
  });

  test('reads nothing without ids (the host passes null while kortix_bot is off) or when disabled', async () => {
    const off = await mount([null, 'b1']);
    expect(off.last().isLoading).toBe(false);
    expect(off.last().messages).toEqual([]);
    await act(async () => renderer?.unmount());
    await mount(['P1', 'b1', { enabled: false }]);
    expect(calls).toEqual([]);
  });

  test("a refusal is the view's error, and it is not retried (404 bot_not_found)", async () => {
    const { last } = await mount(['P1', 'b1'], new QueryClient());
    expect(last().isError).toBe(true);
    expect(calls).toEqual([`${base}?limit=50`]);
  });

  test("the chat session's log re-reads the DM on a finished tool call or a settled turn, once more a moment later, and never on a streamed word", async () => {
    jest.useFakeTimers();
    pages[`${base}?limit=50`] = { messages: [row(1)], has_more: false };
    const prompt = message('m_user', 'user', [text('u1', 'Draft the weekly update')]);
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here')], 'streaming')]);
    await mount(['P1', 'b1', { sessionId: CHAT }]);
    expect(calls.length).toBe(1);

    // A streamed word: nothing new is stored.
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here is the draft')], 'streaming')]);
    await act(async () => {
      jest.advanceTimersByTime(5_000);
    });
    await flush();
    expect(calls.length).toBe(1);

    // A finished tool call (the agent posted): read again after a short pause, then once more.
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here is the draft'), done('c1')], 'streaming')]);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    await flush();
    expect(calls.length).toBe(2);
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await flush();
    expect(calls.length).toBe(3);

    // The turn settles: the turn-end post is read the same way.
    setLog([prompt, message('m_answer', 'assistant', [text('a1', 'Here is the draft'), done('c1')], 'complete')]);
    await act(async () => {
      jest.advanceTimersByTime(400);
    });
    await flush();
    expect(calls.length).toBe(4);
  });

  test('live: the DM re-reads every 5 s while the chat or one of its tasks works', async () => {
    jest.useFakeTimers();
    pages[`${base}?limit=50`] = { messages: [row(1)], has_more: false };
    await mount(['P1', 'b1', { live: true }]);
    expect(calls.length).toBe(1);
    await act(async () => {
      jest.advanceTimersByTime(5_100);
    });
    await flush();
    expect(calls.length).toBe(2);
  });
});
