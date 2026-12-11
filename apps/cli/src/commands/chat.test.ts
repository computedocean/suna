import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorLabel, type ChatMessage, type ChatMessagesPage, renderHistory } from './chat';

const message = (seq: number, author: ChatMessage['author'], text: string, files: ChatMessage['files'] = []): ChatMessage => ({
  message_id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
  chat_id: '11111111-1111-4111-8111-111111111111',
  seq,
  author,
  user_id: author === 'person' ? '22222222-2222-4222-8222-222222222222' : null,
  session_id: 'sess-1',
  run_id: null,
  task_id: null,
  text,
  files,
  source: author === 'person' ? 'person' : 'cli',
  created_at: `2026-12-11T14:0${seq % 10}:00.000Z`,
});

const PAGE: ChatMessagesPage = {
  messages: [message(12, 'person', 'Can you total the invoices?'), message(13, 'agent', 'The total is 1,200.\nDetails below.', [{ path: '/workspace/out/total.csv', kind: 'file' }])],
  has_more: true,
};

describe('authorLabel', () => {
  test('the agent is "you" in its session; the person is "you" outside one', () => {
    expect(authorLabel({ author: 'agent' }, { kind: 'session' })).toBe('you');
    expect(authorLabel({ author: 'person' }, { kind: 'session' })).toBe('person');
    expect(authorLabel({ author: 'person' }, { kind: 'person', agent: 'ledger' })).toBe('you');
    expect(authorLabel({ author: 'agent' }, { kind: 'person', agent: 'ledger' })).toBe('ledger');
  });
});

// Style codes exist only on a TTY; the assertions read the plain text.
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

describe('renderHistory', () => {
  test('one block per message, its files, and the command for the page before it', () => {
    const out = plain(renderHistory(PAGE, { kind: 'session' }, { search: 'total', limit: 2 }));
    expect(out).toContain('#12  person · 2026-12-11 14:02 UTC\n  Can you total the invoices?');
    expect(out).toContain('#13  you · 2026-12-11 14:03 UTC\n  The total is 1,200.\n  Details below.\n  file  /workspace/out/total.csv');
    expect(out).toContain('Older messages: kortix board history --before 12 --limit 2 --search "total"');
    expect(plain(renderHistory({ ...PAGE, has_more: false }, { kind: 'person', agent: 'ledger' }))).not.toContain('Older messages');
    expect(plain(renderHistory(PAGE, { kind: 'person', agent: 'ledger' }))).toContain('kortix board history ledger --before 12');
  });

  test('an empty page says so; a search names its text; escape sequences never reach the terminal', () => {
    expect(plain(renderHistory({ messages: [], has_more: false }, { kind: 'session' }))).toContain('No messages yet.');
    expect(plain(renderHistory({ messages: [], has_more: false }, { kind: 'session' }, { search: 'deck' }))).toContain('No messages contain "deck".');
    // The person's own text is printed raw, never as escape sequences.
    expect(renderHistory({ messages: [message(1, 'person', 'hi \x1b[31mred')], has_more: false }, { kind: 'session' })).toContain('hi ?red');
  });
});

// ── The real CLI process against a fake chat-messages API ────────────────────

interface Req {
  method: string;
  path: string;
  search: string;
  auth: string;
  body: Record<string, unknown>;
}

const requests: Req[] = [];
let server: ReturnType<typeof Bun.serve>;
let home = '';

