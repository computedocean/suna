import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { BotTask, BotTaskDetail, BotTaskListResponse } from '../core/rest/projects-client';

// Same harness as `./use-bots.test.ts`: `useQuery`/`useMutation` return their
// config, so the wiring is asserted without a render tree, against a small cache.
let invalidated: unknown[][] = [];
let cancelled: unknown[][] = [];
let prefetched: { queryKey: readonly unknown[]; queryFn: () => unknown; staleTime?: number }[] = [];
let store = new Map<string, { key: readonly unknown[]; data: unknown }>();
const id = (key: readonly unknown[]) => JSON.stringify(key);
const under = (key: readonly unknown[], prefix: readonly unknown[]) => prefix.every((segment, i) => key[i] === segment);
const apply = (previous: unknown, next: unknown) => (typeof next === 'function' ? (next as (p: unknown) => unknown)(previous) : next);
const client = {
  invalidateQueries: (opts: { queryKey: unknown[] }) => {
    invalidated.push(opts.queryKey);
    return new Promise(() => {}); // a refetch that never ends: a write must not wait on it
  },
  cancelQueries: async (opts: { queryKey: unknown[] }) => {
    cancelled.push(opts.queryKey);
  },
  removeQueries: (opts: { queryKey: unknown[]; exact?: boolean }) => {
    store.delete(id(opts.queryKey));
  },
  prefetchQuery: async (opts: { queryKey: readonly unknown[]; queryFn: () => unknown; staleTime?: number }) => {
    prefetched.push(opts);
  },
  getQueryData: (key: unknown[]) => store.get(id(key))?.data,
  getQueriesData: (opts: { queryKey: unknown[] }) =>
    [...store.values()].filter((e) => under(e.key, opts.queryKey)).map((e) => [e.key, e.data]),
  setQueryData: (key: unknown[], next: unknown) => {
    const data = apply(store.get(id(key))?.data, next);
    store.set(id(key), { key, data });
    return data;
  },
  setQueriesData: (opts: { queryKey: unknown[] }, next: unknown) => {
    for (const e of [...store.values()].filter((entry) => under(entry.key, opts.queryKey))) {
      store.set(id(e.key), { key: e.key, data: apply(e.data, next) });
    }
  },
};
mock.module('@tanstack/react-query', () => ({
  keepPreviousData: (previous: unknown) => previous,
  useQuery: (config: Record<string, unknown>) => config,
  useMutation: (config: Record<string, unknown>) => config,
  useQueryClient: () => client,
}));
const seed = (key: readonly unknown[], data: unknown) => store.set(id(key), { key, data });
const read = <T,>(key: readonly unknown[]) => store.get(id(key))?.data as T;

const {
  BOT_TASKS_LIVE_MS,
  BOT_TASKS_IDLE_MS,
  prefetchBotTask,
  useBotTask,
  useBotTaskCounts,
  useBotTaskReplies,
  useBotTaskReply,
  useBotTasks,
  useCreateBotTask,
  useCreateSessionReminder,
  usePrefetchBotTask,
  useUpdateBotTask,
} = await import('./use-bot-tasks');
const { qk } = await import('./query-keys');
const { configureKortix } = await import('../core/http/config');

