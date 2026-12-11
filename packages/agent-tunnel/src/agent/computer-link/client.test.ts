import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  COMPUTER_LINK_CLOSE_SUPERSEDED,
  COMPUTER_LINK_MAX_IO,
  ComputerFrameKind,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
  parseComputerHello,
  type ComputerHello,
  type ComputerLinkOpen,
  type ComputerRequest,
  COMPUTER_LINK_TICKET_HEADER,
} from '../../shared/computer-link';
import { ComputerAnswers, type ComputerSystem } from './answer';
import {
  ComputerLinkClient,
  buildComputerHello,
  linkDialUrl,
  redialDelay,
  stoppedSandboxDelay,
  type ComputerLinkClientOptions,
  type LinkSocketLike,
  type LinkState,
  type LinkTimers,
} from './client';
import { ComputerPolicy } from './policy';

const TICKET = 'A'.repeat(43);
const TICKET_2 = 'B'.repeat(43);
const TOKEN = 'kortix_tnl_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
const TUNNEL = '00000000-0000-4000-8000-000000000001';

async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await Bun.sleep(5);
  }
}

// ── A fake daemon on a real port ────────────────────────────────────────────

interface Conn {
  url: URL;
  headers: Record<string, string>;
  frames: Array<{ kind: number; id: number; body: Uint8Array }>;
  closed: { code: number; reason: string } | null;
  send(kind: number, id: number, body?: Uint8Array): void;
  request(id: number, json: unknown, bytes?: Uint8Array): void;
  response(id: number): Promise<{ json: any; bytes: Uint8Array }>;
}

function fakeDaemon(options: { status?: number; silent?: boolean } = {}) {
  const conns: Conn[] = [];
  const server = Bun.serve<{ url: URL; headers: Record<string, string> }, never>({
    port: 0,
    fetch(req, srv) {
      if (options.status) return new Response('no', { status: options.status });
      const data = { url: new URL(req.url), headers: Object.fromEntries(req.headers) };
      if (srv.upgrade(req, { data })) return undefined;
      return new Response('upgrade required', { status: 426 });
    },
    websocket: {
      open(ws) {
        const conn: Conn = {
          url: ws.data.url,
          headers: ws.data.headers,
          frames: [],
          closed: null,
          send: (kind, id, body) => ws.send(encodeComputerFrame(kind as never, id, body)),
          request: (id, json, bytes) => ws.send(encodeComputerFrame(ComputerFrameKind.REQUEST, id, encodeComputerMessage(json, bytes))),
          response: async (id) => {
            await until(() => conn.frames.some((f) => f.kind === ComputerFrameKind.RESPONSE && f.id === id));
            const frame = conn.frames.find((f) => f.kind === ComputerFrameKind.RESPONSE && f.id === id)!;
            const message = decodeComputerMessage(frame.body)!;
            return { json: message.json, bytes: message.bytes };
          },
        };
        (ws as unknown as { conn: Conn }).conn = conn;
        conns.push(conn);
      },
      message(ws, data) {
        const conn = (ws as unknown as { conn: Conn }).conn;
        const raw = new Uint8Array(data as unknown as ArrayBuffer);
        // As the daemon: a frame above the file limit is accepted only as a clipboard image answer.
        const frame =
          decodeComputerFrame(raw) ??
          (raw[0] === ComputerFrameKind.RESPONSE ? { kind: raw[0], id: new DataView(raw.buffer, raw.byteOffset).getUint32(1, false), body: raw.subarray(5) } : null);
        if (!frame) return;
        conn.frames.push({ kind: frame.kind, id: frame.id, body: new Uint8Array(frame.body) });
        if (frame.kind === ComputerFrameKind.PING && !options.silent) ws.send(encodeComputerFrame(ComputerFrameKind.PONG, frame.id));
      },
      close(ws, code, reason) {
        (ws as unknown as { conn: Conn }).conn.closed = { code, reason };
      },
    },
  });
  return { server, conns, runtimeUrl: `http://127.0.0.1:${server.port}/v1/p/ext-1/8000` };
}

const servers: Array<{ stop: (force?: boolean) => void }> = [];
const clients: ComputerLinkClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.stop('test over');
  for (const server of servers.splice(0)) server.stop(true);
});