beforeAll(() => {
  // The real path: the child's working directory is (macOS /var is /private/var).
  home = realpathSync(mkdtempSync(join(tmpdir(), 'chat-cli-')));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization') ?? '';
      const body = req.method === 'GET' ? {} : ((await req.json().catch(() => ({}))) as Record<string, unknown>);
      requests.push({ method: req.method, path: url.pathname, search: url.search, auth, body });
      if (url.pathname === '/v1/me') {
        // A sandbox token knows its session; a person's token has none.
        const session = auth === 'Bearer box-token' ? { session_id: 'sess-9', project_id: 'p1' } : { session_id: null, project_id: null };
        return Response.json({ user_id: '22222222-2222-4222-8222-222222222222', accounts: [], token_context: session });
      }
      const post = /^\/v1\/workspaces\/p1\/sessions\/(sess-1|sess-9)\/chat-messages$/.exec(url.pathname);
      if (post && req.method === 'POST') {
        const files = ((body.files as Array<{ path: string }> | undefined) ?? []).map((file) => ({ path: file.path, kind: 'file' }));
        return Response.json({ message: { ...message(14, 'agent', String(body.text), files), message_id: body.message_id, session_id: post[1] } }, { status: 201 });
      }
      if (post && req.method === 'GET') return Response.json(PAGE);
      if (url.pathname === '/v1/workspaces/p1/bots/ledger/messages') return Response.json({ ...PAGE, has_more: false });
      if (url.pathname.endsWith('/chat-messages') || url.pathname === '/v1/workspaces/p1/bots/nobody/messages') {
        // The API's error shape (routes/bots.ts): the text in `error`, the reason in `code`.
        return Response.json({ error: 'This session is not an agent chat or one of its tasks.', code: 'bot_not_found' }, { status: 404 });
      }
      return Response.json({ error: 'unexpected', message: `${req.method} ${url.pathname}` }, { status: 500 });
    },
  });
});

afterAll(() => server.stop(true));

interface Run {
  session?: string;
  token?: string;
  flags?: string;
  stdin?: string;
  /** The top-level command: `chat` (default) or `board`. */
  command?: 'chat' | 'board';
}

