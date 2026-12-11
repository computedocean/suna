import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskStatusLine } from './bots';

describe('taskStatusLine', () => {
  test('one line per status, with its time, step or summary', () => {
    const base = { next_at: null, current_step: null, summary: null };
    expect(taskStatusLine({ ...base, status: 'working' })).toBe('Working · Planning the steps…');
    expect(taskStatusLine({ ...base, status: 'working', current_step: 'Install the repo' })).toBe('Working · Install the repo');
    expect(taskStatusLine({ ...base, status: 'scheduled', next_at: '2026-12-11T16:04:00.000Z' })).toBe('Scheduled · 2026-12-11 16:04 UTC');
    expect(taskStatusLine({ ...base, status: 'ready_for_review', summary: 'The total is 1,200.' })).toBe('Ready for review · The total is 1,200.');
    expect(taskStatusLine({ ...base, status: 'needs_you' })).toBe('Needs you');
  });
});

// ── The real CLI process against a fake Bot Tasks API ────────────────────────

interface Req {
  method: string;
  path: string;
  search: string;
  auth: string;
  body: Record<string, unknown>;
}

const TASK = {
  kind: 'task',
  task_id: '3f9a1c2e-7b04-4c1e-9a2d-0d5e6f7a8b9c',
  bot_id: 'ledger',
  title: 'Total the invoices',
  brief: '',
  state: 'started',
  origin: 'person',
  status: 'ready_for_review',
  session_id: 'sess-1',
  run_id: 'run-1',
  current_step: null,
  steps: [],
  summary: 'The total is 1,200.',
  next_at: null,
  created_at: '2026-12-11T10:00:00.000Z',
  updated_at: '2026-12-11T10:05:00.000Z',
  started_at: '2026-12-11T10:00:00.000Z',
  done_at: null,
  archived_at: null,
};

const requests: Req[] = [];
let server: ReturnType<typeof Bun.serve>;
let home = '';

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'bots-cli-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'GET' ? {} : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
      requests.push({ method: req.method, path: url.pathname, search: url.search, auth: req.headers.get('authorization') ?? '', body });
      if (url.pathname === '/v1/workspaces/p1/bot-tasks' && req.method === 'GET') {
        return Response.json({ tasks: [TASK, { ...TASK, task_id: 'b'.repeat(8) + TASK.task_id.slice(8), title: 'Send the reminder', status: 'scheduled', next_at: '2026-12-11T16:04:00.000Z' }], counts: { needs_you: 0, ready: 1, working: 0, scheduled: 1 } });
      }
      if (url.pathname === '/v1/workspaces/p1/bots/ledger/tasks' && req.method === 'POST') {
        return Response.json({ ...TASK, task_id: body.task_id, title: body.title, brief: body.brief ?? '', status: 'working', summary: null }, { status: 201 });
      }
      if (url.pathname === '/v1/workspaces/p1/bots/nobody/tasks') return Response.json({ error: 'bot_not_found', message: 'No Bot nobody.' }, { status: 404 });
      const patch = /^\/v1\/workspaces\/p1\/bot-tasks\/([^/]+)$/.exec(url.pathname);
      if (patch && req.method === 'PATCH') {
        return Response.json({ ...TASK, task_id: patch[1], state: body.state, status: body.state, done_at: body.state === 'done' ? '2026-12-11T10:06:00.000Z' : null });
      }
      return Response.json({ error: 'unexpected', message: `${req.method} ${url.pathname}` }, { status: 500 });
    },
  });
});

afterAll(() => server.stop(true));