function target(runtimeUrl: string, ticket = TICKET): ComputerLinkOpen {
  return { sessionId: 'ses_1', projectId: 'prj_1', runtimeUrl, ticket, sessionTitle: 'Fix the login bug' };
}

const HELLO: ComputerHello = buildComputerHello({
  os: 'linux',
  hostname: 'laptop',
  user: 'ada',
  home: '/home/ada',
  readOnly: false,
  desktop: true,
  agentVersion: '0.0.0-test',
});

function client(options: Partial<ComputerLinkClientOptions> & { target: ComputerLinkOpen }): ComputerLinkClient {
  const c = new ComputerLinkClient({
    token: TOKEN,
    tunnelId: TUNNEL,
    userAgent: 'kortix-agent-tunnel/0.0.0-test',
    hello: () => HELLO,
    answer: async () => ({ response: { ok: true, result: {} } }),
    ...options,
  });
  clients.push(c);
  return c;
}

// ── The hello ───────────────────────────────────────────────────────────────

describe('the hello', () => {
  test('macOS maps /Users and both /var/folders spellings', () => {
    const hello = buildComputerHello({ os: 'macos', hostname: 'Ada’s MacBook', user: 'ada', home: '/Users/ada', readOnly: false, desktop: true, agentVersion: '1.2.3' });
    expect(hello).toEqual({
      v: 1,
      os: 'macos',
      hostname: 'Ada’s MacBook',
      user: 'ada',
      home: '/Users/ada',
      mapPaths: ['/Users', '/var/folders', '/private/var/folders'],
      readOnly: false,
      clipboard: true,
      open: true,
      notify: true,
      agentVersion: '1.2.3',
    });
    expect(parseComputerHello(hello)).toEqual(hello);
  });

  test('Linux maps the home folder; Windows maps nothing; desktop off and read only show', () => {
    const linux = buildComputerHello({ os: 'linux', hostname: 'box', user: 'ada', home: '/home/ada', readOnly: true, desktop: false, agentVersion: '1' });
    expect(linux).toMatchObject({ os: 'linux', mapPaths: ['/home/ada'], readOnly: true, clipboard: false, open: false, notify: false });
    const windows = buildComputerHello({ os: 'windows', hostname: 'pc', user: 'ada', home: 'C:\\Users\\ada', readOnly: false, desktop: true, agentVersion: '1' });
    expect(windows).toMatchObject({ os: 'windows', mapPaths: [] });
    expect(parseComputerHello(linux)).not.toBeNull();
    expect(parseComputerHello(windows)).not.toBeNull();
  });

  // CASA ADA 2.1.1: no credential in the URL. The ticket travels in
  // COMPUTER_LINK_TICKET_HEADER; the API refuses `?ticket=` with 426.
  test('the dial URL is the runtime URL as ws(s) with the link path, and carries no ticket', () => {
    expect(linkDialUrl('https://api.kortix.com/v1/p/ext-1/8000')).toBe('wss://api.kortix.com/v1/p/ext-1/8000/kortix/link');
    expect(linkDialUrl('http://127.0.0.1:8008/v1/p/ext-1/8000/?ticket=old')).toBe('ws://127.0.0.1:8008/v1/p/ext-1/8000/kortix/link');
  });
});

// ── The wire, against a real socket ─────────────────────────────────────────