async function cli(args: string[], run: Run = {}) {
  const proc = Bun.spawn(['bun', join(import.meta.dir, '..', 'index.ts'), run.command ?? 'chat', ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
      KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`,
      KORTIX_TOKEN: run.token ?? 'agent-token',
      KORTIX_PROJECT_ID: 'p1',
      KORTIX_SESSION_ID: run.session ?? 'sess-1',
      KORTIX_FEATURE_FLAGS: run.flags ?? 'kortix_bot,reminders',
      NO_COLOR: '1',
    },
    stdin: run.stdin === undefined ? 'ignore' : new Blob([run.stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, stdout, stderr, out: stdout + stderr };
}

const last = () => requests.at(-1)!;
const OUTSIDE: Run = { session: '', token: 'person-token' };

describe('kortix board post (inside a session)', () => {
  test('posts the text to its own session with a client message id; send is the same command', async () => {
    const posted = await cli(['post', 'The total is 1,200.']);
    expect(posted.code).toBe(0);
    expect(last()).toMatchObject({ method: 'POST', path: '/v1/workspaces/p1/sessions/sess-1/chat-messages', auth: 'Bearer agent-token', body: { text: 'The total is 1,200.' } });
    expect(last().body.message_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(last().body.files).toBeUndefined();
    expect(posted.stdout).toContain('Posted to the chat (#14).');

    const sent = await cli(['send', 'Done.']);
    expect(sent.code).toBe(0);
    expect(last()).toMatchObject({ method: 'POST', path: '/v1/workspaces/p1/sessions/sess-1/chat-messages', body: { text: 'Done.' } });
  });

  test('--file attaches absolute paths; --json prints the stored message', async () => {
    mkdirSync(join(home, 'out'), { recursive: true });
    writeFileSync(join(home, 'out', 'deck.pdf'), 'pdf');
    writeFileSync(join(home, 'notes.md'), 'notes');
    const posted = await cli(['post', 'Here is the deck.', '--file', 'out/deck.pdf', '--file', join(home, 'notes.md'), '--json']);
    expect(posted.code).toBe(0);
    expect(last().body.files).toEqual([{ path: join(home, 'out', 'deck.pdf') }, { path: join(home, 'notes.md') }]);
    const answer = JSON.parse(posted.stdout) as { message: ChatMessage };
    expect(answer.message).toMatchObject({ seq: 14, author: 'agent', text: 'Here is the deck.' });
    expect(answer.message.files.map((file) => file.path)).toEqual([join(home, 'out', 'deck.pdf'), join(home, 'notes.md')]);
  });

  test('the text comes from stdin with -, and text that starts with a dash is text', async () => {
    expect((await cli(['post', '-'], { stdin: '## Summary\n\n- 3 of 4 checks pass\n' })).code).toBe(0);
    expect(last().body.text).toBe('## Summary\n\n- 3 of 4 checks pass');
    expect((await cli(['post', '- first point\n- second point'])).code).toBe(0);
    expect(last().body.text).toBe('- first point\n- second point');
    expect((await cli(['post', '--', '-5 degrees outside'])).code).toBe(0);
    expect(last().body.text).toBe('-5 degrees outside');
  });

  test('a shell without KORTIX_SESSION_ID posts to the session its sandbox token belongs to', async () => {
    const posted = await cli(['post', 'From a background job.'], { session: '', token: 'box-token' });
    expect(posted.code).toBe(0);
    expect(requests.at(-2)).toMatchObject({ method: 'GET', path: '/v1/me', auth: 'Bearer box-token' });
    expect(last()).toMatchObject({ method: 'POST', path: '/v1/workspaces/p1/sessions/sess-9/chat-messages', body: { text: 'From a background job.' } });
  });

  test('a session that is no agent chat exits 1 with the API message', async () => {
    const refused = await cli(['post', 'Hello'], { session: 'sess-other' });
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('This session is not an agent chat or one of its tasks.');
  });
});

describe('kortix board history', () => {
  test('inside a session it reads the chat through the session, with the paging and search query', async () => {
    const read = await cli(['history', '--limit', '20', '--before', '15', '--search', 'invoice']);
    expect(read.code).toBe(0);
    expect(last()).toMatchObject({ method: 'GET', path: '/v1/workspaces/p1/sessions/sess-1/chat-messages', search: '?before=15&limit=20&q=invoice', auth: 'Bearer agent-token' });
    // The first line an agent reads is the first message, not a blank line.
    expect(read.stdout.startsWith('#12') || read.stdout.startsWith('\u001b[1m#12')).toBe(true);
    expect(read.stdout).toContain('#12  person · 2026-12-11 14:02 UTC');
    expect(read.stdout).toContain('#13  you · 2026-12-11 14:03 UTC');
    expect(read.stdout).toContain('Older messages: kortix board history --before 12 --limit 20 --search "invoice"');

    const json = await cli(['history', '--json']);
    expect(json.code).toBe(0);
    expect(last().search).toBe('');
    expect(JSON.parse(json.stdout)).toEqual(PAGE);
  });

  test('outside a session it reads the person\'s own chat with the named agent', async () => {
    const read = await cli(['history', 'ledger'], OUTSIDE);
    expect(read.code).toBe(0);
    expect(last()).toMatchObject({ method: 'GET', path: '/v1/workspaces/p1/bots/ledger/messages', auth: 'Bearer person-token' });
    expect(read.stdout).toContain('#12  you · 2026-12-11 14:02 UTC');
    expect(read.stdout).toContain('#13  ledger · 2026-12-11 14:03 UTC');

    const refused = await cli(['history', 'nobody'], OUTSIDE);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('This session is not an agent chat or one of its tasks.');
  });

  test('outside a session, history needs the agent and post is refused, without a chat request', async () => {
    const before = requests.length;
    const history = await cli(['history'], OUTSIDE);
    expect(history.code).toBe(2);
    expect(history.out).toContain('Outside a session, name the agent: kortix board history <agent>.');
    const post = await cli(['post', 'Hello'], OUTSIDE);
    expect(post.code).toBe(2);
    expect(post.out).toContain('Only an agent posts');
    expect(post.out).toContain('kortix chat <session-id> -p');
    const named = await cli(['post', 'ledger', 'Hello'], OUTSIDE);
    expect(named.code).toBe(2);
    expect(named.out).toContain('Only an agent posts');
    // The token is asked for its session (it has none); nothing reaches a chat route.
    expect(requests.slice(before).map((r) => r.path)).toEqual(['/v1/me', '/v1/me']);
  });
});

describe('kortix board post|history input', () => {
  test('bad input exits 2 before any request', async () => {
    mkdirSync(join(home, 'a-dir'), { recursive: true });
    const before = requests.length;
    const cases: Array<[string[], string]> = [
      [['post'], 'Pass the text'],
      [['post', '   '], 'Pass the text'],
      [['post', 'x'.repeat(20_001)], 'at most 20000'],
      [['post', 'All', 'done'], 'Pass the text as one quoted argument'],
      [['post', 'one', 'two', 'three'], 'Pass the text as one quoted argument'],
      [['post', 'Hi', '--file', 'missing.pdf'], '--file missing.pdf: no such file.'],
      [['post', 'Hi', '--file', 'a-dir'], '--file a-dir: not a file.'],
      [['post', 'Hi', ...Array.from({ length: 11 }, () => ['--file', 'notes.md']).flat()], 'At most 10 --file'],
      [['post', 'Hi', '--limit', '5'], 'are for kortix board history'],
      [['post', 'Hi', '--bogus'], 'Unknown option --bogus'],
      [['history', '--file', 'notes.md'], '--file is for kortix board post.'],
      [['history', 'a', 'b'], 'Pass at most one agent'],
      [['history', '--limit', '0'], '--limit must be a whole number from 1 to 200'],
      [['history', '--limit', '201'], '--limit must be a whole number from 1 to 200'],
      [['history', '--limit', 'ten'], '--limit must be a whole number from 1 to 200'],
      [['history', '--before', '0'], '--before must be a message number'],
      [['history', '--search', '  '], 'Pass the text to search for'],
      [['history', '--search', 's'.repeat(201)], 'at most 200'],
      [['history', '--limit'], '--limit requires a value'],
    ];
    const runs = await Promise.all(cases.map(([args]) => cli(args)));
    runs.forEach((run, i) => {
      expect({ args: cases[i][0].join(' ').slice(0, 60), code: run.code }).toEqual({ args: cases[i][0].join(' ').slice(0, 60), code: 2 });
      expect(run.out).toContain(cases[i][1]);
    });
    expect(requests.length).toBe(before);
  });

  test('kortix board with a verb other than post, send or history is a usage error: exit 2 on stderr, before any request', async () => {
    const before = requests.length;
    for (const verb of ['histroy', 'list']) {
      const run = await cli([verb, 'Hello'], { command: 'board' });
      expect(run.code).toBe(2);
      expect(run.stdout).toBe('');
      expect(run.stderr).toContain(`Unknown subcommand ${verb}. Run kortix board --help.`);
    }
    expect(requests.length).toBe(before);
  });

  test('a workspace without the kortix_bot flag exits 1 without a request', async () => {
    const before = requests.length;
    const off = await cli(['post', 'Hello'], { flags: 'reminders' });
    expect(off.code).toBe(1);
    expect(off.out).toContain('`kortix board post` is behind the `kortix_bot` feature flag');
    expect((await cli(['history', 'ledger'], { ...OUTSIDE, flags: 'reminders' })).code).toBe(1);
    expect(requests.length).toBe(before);
  });

  test('--help prints the usage without a request; every other first word stays the session chat', async () => {
    const before = requests.length;
    for (const verb of ['post', 'send', 'history']) {
      const helped = await cli([verb, '--help']);
      expect(helped.code).toBe(0);
      expect(helped.out).toContain('kortix board post|history');
    }
    const repl = await cli(['--help']);
    expect(repl.code).toBe(0);
    expect(repl.out).toContain('kortix sessions chat [<session-id>]');
    expect(requests.length).toBe(before);
  });
});