async function cli(args: string[], stdin?: string) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, '..', 'index.ts'), 'bots', ...args], {
    env: {
      ...process.env,
      HOME: home,
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`,
      KORTIX_TOKEN: 'person',
      KORTIX_PROJECT_ID: 'p1',
      KORTIX_SESSION_ID: '',
      KORTIX_FEATURE_FLAGS: 'kortix_bot,reminders',
      NO_COLOR: '1',
    },
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, out: stdout + stderr };
}

const last = () => requests.at(-1)!;

describe('kortix bots tasks', () => {
  test('ls lists the tasks with their status and the counts; --bot and --view reach the query', async () => {
    const ls = await cli(['tasks', 'ls']);
    expect(ls.code).toBe(0);
    expect(last()).toMatchObject({ method: 'GET', path: '/v1/workspaces/p1/bot-tasks', search: '?view=open', auth: 'Bearer person' });
    expect(ls.stdout).toContain('Ready for review 1');
    expect(ls.stdout).toContain('Total the invoices');
    expect(ls.stdout).toContain('Ready for review · The total is 1,200.');
    expect(ls.stdout).toContain('Scheduled · 2026-12-11 16:04 UTC');

    const scheduled = await cli(['tasks', 'ls', '--bot', 'ledger', '--view', 'scheduled', '--json']);
    expect(scheduled.code).toBe(0);
    expect(last().search).toBe('?bot=ledger&view=scheduled');
    expect(JSON.parse(scheduled.stdout).counts).toEqual({ needs_you: 0, ready: 1, working: 0, scheduled: 1 });
  });

  test('add posts a client task id, the title and the brief from a file or stdin', async () => {
    const added = await cli(['tasks', 'add', 'Draft', 'the weekly update', '--bot', 'ledger', '--json']);
    expect(added.code).toBe(0);
    expect(last()).toMatchObject({ method: 'POST', path: '/v1/workspaces/p1/bots/ledger/tasks', body: { title: 'Draft the weekly update' } });
    expect(last().body.task_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(last().body.brief).toBeUndefined();
    expect(JSON.parse(added.stdout)).toMatchObject({ status: 'working', title: 'Draft the weekly update' });

    const file = join(home, 'brief.md');
    writeFileSync(file, '  Cover sales and hiring.\n');
    // --agent is the flag's name; --bot (above) stays accepted.
    expect((await cli(['tasks', 'add', 'Plan the offsite', '--agent', 'ledger', '--brief', file])).code).toBe(0);
    expect(last().path).toBe('/v1/workspaces/p1/bots/ledger/tasks');
    expect(last().body).toMatchObject({ title: 'Plan the offsite', brief: 'Cover sales and hiring.' });

    const piped = await cli(['tasks', 'add', 'Book the room', '--bot', 'ledger', '--brief', '-'], 'For 12 people.\n');
    expect(piped.code).toBe(0);
    expect(piped.stdout).toContain('Task added: Book the room');
    expect(piped.stdout).toContain('Working · Planning the steps…');
    expect(last().body).toMatchObject({ brief: 'For 12 people.' });
  });

  test('done and archive patch the state', async () => {
    const done = await cli(['tasks', 'done', TASK.task_id]);
    expect(done.code).toBe(0);
    expect(last()).toMatchObject({ method: 'PATCH', path: `/v1/workspaces/p1/bot-tasks/${TASK.task_id}`, body: { state: 'done' } });
    expect(done.stdout).toContain('Marked as done: Total the invoices');
    const archived = await cli(['tasks', 'archive', TASK.task_id, '--json']);
    expect(archived.code).toBe(0);
    expect(last().body).toEqual({ state: 'archived' });
    expect(JSON.parse(archived.stdout).status).toBe('archived');
  });

  test('bad input fails before any request; an API refusal exits 1 with its message', async () => {
    const before = requests.length;
    expect((await cli(['tasks', 'add', 'No agent'])).out).toContain('--agent <slug>');
    expect((await cli(['tasks', 'add', '--bot', 'ledger'])).out).toContain('task title');
    expect((await cli(['tasks', 'add', 'x'.repeat(201), '--bot', 'ledger'])).out).toContain('at most 200');
    expect((await cli(['tasks', 'ls', '--view', 'later'])).out).toContain('--view must be open, scheduled or done');
    expect((await cli(['tasks', 'done', 'abc'])).out).toContain('is not a task id');
    const unknown = await cli(['tasks', 'rename']);
    expect(unknown.code).not.toBe(0);
    expect(unknown.out).toContain('Unknown subcommand');
    expect(requests.length).toBe(before);

    const refused = await cli(['tasks', 'add', 'Hello', '--bot', 'nobody']);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('No Bot nobody.');
  });

  test('--help prints the usage without a request', async () => {
    const before = requests.length;
    const helped = await cli(['--help']);
    expect(helped.code).toBe(0);
    expect(helped.out).toContain('kortix bots tasks <subcommand>');
    expect(requests.length).toBe(before);
  });
});