describe('the link against a fake daemon', () => {
  test('dials with the ticket and the machine credential in headers, none in the URL, then sends the hello first', async () => {
    const daemon = fakeDaemon();
    servers.push(daemon.server);
    const states: LinkState[] = [];
    client({ target: target(daemon.runtimeUrl), onState: (s) => states.push(s) }).start();
    await until(() => daemon.conns[0]?.frames.length === 1);
    const conn = daemon.conns[0]!;
    expect(conn.url.pathname).toBe('/v1/p/ext-1/8000/kortix/link');
    expect(conn.url.search).toBe('');
    expect(conn.headers[COMPUTER_LINK_TICKET_HEADER.toLowerCase()]).toBe(TICKET);
    expect(conn.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(conn.headers['x-tunnel-id']).toBe(TUNNEL);
    expect(conn.headers['user-agent']).toBe('kortix-agent-tunnel/0.0.0-test');
    const hello = conn.frames[0]!;
    expect(hello.kind).toBe(ComputerFrameKind.HELLO);
    expect(hello.id).toBe(0);
    expect(parseComputerHello(JSON.parse(new TextDecoder().decode(hello.body)))).toEqual(HELLO);
    await until(() => states.includes('linked'));
  });

  test('pings on its interval and answers a ping with a pong', async () => {
    const daemon = fakeDaemon();
    servers.push(daemon.server);
    client({ target: target(daemon.runtimeUrl), limits: { pingMs: 30 } }).start();
    await until(() => daemon.conns[0]?.frames.filter((f) => f.kind === ComputerFrameKind.PING).length >= 2);
    daemon.conns[0]!.send(ComputerFrameKind.PING, 77);
    await until(() => daemon.conns[0]!.frames.some((f) => f.kind === ComputerFrameKind.PONG && f.id === 77));
    expect(daemon.conns).toHaveLength(1);
  });

  test('a daemon silent for the dead window is dropped and dialed again', async () => {
    const daemon = fakeDaemon({ silent: true });
    servers.push(daemon.server);
    client({ target: target(daemon.runtimeUrl), limits: { pingMs: 20, deadAfterMs: 120 } }).start();
    await until(() => daemon.conns.length >= 2, 4_000);
    await until(() => daemon.conns[0]!.closed !== null);
    expect(daemon.conns[0]!.closed!.code).toBe(4000);
  });

  test('a link with no request for the idle window closes cleanly and stays closed', async () => {
    const daemon = fakeDaemon();
    servers.push(daemon.server);
    const states: Array<[LinkState, string]> = [];
    client({ target: target(daemon.runtimeUrl), limits: { pingMs: 20, idleMs: 150 }, onState: (s, r) => states.push([s, r]) }).start();
    await until(() => daemon.conns[0]?.closed !== null && daemon.conns[0]?.closed !== undefined, 4_000);
    // Bun's client drops the close reason (Node sends it): the code is on the wire, the reason in the state.
    expect(daemon.conns[0]!.closed!.code).toBe(1000);
    expect(states.at(-1)).toEqual(['stopped', 'idle']);
    await Bun.sleep(100);
    expect(daemon.conns).toHaveLength(1);
  });

  test('a 404 at the upgrade means the session is gone: the link stops', async () => {
    const daemon = fakeDaemon({ status: 404 });
    servers.push(daemon.server);
    const states: Array<[LinkState, string]> = [];
    client({ target: target(daemon.runtimeUrl), onState: (s, r) => states.push([s, r]) }).start();
    await until(() => states.some(([s]) => s === 'stopped'), 4_000);
    expect(states.at(-1)![1]).toContain('404');
  });

  test('answers requests concurrently, at most 32 at once, and honors CANCEL', async () => {
    const daemon = fakeDaemon();
    servers.push(daemon.server);
    const pending: Array<{ id: string; release: () => void; signal: AbortSignal }> = [];
    let running = 0;
    let most = 0;
    client({
      target: target(daemon.runtimeUrl),
      answer: (request, _bytes, signal) =>
        new Promise((resolve) => {
          running++;
          most = Math.max(most, running);
          pending.push({
            id: (request as { path: string }).path,
            signal,
            release: () => {
              running--;
              resolve({ response: { ok: true, result: { path: (request as { path: string }).path } } });
            },
          });
        }),
    }).start();
    await until(() => daemon.conns[0]?.frames.length === 1);
    const conn = daemon.conns[0]!;
    for (let id = 1; id <= 40; id++) conn.request(id, { op: 'fs.lstat', path: `/home/ada/${id}` });
    await until(() => pending.length === 32);
    await Bun.sleep(50);
    expect(pending).toHaveLength(32);
    conn.send(ComputerFrameKind.CANCEL, 3);
    await until(() => pending.find((p) => p.id === '/home/ada/3')!.signal.aborted);
    conn.send(ComputerFrameKind.CANCEL, 40); // still queued: dropped before it starts
    for (let round = 0; round < 3; round++) {
      for (const p of pending.splice(0)) p.release();
      await Bun.sleep(30);
    }
    for (const id of [1, 2, 4, 33, 39]) expect((await conn.response(id)).json.result.path).toBe(`/home/ada/${id}`);
    await Bun.sleep(50);
    const answered = new Set(conn.frames.filter((f) => f.kind === ComputerFrameKind.RESPONSE).map((f) => f.id));
    expect(answered.has(3)).toBe(false);
    expect(answered.has(40)).toBe(false);
    expect(answered.size).toBe(38);
    expect(most).toBe(32);
  });

  test('a clipboard image larger than a file frame goes through; any other oversized answer is EFBIG', async () => {
    const daemon = fakeDaemon();
    servers.push(daemon.server);
    const image = randomBytes(3 * 1024 * 1024);
    client({
      target: target(daemon.runtimeUrl),
      answer: async (request) => ({ response: { ok: true, result: {} }, bytes: request.op === 'clipboard.read' ? image : randomBytes(COMPUTER_LINK_MAX_IO + 70 * 1024) }),
    }).start();
    await until(() => daemon.conns[0]?.frames.length === 1);
    daemon.conns[0]!.request(1, { op: 'clipboard.read', type: 'image/png' });
    const read = await daemon.conns[0]!.response(1);
    expect(Buffer.from(read.bytes).equals(image)).toBe(true);
    daemon.conns[0]!.request(2, { op: 'fs.lstat', path: '/home/ada' });
    expect((await daemon.conns[0]!.response(2)).json).toMatchObject({ ok: false, error: { code: 'EFBIG' } });
  });

  test('a malformed request is EINVAL', async () => {
    const daemon = fakeDaemon();
    servers.push(daemon.server);
    client({ target: target(daemon.runtimeUrl) }).start();
    await until(() => daemon.conns[0]?.frames.length === 1);
    daemon.conns[0]!.request(9, { op: 'fs.pread', path: '/x', offset: 0, length: COMPUTER_LINK_MAX_IO + 1 });
    expect((await daemon.conns[0]!.response(9)).json).toMatchObject({ ok: false, error: { code: 'EINVAL' } });
  });
});

// ── Every file operation, on real files ─────────────────────────────────────

describe('file operations over the link', () => {
  let base = '';
  let home = '';
  const big = randomBytes(300 * 1024 + 7);
  let conn: Conn;

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'computer-link-fs-')));
    home = join(base, 'home', 'ada');
    const put = (rel: string, data: string | Uint8Array) => {
      mkdirSync(dirname(join(home, rel)), { recursive: true });
      writeFileSync(join(home, rel), data);
    };
    put('Desktop/shot.png', big);
    put('Desktop/note.txt', 'hello');
    put('.ssh/id_ed25519', 'KEY');
    put('full/a.txt', 'a');
    put('.zshrc', 'echo hi');
    mkdirSync(join(home, 'empty'));
    symlinkSync('Desktop/note.txt', join(home, 'note-link'));
    mkdirSync(join(base, 'home', 'bob'));

    const daemon = fakeDaemon();
    const policy = new ComputerPolicy({ os: 'linux', home, tmpDirs: [], agentHome: join(home, '.agent-tunnel') });
    const answers = new ComputerAnswers({ policy, os: 'linux', desktop: true, system: {} as ComputerSystem });
    const c = new ComputerLinkClient({
      target: target(daemon.runtimeUrl),
      token: TOKEN,
      tunnelId: TUNNEL,
      userAgent: 'test',
      hello: () => HELLO,
      answer: (request, bytes, signal) => answers.answer(request, bytes, signal),
    });
    c.start();
    await until(() => daemon.conns[0]?.frames.length === 1);
    conn = daemon.conns[0]!;
    // Kept for the whole describe block: stop it in afterAll.
    (globalThis as { __fsLink?: unknown }).__fsLink = { c, server: daemon.server };
  });

  afterAll(() => {
    const kept = (globalThis as { __fsLink?: { c: ComputerLinkClient; server: { stop: (f?: boolean) => void } } }).__fsLink;
    kept?.c.stop('test over');
    kept?.server.stop(true);
    rmSync(base, { recursive: true, force: true });
  });

  let nextId = 1000;
  async function ask(request: ComputerRequest | Record<string, unknown>, bytes?: Uint8Array) {
    const id = nextId++;
    conn.request(id, request, bytes);
    return conn.response(id);
  }
  const p = (rel: string) => (rel ? join(home, rel) : home);

  test('lstat: a file, a symlink (not followed), a missing path', async () => {
    expect((await ask({ op: 'fs.lstat', path: p('Desktop/note.txt') })).json).toMatchObject({ ok: true, result: { type: 'file', size: 5 } });
    expect((await ask({ op: 'fs.lstat', path: p('note-link') })).json).toMatchObject({ ok: true, result: { type: 'symlink' } });
    expect((await ask({ op: 'fs.lstat', path: p('nope') })).json).toMatchObject({ ok: false, error: { code: 'ENOENT' } });
  });

  test('readdir: entries with attributes; a protected entry by name with mode 0', async () => {
    const { json } = await ask({ op: 'fs.readdir', path: home });
    const byName = Object.fromEntries((json.result.entries as Array<{ name: string }>).map((e) => [e.name, e]));
    expect(byName.Desktop).toMatchObject({ type: 'dir' });
    expect(byName['.zshrc']).toMatchObject({ type: 'file', size: 7 });
    expect(byName['.ssh']).toMatchObject({ name: '.ssh', mode: 0, size: 0 });
    expect(byName['note-link']).toMatchObject({ type: 'symlink' });
  });

  test('readdir above a root lists only the way down', async () => {
    const { json } = await ask({ op: 'fs.readdir', path: join(base, 'home') });
    expect((json.result.entries as Array<{ name: string }>).map((e) => e.name)).toEqual(['ada']);
    expect((await ask({ op: 'fs.readdir', path: join(base, 'home', 'bob') })).json).toMatchObject({
      ok: false,
      error: { code: 'EACCES', refused: true },
    });
  });

  test('readlink', async () => {
    expect((await ask({ op: 'fs.readlink', path: p('note-link') })).json).toEqual({ ok: true, result: { target: 'Desktop/note.txt' } });
  });

  test('pread returns exact bytes in chunks, with the size and mtime', async () => {
    const parts: Uint8Array[] = [];
    const mtimeMs = Math.floor(statSync(p('Desktop/shot.png')).mtimeMs);
    for (let offset = 0; offset < big.length; offset += 64 * 1024) {
      const { json, bytes } = await ask({ op: 'fs.pread', path: p('Desktop/shot.png'), offset, length: 64 * 1024 });
      expect(json).toEqual({ ok: true, result: { size: big.length, mtimeMs } });
      parts.push(bytes);
    }
    expect(Buffer.concat(parts).equals(big)).toBe(true);
    const past = await ask({ op: 'fs.pread', path: p('Desktop/shot.png'), offset: big.length + 10, length: 10 });
    expect(past.bytes.byteLength).toBe(0);
    expect((await ask({ op: 'fs.pread', path: p('Desktop'), offset: 0, length: 10 })).json).toMatchObject({ ok: false, error: { code: 'EISDIR' } });
  });

  test('create (exclusive honored), pwrite, truncate, utimes', async () => {
    const file = p('Desktop/new.bin');
    expect((await ask({ op: 'fs.create', path: file, mode: 0o640, exclusive: true })).json).toMatchObject({ ok: true, result: { type: 'file', size: 0 } });
    expect((await ask({ op: 'fs.create', path: file, mode: 0o640, exclusive: true })).json).toMatchObject({ ok: false, error: { code: 'EEXIST' } });
    expect((await ask({ op: 'fs.create', path: file, mode: 0o640, exclusive: false })).json).toMatchObject({ ok: true });
    expect((await ask({ op: 'fs.pwrite', path: file, offset: 0 }, new TextEncoder().encode('hello world'))).json).toEqual({ ok: true, result: { written: 11 } });
    expect((await ask({ op: 'fs.pwrite', path: file, offset: 6 }, new TextEncoder().encode('WORLD'))).json).toEqual({ ok: true, result: { written: 5 } });
    expect(readFileSync(file, 'utf8')).toBe('hello WORLD');
    expect((await ask({ op: 'fs.truncate', path: file, size: 5 })).json).toMatchObject({ ok: true, result: { size: 5 } });
    expect(readFileSync(file, 'utf8')).toBe('hello');
    const when = 1_700_000_000_000;
    expect((await ask({ op: 'fs.utimes', path: file, atimeMs: when, mtimeMs: when })).json).toMatchObject({ ok: true, result: { mtimeMs: when } });
    expect(statSync(file).mtimeMs).toBe(when);
  });

  test('mkdir, rename, unlink, rmdir and their errors', async () => {
    expect((await ask({ op: 'fs.mkdir', path: p('made'), mode: 0o755 })).json).toMatchObject({ ok: true, result: { type: 'dir' } });
    expect((await ask({ op: 'fs.mkdir', path: p('made'), mode: 0o755 })).json).toMatchObject({ ok: false, error: { code: 'EEXIST' } });
    expect((await ask({ op: 'fs.rename', from: p('Desktop/note.txt'), to: p('made/note.txt') })).json).toEqual({ ok: true, result: {} });
    expect(readFileSync(p('made/note.txt'), 'utf8')).toBe('hello');
    expect((await ask({ op: 'fs.rmdir', path: p('made') })).json).toMatchObject({ ok: false, error: { code: 'ENOTEMPTY' } });
    expect((await ask({ op: 'fs.unlink', path: p('made/note.txt') })).json).toEqual({ ok: true, result: {} });
    expect((await ask({ op: 'fs.rmdir', path: p('made') })).json).toEqual({ ok: true, result: {} });
    expect(() => lstatSync(p('made'))).toThrow();
    expect((await ask({ op: 'fs.unlink', path: p('made/gone') })).json).toMatchObject({ ok: false, error: { code: 'ENOENT' } });
  });

  test('refusals say so, with refused: true', async () => {
    expect((await ask({ op: 'fs.pread', path: p('.ssh/id_ed25519'), offset: 0, length: 10 })).json).toEqual({
      ok: false,
      error: { code: 'EACCES', message: "your computer's settings do not allow read of this path", refused: true },
    });
    expect((await ask({ op: 'fs.pwrite', path: p('.zshrc'), offset: 0 }, new TextEncoder().encode('rm -rf ~'))).json).toEqual({
      ok: false,
      error: { code: 'EACCES', message: "your computer's settings do not allow write of this path", refused: true },
    });
    expect(readFileSync(p('.zshrc'), 'utf8')).toBe('echo hi');
    expect((await ask({ op: 'fs.rename', from: p('full/a.txt'), to: p('.ssh/a.txt') })).json).toMatchObject({ ok: false, error: { refused: true } });
    expect((await ask({ op: 'fs.lstat', path: join(base, 'home', 'bob') })).json).toMatchObject({ ok: false, error: { refused: true } });
  });
});