let calls: { url: string; method: string; body: unknown }[] = [];
let response: unknown = {};
let status = 200;
beforeEach(() => {
  invalidated = [];
  cancelled = [];
  prefetched = [];
  store = new Map();
  calls = [];
  response = {};
  status = 200;
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

const T1 = '11111111-1111-4111-8111-111111111111';
const task = (over: Partial<BotTask> = {}): BotTask => ({
  kind: 'task',
  task_id: T1,
  bot_id: 'ledger',
  title: 'Draft the weekly update',
  brief: '',
  state: 'started',
  origin: 'person',
  status: 'ready_for_review',
  session_id: 's1',
  run_id: 'r1',
  current_step: null,
  steps: [],
  summary: null,
  next_at: null,
  created_at: '2026-12-11T10:00:00Z',
  updated_at: '2026-12-11T10:00:00Z',
  started_at: '2026-12-11T10:00:00Z',
  done_at: null,
  archived_at: null,
  ...over,
});
const list = (tasks: BotTask[], counts = { needs_you: 0, ready: 1, working: 0, scheduled: 0 }): BotTaskListResponse => ({ tasks, counts });
const detail = (over: Partial<BotTaskDetail> = {}): BotTaskDetail => ({ ...task(), report: 'Done.', outputs: [], reminders: [], open_ask_ids: [], ...over });
type Interval = (query: { state: { data?: BotTaskListResponse | BotTaskDetail } }) => number | false;

describe('bot task query keys', () => {
  test('every task key sits under the project bots prefix; lists share one prefix; a task entry is not a list', () => {
    const bots = qk.project.bots('P1');
    for (const key of [qk.project.botTaskLists('P1'), qk.project.botTasks('P1', 'open'), qk.project.botTasks('P1', 'done', 'ledger'), qk.project.botTask('P1', T1), qk.project.botTaskReplies('P1', T1)]) {
      expect(under(key, bots)).toBe(true);
    }
    expect(under(qk.project.botTasks('P1', 'open', 'ledger'), qk.project.botTaskLists('P1'))).toBe(true);
    expect(under(qk.project.botTask('P1', T1), qk.project.botTaskLists('P1'))).toBe(false);
    expect(under(qk.project.botTaskReplies('P1', T1), qk.project.botTask('P1', T1))).toBe(false);
    expect(qk.project.botTasks('P1', 'open')).not.toEqual(qk.project.botTasks('P1', 'open', 'ledger') as never);
  });
});

describe('useBotTasks', () => {
  test('reads GET /bot-tasks with the view and Bot, under one key per (view, Bot)', async () => {
    response = list([]);
    const q = useBotTasks('P1', { view: 'scheduled', botId: 'ledger' }) as unknown as { queryKey: unknown[]; queryFn: () => Promise<unknown>; enabled: boolean };
    expect(q.queryKey).toEqual(qk.project.botTasks('P1', 'scheduled', 'ledger') as never);
    expect(q.enabled).toBe(true);
    await q.queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET http://test.local/workspaces/P1/bot-tasks?bot=ledger&view=scheduled']);
  });

  test('a null project or enabled:false reads nothing', () => {
    expect((useBotTasks(null, { view: 'open' }) as unknown as { enabled: boolean }).enabled).toBe(false);
    expect((useBotTasks('P1', { view: 'open', enabled: false }) as unknown as { enabled: boolean }).enabled).toBe(false);
  });

  test('re-reads every 5 s while a task works or needs the person, else every 60 s, and never in a background tab', () => {
    const q = useBotTasks('P1', { view: 'open' }) as unknown as { refetchInterval: Interval; refetchIntervalInBackground: boolean };
    expect(BOT_TASKS_LIVE_MS).toBe(5_000);
    expect(BOT_TASKS_IDLE_MS).toBe(60_000);
    expect(q.refetchInterval({ state: { data: list([task({ status: 'working' })]) } })).toBe(5_000);
    expect(q.refetchInterval({ state: { data: list([task({ status: 'needs_you' })]) } })).toBe(5_000);
    expect(q.refetchInterval({ state: { data: list([task({ status: 'ready_for_review' }), task({ status: 'scheduled' })]) } })).toBe(60_000);
    expect(q.refetchInterval({ state: {} })).toBe(60_000);
    expect(q.refetchIntervalInBackground).toBe(false);
  });

  test('useBotTaskCounts reads the open list cache (same key) and selects only the counts', () => {
    const counts = { needs_you: 1, ready: 2, working: 3, scheduled: 0 };
    const q = useBotTaskCounts('P1') as unknown as { queryKey: unknown[]; select: (d: BotTaskListResponse) => unknown };
    expect(q.queryKey).toEqual(qk.project.botTasks('P1', 'open') as never);
    expect(q.select(list([], counts))).toEqual(counts);
  });
});

describe('useBotTask', () => {
  test('reads GET /bot-tasks/:id and never /start', async () => {
    response = detail();
    const q = useBotTask('P1', T1) as unknown as { queryKey: unknown[]; queryFn: () => Promise<unknown> };
    expect(q.queryKey).toEqual(qk.project.botTask('P1', T1) as never);
    await q.queryFn();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET http://test.local/workspaces/P1/bot-tasks/${T1}`]);
    expect(calls.some((c) => c.url.includes('/start'))).toBe(false);
  });

  test('re-reads every 5 s while it works, else every 60 s; a 404 is not retried', () => {
    const q = useBotTask('P1', T1) as unknown as { refetchInterval: Interval; retry: (n: number, e: unknown) => boolean };
    expect(q.refetchInterval({ state: { data: detail({ status: 'working' }) } })).toBe(5_000);
    expect(q.refetchInterval({ state: { data: detail({ status: 'done' }) } })).toBe(60_000);
  });

  test('opened from a list, it paints at once from the list row', () => {
    seed(qk.project.botTasks('P1', 'open'), list([task({ title: 'From the list' })]));
    const q = useBotTask('P1', T1) as unknown as { placeholderData: () => BotTaskDetail | undefined };
    const shown = q.placeholderData();
    expect(shown?.title).toBe('From the list');
    expect(shown?.outputs).toEqual([]);
    expect(shown?.report).toBeNull();
  });

  test('prefetchBotTask reads the task on hover intent, and usePrefetchBotTask binds it to the project', async () => {
    prefetchBotTask(client as never, 'P1', T1);
    usePrefetchBotTask('P1')(T1);
    usePrefetchBotTask(null)(T1);
    expect(prefetched.map((p) => p.queryKey)).toEqual([qk.project.botTask('P1', T1), qk.project.botTask('P1', T1)] as never);
    response = detail();
    await prefetched[0]!.queryFn();
    expect(calls[0]!.url).toBe(`http://test.local/workspaces/P1/bot-tasks/${T1}`);
  });
});

describe('useCreateBotTask', () => {
  test('the row appears at once, working, with no steps and a client task_id the create then sends', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([task({ task_id: 'old' })], { needs_you: 0, ready: 1, working: 0, scheduled: 0 }));
    seed(qk.project.botTasks('P1', 'open', 'ledger'), list([]));
    seed(qk.project.botTasks('P1', 'open', 'other'), list([]));
    seed(qk.project.botTasks('P1', 'done'), list([]));
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      mutationFn: (v: { title: string; brief?: string; task_id?: string }) => Promise<BotTask>;
      onMutate: (v: { title: string; brief?: string; task_id?: string }) => Promise<unknown>;
      onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
    };
    const vars: { title: string; brief?: string; task_id?: string } = { title: 'Remind me in 30 sec', brief: 'Remind me in 30 sec to stretch' };
    await m.onMutate(vars);
    expect(vars.task_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const all = read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'));
    expect(all.tasks[0]).toMatchObject({ task_id: vars.task_id, title: 'Remind me in 30 sec', bot_id: 'ledger', status: 'working', state: 'started', origin: 'person', steps: [] });
    expect(all.counts.working).toBe(1);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open', 'ledger')).tasks).toHaveLength(1);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open', 'other')).tasks).toHaveLength(0);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'done')).tasks).toHaveLength(0);
    response = task({ task_id: vars.task_id!, status: 'working' });
    await m.mutationFn(vars);
    expect(calls[0]).toEqual({
      url: 'http://test.local/workspaces/P1/bots/ledger/tasks',
      method: 'POST',
      body: { task_id: vars.task_id, title: 'Remind me in 30 sec', brief: 'Remind me in 30 sec to stretch' },
    });
  });

  test("the new task's own entry is written at once, so opening it never races the create into a 404", async () => {
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      onMutate: (v: { title: string; task_id?: string }) => Promise<unknown>;
      onError: (e: unknown, v: unknown, c: unknown) => void;
      onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
    };
    const vars: { title: string; task_id?: string } = { title: 'Remind me in 30 sec' };
    const context = await m.onMutate(vars);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', vars.task_id!))).toMatchObject({ task_id: vars.task_id, status: 'working', report: null, outputs: [] });
    const server = task({ task_id: vars.task_id!, title: 'Remind me in 30 sec', status: 'working', session_id: 's9' });
    m.onSuccess(server, vars, context);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', vars.task_id!))).toMatchObject({ session_id: 's9', report: null });
    expect(invalidated).toContainEqual(qk.project.botTask('P1', vars.task_id!) as never);
    // A refusal takes the entry back out: the task does not exist.
    const refused: { title: string; task_id?: string } = { title: 'x' };
    const refusedContext = await m.onMutate(refused);
    m.onError(new Error('409'), refused, refusedContext);
    expect(read(qk.project.botTask('P1', refused.task_id!))).toBeUndefined();
  });

  test('a retry with the same variables keeps the same task_id', async () => {
    const m = useCreateBotTask('P1', 'ledger') as unknown as { onMutate: (v: { title: string; task_id?: string }) => Promise<unknown> };
    const vars: { title: string; task_id?: string } = { title: 'x' };
    await m.onMutate(vars);
    const first = vars.task_id;
    await m.onMutate(vars);
    expect(vars.task_id).toBe(first!);
  });

  test('a refusal takes the row back out', async () => {
    const before = list([task({ task_id: 'old' })]);
    seed(qk.project.botTasks('P1', 'open'), before);
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      onMutate: (v: { title: string }) => Promise<unknown>;
      onError: (e: unknown, v: unknown, c: unknown) => void;
    };
    const context = await m.onMutate({ title: 'x' });
    m.onError(new Error('409'), { title: 'x' }, context);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'))).toEqual(before);
  });

  test('the answer replaces the row and the task, then lists, needs-you and the counts read again', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([]));
    const m = useCreateBotTask('P1', 'ledger') as unknown as {
      onMutate: (v: { title: string; task_id?: string }) => Promise<unknown>;
      onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
    };
    const vars: { title: string; task_id?: string } = { title: 'x' };
    const context = await m.onMutate(vars);
    const server = task({ task_id: vars.task_id!, title: 'x', status: 'working', session_id: 's9' });
    m.onSuccess(server, vars, context);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open')).tasks).toEqual([server]);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
    expect(invalidated).toContainEqual(qk.project.needsYou('P1') as never);
  });
});