// ── Redial, backoff and stop rules, with a manual clock ─────────────────────

class ManualTimers implements LinkTimers {
  t = 1_000_000;
  private seq = 0;
  private tasks = new Map<number, { at: number; fn: () => void; every?: number }>();
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (id: unknown) => void this.tasks.delete(id as number);
  setInterval = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.t + ms, fn, every: ms });
    return id;
  };
  clearInterval = (id: unknown) => void this.tasks.delete(id as number);
  /** Runs every task due within `ms`, in time order. */
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void; every?: number }] | null = null;
      for (const entry of this.tasks) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      const [id, task] = next;
      this.t = Math.max(this.t, task.at);
      if (task.every) task.at = Math.max(task.at, this.t) + task.every;
      else this.tasks.delete(id);
      task.fn();
    }
    this.t = end;
  }
}

class FakeSocket implements LinkSocketLike {
  static made: FakeSocket[] = [];
  binaryType = 'blob';
  readyState = 0;
  sent: Uint8Array[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, Array<(event: any) => void>>();
  constructor(readonly url: string, readonly headers: Record<string, string>) {
    FakeSocket.made.push(this);
  }
  addEventListener(type: string, listener: (event: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  drop(code = 1006, reason = '') {
    this.readyState = 3;
    this.emit('close', { code, reason });
  }
  fail() {
    this.readyState = 3;
    this.emit('error');
    this.emit('close', { code: 1006, reason: '' });
  }
  deliver(kind: number, id: number, body?: Uint8Array) {
    const frame = encodeComputerFrame(kind as never, id, body);
    this.emit('message', { data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) });
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function manualClient(probe: number | null = 502, limits: ComputerLinkClientOptions['limits'] = {}) {
  FakeSocket.made = [];
  const timers = new ManualTimers();
  const states: Array<[LinkState, string]> = [];
  const probes: string[] = [];
  const c = client({
    target: target('https://api.example.com/v1/p/ext-1/8000'),
    timers,
    limits,
    openSocket: (url, headers) => new FakeSocket(url, headers),
    probeStatus: async (url) => {
      probes.push(url);
      return probe;
    },
    onState: (s, r) => states.push([s, r]),
  });
  return { c, timers, states, probes, last: () => FakeSocket.made.at(-1)! };
}

describe('redial and stop rules', () => {
  test('backoff is 300 ms × attempt, capped at 5 s; a stopped sandbox backs off to 30 s', () => {
    expect([1, 2, 3, 10, 16, 17, 100].map(redialDelay)).toEqual([300, 600, 900, 3_000, 4_800, 5_000, 5_000]);
    expect([1, 2, 3, 4, 5, 6, 7, 50].map(stoppedSandboxDelay)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  test('a dropped link redials at 300 ms, then each failed dial waits 300 ms longer', async () => {
    const { c, timers, last } = manualClient(502);
    c.start();
    expect(FakeSocket.made).toHaveLength(1);
    expect(last().url).toBe('wss://api.example.com/v1/p/ext-1/8000/kortix/link');
    expect(last().headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      [COMPUTER_LINK_TICKET_HEADER]: TICKET,
      'X-Tunnel-Id': TUNNEL,
      'User-Agent': 'kortix-agent-tunnel/0.0.0-test',
    });
    last().open();
    expect(decodeComputerFrame(last().sent[0]!)!.kind).toBe(ComputerFrameKind.HELLO);
    last().drop();
    await flush();
    for (const delay of [300, 600, 900, 1_200]) {
      timers.advance(delay - 1);
      expect(FakeSocket.made.length).toBe(1 + [300, 600, 900, 1_200].indexOf(delay));
      timers.advance(1);
      expect(FakeSocket.made.length).toBe(2 + [300, 600, 900, 1_200].indexOf(delay));
      last().fail();
      await flush();
    }
  });

  test('close code 4409 (a newer link took over) stops the link', async () => {
    const { c, timers, states, last } = manualClient();
    c.start();
    last().open();
    last().drop(COMPUTER_LINK_CLOSE_SUPERSEDED, 'superseded');
    await flush();
    timers.advance(60_000);
    expect(FakeSocket.made).toHaveLength(1);
    expect(states.at(-1)![0]).toBe('stopped');
  });

  for (const status of [401, 403, 404]) {
    test(`HTTP ${status} at the upgrade stops the link`, async () => {
      const { c, timers, states, probes, last } = manualClient(status);
      c.start();
      last().fail();
      await flush();
      timers.advance(60_000);
      expect(FakeSocket.made).toHaveLength(1);
      expect(probes).toEqual(['https://api.example.com/v1/p/ext-1/8000/kortix/link']);
      expect(states.at(-1)).toEqual(['stopped', `the session or its ticket is gone (HTTP ${status})`]);
    });
  }

  // 426: the server refuses this build (`client_update_required`). A redial
  // cannot fix it, so the link stops and says to update.
  test('HTTP 426 at the upgrade stops the link and says to update', async () => {
    const { c, timers, states, last } = manualClient(426);
    c.start();
    last().fail();
    await flush();
    timers.advance(60_000);
    expect(FakeSocket.made).toHaveLength(1);
    expect(states.at(-1)).toEqual(['stopped', 'this Kortix build is too old for the server: update it (HTTP 426)']);
  });

  test('a stopped sandbox (503) backs off to 30 s and gives up after 5 min, never asking to wake it', async () => {
    const { c, timers, states, last } = manualClient(503);
    c.start();
    const waits: number[] = [];
    let at = timers.t;
    for (let i = 0; i < 30 && states.at(-1)?.[0] !== 'stopped'; i++) {
      last().fail();
      await flush();
      const before = FakeSocket.made.length;
      let waited = 0;
      while (FakeSocket.made.length === before && states.at(-1)?.[0] !== 'stopped' && waited < 120_000) {
        timers.advance(1_000);
        waited += 1_000;
      }
      if (FakeSocket.made.length > before) {
        waits.push(timers.t - at);
        at = timers.t;
      }
    }
    expect(waits.slice(0, 7)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    expect(states.at(-1)).toEqual(['stopped', 'the sandbox is stopped']);
    expect(timers.t - 1_000_000).toBeLessThanOrEqual(5 * 60_000 + 30_000);
    for (const socket of FakeSocket.made) {
      expect(new URL(socket.url).search).toBe('');
      expect(socket.headers[COMPUTER_LINK_TICKET_HEADER]).toBe(TICKET);
    }
  });

  test('requests keep the link; no request for the idle window closes it', async () => {
    const { c, timers, states, last } = manualClient(502, { idleMs: 60_000, pingMs: 5_000, deadAfterMs: 15_000 });
    c.start();
    last().open();
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        timers.advance(5_000);
        last().deliver(ComputerFrameKind.PONG, 1);
      }
      last().deliver(ComputerFrameKind.REQUEST, i + 1, encodeComputerMessage({ op: 'clipboard.targets' }));
      await flush();
    }
    expect(states.at(-1)![0]).toBe('linked');
    for (let i = 0; i < 12; i++) {
      timers.advance(5_000);
      last().deliver(ComputerFrameKind.PONG, 1);
    }
    expect(last().closedWith).toEqual({ code: 1000, reason: 'idle' });
    expect(states.at(-1)).toEqual(['stopped', 'idle']);
    expect(FakeSocket.made).toHaveLength(1);
  });

  test('no frame for the dead window closes with 4000 and redials', async () => {
    const { c, timers, last } = manualClient(502, { pingMs: 5_000, deadAfterMs: 15_000 });
    c.start();
    last().open();
    timers.advance(15_000);
    expect(FakeSocket.made).toHaveLength(1);
    timers.advance(5_000);
    expect(FakeSocket.made[0]!.closedWith).toEqual({ code: 4000, reason: 'dead' });
    timers.advance(300);
    expect(FakeSocket.made).toHaveLength(2);
  });

  test('a refresh replaces the ticket and dials at once', async () => {
    const { c, last } = manualClient();
    c.start();
    last().open();
    c.refresh(target('https://api.example.com/v1/p/ext-1/8000', TICKET_2));
    expect(FakeSocket.made).toHaveLength(2);
    expect(FakeSocket.made[0]!.closedWith?.code).toBe(1000);
    expect(last().headers[COMPUTER_LINK_TICKET_HEADER]).toBe(TICKET_2);
    expect(new URL(last().url).search).toBe('');
  });

  test('a wake dials at once, whatever the backoff', async () => {
    const { c, timers, last } = manualClient(503);
    c.start();
    for (let i = 0; i < 6; i++) {
      last().fail();
      await flush();
      timers.advance(16_000);
    }
    const before = FakeSocket.made.length;
    last().fail();
    await flush();
    c.wake();
    expect(FakeSocket.made.length).toBe(before + 1);
  });

  test('a clock jump on a live link (the laptop slept) redials at once', async () => {
    const { c, timers, last } = manualClient(502, { pingMs: 5_000, deadAfterMs: 15_000 });
    c.start();
    last().open();
    timers.t += 10 * 60_000; // asleep: no timer ran
    timers.advance(5_000);
    expect(FakeSocket.made[0]!.closedWith).toEqual({ code: 4000, reason: 'wake' });
    expect(FakeSocket.made).toHaveLength(2);
  });

  test('admit refuses a request when access is gone: EACCES, and the link stops', async () => {
    FakeSocket.made = [];
    const timers = new ManualTimers();
    const states: Array<[LinkState, string]> = [];
    const c = client({
      target: target('https://api.example.com/v1/p/ext-1/8000'),
      timers,
      openSocket: (url, headers) => new FakeSocket(url, headers),
      probeStatus: async () => 502,
      admit: () => 'access turned off on this computer',
      onState: (s, r) => states.push([s, r]),
    });
    c.start();
    const socket = FakeSocket.made[0]!;
    socket.open();
    socket.deliver(ComputerFrameKind.REQUEST, 5, encodeComputerMessage({ op: 'fs.lstat', path: '/home/ada' }));
    await flush();
    const response = socket.sent.map((f) => decodeComputerFrame(f)!).find((f) => f.kind === ComputerFrameKind.RESPONSE)!;
    expect(decodeComputerMessage(response.body)!.json).toMatchObject({ ok: false, error: { code: 'EACCES', refused: true } });
    expect(states.at(-1)).toEqual(['stopped', 'access turned off on this computer']);
  });
});