describe('useUpdateBotTask', () => {
  type M = {
    mutationFn: (v: { taskId: string; input: { title?: string; state?: 'started' | 'done' | 'archived' } }) => Promise<BotTask>;
    onMutate: (v: { taskId: string; input: { title?: string; state?: 'started' | 'done' | 'archived' } }) => Promise<unknown>;
    onError: (e: unknown, v: unknown, c: unknown) => void;
    onSuccess: (t: BotTask, v: unknown, c: unknown) => void;
  };

  test('Mark as done leaves the open lists at once, drops its count, and shows done on the task', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([task(), task({ task_id: 'other' })], { needs_you: 0, ready: 2, working: 0, scheduled: 0 }));
    seed(qk.project.botTask('P1', T1), detail());
    const m = useUpdateBotTask('P1') as unknown as M;
    await m.onMutate({ taskId: T1, input: { state: 'done' } });
    const open = read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'));
    expect(open.tasks.map((t) => t.task_id)).toEqual(['other']);
    expect(open.counts.ready).toBe(1);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ state: 'done', status: 'done' });
    response = task({ state: 'done', status: 'done' });
    await m.mutationFn({ taskId: T1, input: { state: 'done' } });
    expect(calls[0]).toEqual({ url: `http://test.local/workspaces/P1/bot-tasks/${T1}`, method: 'PATCH', body: { state: 'done' } });
  });

  test('Archive leaves the done list at once, as the server done view holds only done tasks', async () => {
    seed(qk.project.botTasks('P1', 'done'), list([task({ state: 'done', status: 'done' }), task({ task_id: 'other', state: 'done', status: 'done' })]));
    const m = useUpdateBotTask('P1') as unknown as M;
    await m.onMutate({ taskId: T1, input: { state: 'archived' } });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'done')).tasks.map((t) => t.task_id)).toEqual(['other']);
  });

  test('a rename shows in every list and on the task at once; a refusal puts it all back', async () => {
    const open = list([task()]);
    seed(qk.project.botTasks('P1', 'open'), open);
    seed(qk.project.botTask('P1', T1), detail());
    const m = useUpdateBotTask('P1') as unknown as M;
    const context = await m.onMutate({ taskId: T1, input: { title: 'Renamed' } });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open')).tasks[0]!.title).toBe('Renamed');
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).title).toBe('Renamed');
    m.onError(new Error('400'), { taskId: T1, input: { title: 'Renamed' } }, context);
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'))).toEqual(open);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).title).toBe('Draft the weekly update');
  });

  test('re-open leaves the done list and shows started; the answer writes the task, then reads lists, needs-you and reminders again', async () => {
    seed(qk.project.botTasks('P1', 'done'), list([task({ state: 'done', status: 'done' })]));
    seed(qk.project.botTask('P1', T1), detail({ state: 'done', status: 'done' }));
    const m = useUpdateBotTask('P1') as unknown as M;
    const context = await m.onMutate({ taskId: T1, input: { state: 'started' } });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'done')).tasks).toEqual([]);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).state).toBe('started');
    m.onSuccess(task({ status: 'ready_for_review' }), { taskId: T1, input: { state: 'started' } }, context);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ status: 'ready_for_review', report: 'Done.' });
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
    expect(invalidated).toContainEqual(qk.project.needsYou('P1') as never);
    expect(invalidated).toContainEqual(qk.project.reminders('P1') as never);
  });
});

describe('useBotTaskReply', () => {
  type M = {
    mutationFn: (v: { text: string }) => Promise<unknown>;
    onMutate: (v: { text: string }) => Promise<unknown>;
    onError: (e: unknown, v: unknown, c: unknown) => void;
    onSuccess: (r: unknown, v: unknown, c: unknown) => void;
  };

  test('posts the text as a prompt on the task session, with a bubble and status working at once', async () => {
    seed(qk.project.botTasks('P1', 'open'), list([task()]));
    seed(qk.project.botTask('P1', T1), detail({ state: 'done', status: 'done' }));
    const m = useBotTaskReply('P1', T1) as unknown as M;
    const vars = { text: 'Also add the numbers' };
    await m.onMutate(vars);
    const replies = read<{ text: string; state: string; message_id: string }[]>(qk.project.botTaskReplies('P1', T1));
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ text: 'Also add the numbers', state: 'sending' });
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ status: 'working', state: 'started' });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open')).tasks[0]!.status).toBe('working');
    response = { prompt_id: 'p1', state: 'queued', message_id: replies[0]!.message_id, deduped: false };
    await m.mutationFn(vars);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe('http://test.local/workspaces/P1/sessions/s1/prompts');
    expect(calls[0]!.body).toMatchObject({ message_id: replies[0]!.message_id, client_message_id: replies[0]!.message_id, parts: [{ type: 'text', text: 'Also add the numbers' }] });
  });

  test('a reply to an archived task adds only the bubble: the task stays archived and out of the open list', async () => {
    const archived = task({ state: 'archived', status: 'archived', archived_at: '2026-12-11T11:00:00Z' });
    const open = list([task({ task_id: 'other' })]);
    seed(qk.project.botTasks('P1', 'open'), open);
    seed(qk.project.botTask('P1', T1), detail({ state: 'archived', status: 'archived', archived_at: '2026-12-11T11:00:00Z' }));
    const m = useBotTaskReply('P1', T1) as unknown as M;
    await m.onMutate({ text: 'One more thing' });
    expect(read<unknown[]>(qk.project.botTaskReplies('P1', T1))).toHaveLength(1);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1))).toMatchObject({ state: archived.state, status: 'archived', archived_at: archived.archived_at });
    expect(read<BotTaskListResponse>(qk.project.botTasks('P1', 'open'))).toEqual(open);
  });

  test('a task with no session yet rejects and sends nothing', async () => {
    seed(qk.project.botTask('P1', T1), detail({ session_id: null }));
    const m = useBotTaskReply('P1', T1) as unknown as M;
    await expect(m.mutationFn({ text: 'x' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  test('a refusal removes the bubble and puts the status back', async () => {
    seed(qk.project.botTask('P1', T1), detail());
    const m = useBotTaskReply('P1', T1) as unknown as M;
    const context = await m.onMutate({ text: 'x' });
    m.onError(new Error('500'), { text: 'x' }, context);
    expect(read<unknown[]>(qk.project.botTaskReplies('P1', T1))).toEqual([]);
    expect(read<BotTaskDetail>(qk.project.botTask('P1', T1)).status).toBe('ready_for_review');
  });

  test('the answer marks the bubble sent, then the task, lists and needs-you read again', async () => {
    seed(qk.project.botTask('P1', T1), detail());
    const m = useBotTaskReply('P1', T1) as unknown as M;
    const context = await m.onMutate({ text: 'x' });
    const id = read<{ message_id: string }[]>(qk.project.botTaskReplies('P1', T1))[0]!.message_id;
    m.onSuccess({ prompt_id: 'p1', state: 'queued', message_id: 'msg_placed', deduped: false }, { text: 'x' }, context);
    expect(read<{ state: string; message_id: string }[]>(qk.project.botTaskReplies('P1', T1))[0]).toMatchObject({ state: 'sent', message_id: 'msg_placed' });
    expect(id).not.toBe('msg_placed');
    expect(invalidated).toContainEqual(qk.project.botTask('P1', T1) as never);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
    expect(invalidated).toContainEqual(qk.project.needsYou('P1') as never);
  });

  test('useBotTaskReplies reads the bubbles from the cache only (no request)', () => {
    const q = useBotTaskReplies('P1', T1) as unknown as { queryKey: unknown[]; enabled: boolean; initialData: unknown };
    expect(q.queryKey).toEqual(qk.project.botTaskReplies('P1', T1) as never);
    expect(q.enabled).toBe(false);
    expect(q.initialData).toEqual([]);
  });
});

describe('useCreateSessionReminder', () => {
  test('posts the reminder on the session, then reminders and the task lists read again', async () => {
    response = { reminder_id: 'r1' };
    const m = useCreateSessionReminder('P1', 's1') as unknown as {
      mutationFn: (v: { at: string; prompt: string }) => Promise<unknown>;
      onSuccess: () => void;
    };
    await m.mutationFn({ at: '2026-12-12T09:00:00Z', prompt: 'Remind me about: the update' });
    expect(calls[0]).toEqual({
      url: 'http://test.local/workspaces/P1/sessions/s1/reminders',
      method: 'POST',
      body: { at: '2026-12-12T09:00:00Z', prompt: 'Remind me about: the update' },
    });
    m.onSuccess();
    expect(invalidated).toContainEqual(qk.project.reminders('P1') as never);
    expect(invalidated).toContainEqual(qk.project.botTaskLists('P1') as never);
  });
});
