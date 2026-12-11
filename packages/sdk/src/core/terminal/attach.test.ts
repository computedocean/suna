import { describe, expect, test } from 'bun:test';

import {
  attachTerminal,
  isTerminalReport,
  type TerminalAttachEnd,
  type TerminalAttachOptions,
  type TerminalAttachStatus,
  type TerminalSocketLike,
} from './attach';
import {
  TERMINAL_ACK_EVERY_BYTES,
  TERMINAL_CLOSE_SUPERSEDED,
  buildTerminalConnectQuery,
  initialTerminalModes,
  type TerminalModes,
  type TerminalStartMessage,
} from './protocol';

// The attach client is a state machine over an injected socket and injected
// timers. Every test drives a fake socket and a fake clock: no real time and
// no real socket.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Lets pending promise callbacks run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

class FakeTimers {
  time = 0;
  private sequence = 0;
  private queue: Array<{ id: number; at: number; fn: () => void }> = [];

  now = (): number => this.time;

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.sequence;
    this.queue.push({ id, at: this.time + ms, fn });
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    this.queue = this.queue.filter((timer) => timer.id !== handle);
  };

  get armed(): number {
    return this.queue.length;
  }

  private takeDue(until: number): (() => void) | null {
    const due = this.queue.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0];
    if (!due) return null;
    this.queue = this.queue.filter((timer) => timer !== due);
    this.time = Math.max(this.time, due.at);
    return due.fn;
  }

  /** Time passes: every timer due in the span runs at its own time. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    await flush();
    for (let fn = this.takeDue(end); fn; fn = this.takeDue(end)) {
      fn();
      await flush();
    }
    this.time = end;
    await flush();
  }

  /** The process was stopped: the clock moves and no timer runs until `advance`. */
  jump(ms: number): void {
    this.time += ms;
  }
}

class FakeSocket implements TerminalSocketLike {
  binaryType = 'blob';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Array<string | Uint8Array> = [];
  closed: { code?: number; reason?: string } | null = null;

  constructor(readonly url: string) {}

  send(data: string | ArrayBuffer): void {
    if (this.closed) throw new Error('socket is closed');
    this.sent.push(typeof data === 'string' ? data : new Uint8Array(data));
  }

  close(code?: number, reason?: string): void {
    this.closed ??= { code, reason };
  }

  open(): void {
    this.onopen?.({});
  }

  text(frame: string): void {
    this.onmessage?.({ data: frame });
  }

  bytes(frame: Uint8Array | string): void {
    const bytes = typeof frame === 'string' ? bytesOf(frame) : frame;
    this.onmessage?.({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  }

  drop(code = 1006, reason = ''): void {
    this.onclose?.({ code, reason });
  }

  /** A connect that never opens. */
  refuse(): void {
    this.onerror?.({});
    this.onclose?.({ code: 1006, reason: '' });
  }

  get control(): Array<Record<string, unknown>> {
    return this.sent.filter((frame): frame is string => typeof frame === 'string').map((frame) => JSON.parse(frame));
  }

  get typed(): string {
    return this.sent
      .filter((frame): frame is Uint8Array => typeof frame !== 'string')
      .map((frame) => decoder.decode(frame))
      .join('');
  }
}

function startFrame(overrides: Partial<TerminalStartMessage> = {}): string {
  return JSON.stringify({
    t: 'start',
    id: 'kpty_1',
    epoch: 'epoch-a',
    from: 0,
    total: 0,
    reason: 'fresh',
    modes: initialTerminalModes(),
    cols: 80,
    rows: 24,
    ...overrides,
  } satisfies TerminalStartMessage);
}

function modes(overrides: Partial<TerminalModes>): TerminalModes {
  return { ...initialTerminalModes(), ...overrides };
}

function setup(overrides: Partial<TerminalAttachOptions> = {}) {
  const timers = new FakeTimers();
  const sockets: FakeSocket[] = [];
  const connects: Array<{ query: string; wake: boolean }> = [];
  const written: Uint8Array[] = [];
  const statuses: TerminalAttachStatus[] = [];
  const notices: string[] = [];
  const ends: TerminalAttachEnd[] = [];
  const attachment = attachTerminal({
    ptyId: 'kpty_1',
    connectUrl: async (input) => {
      connects.push(input);
      return `ws://daemon/connect?${input.query}`;
    },
    openSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    size: () => ({ cols: 80, rows: 24 }),
    write: (bytes) => written.push(bytes.slice()),
    resume: true,
    onStatus: (status) => statuses.push(status),
    onNotice: (text) => notices.push(text),
    timers,
    windowId: 'win',
    ...overrides,
  });
  void attachment.done.then((end) => ends.push(end));
  const harness = {
    attachment,
    timers,
    sockets,
    connects,
    statuses,
    notices,
    ends,
    last: (): FakeSocket => sockets[sockets.length - 1]!,
    text: (): string => written.map((chunk) => decoder.decode(chunk)).join(''),
    clear: (): void => {
      written.length = 0;
    },
    /** Opens the newest socket and sends `start`. */
    start: async (start: Partial<TerminalStartMessage> = {}): Promise<FakeSocket> => {
      await flush();
      const socket = sockets[sockets.length - 1]!;
      socket.open();
      socket.text(startFrame(start));
      await flush();
      return socket;
    },
    query: (index: number): URLSearchParams => new URLSearchParams(connects[index]!.query),
  };
  return harness;
}

describe('connect', () => {
  test('builds the protocol query with the window id, connection 1 and the size', async () => {
    const h = setup({ size: () => ({ cols: 132, rows: 43 }) });
    await flush();
    expect(h.connects).toEqual([
      { query: buildTerminalConnectQuery({ client: 'win.1', cols: 132, rows: 43 }), wake: true },
    ]);
    expect(h.sockets).toHaveLength(1);
    expect(h.last().url).toBe(`ws://daemon/connect?${h.connects[0]!.query}`);
    expect(h.last().binaryType).toBe('arraybuffer');
  });

  // CASA ADA 2.1.1: a browser carries the ticket in Sec-WebSocket-Protocol,
  // so connectUrl may answer a URL plus the subprotocols to offer.
  test('a connectUrl that answers a target opens the socket with its protocols', async () => {
    const opened: Array<{ url: string; protocols: string[] | undefined }> = [];
    setup({
      connectUrl: async (input) => ({ url: `ws://daemon/connect?${input.query}`, protocols: ['kortix.v1', 'kortix.ws-ticket.T'] }),
      openSocket: (url, protocols) => {
        opened.push({ url, protocols });
        return new FakeSocket(url);
      },
    });
    await flush();
    expect(opened).toHaveLength(1);
    expect(opened[0]!.protocols).toEqual(['kortix.v1', 'kortix.ws-ticket.T']);
    expect(opened[0]!.url.startsWith('ws://daemon/connect?')).toBe(true);
  });

  test('a connectUrl that answers a string opens the socket with no protocols', async () => {
    const opened: Array<string[] | undefined> = [];
    setup({
      openSocket: (url, protocols) => {
        opened.push(protocols);
        return new FakeSocket(url);
      },
    });
    await flush();
    expect(opened).toEqual([undefined]);
  });

  test('writes nothing and sends nothing before the start message', async () => {
    const h = setup();
    await flush();
    h.last().open();
    h.last().bytes('early');
    await h.timers.advance(1000);
    expect(h.text()).toBe('');
    expect(h.last().sent).toEqual([]);
  });

  test('binary frames after start are output, and the daemon id is known', async () => {
    const h = setup({ ptyId: undefined });
    expect(h.attachment.ptyId).toBeUndefined();
    const socket = await h.start({ id: 'kpty_minted' });
    socket.bytes('hello');
    expect(h.text()).toBe('hello');
    expect(h.attachment.ptyId).toBe('kpty_minted');
    expect(h.statuses).toEqual([{ state: 'live' }]);
  });

  test('reports the position a later attach continues from, also after the attach ended', async () => {
    const h = setup();
    expect(h.attachment.position).toBeUndefined();
    const socket = await h.start({ from: 100, total: 100 });
    expect(h.attachment.position).toEqual({ epoch: 'epoch-a', offset: 100 });
    socket.bytes('12345');
    expect(h.attachment.position).toEqual({ epoch: 'epoch-a', offset: 105 });
    h.attachment.detach();
    await h.attachment.done;
    expect(h.attachment.position).toEqual({ epoch: 'epoch-a', offset: 105 });
  });

  test('each attempt carries the next connection number, the position and the epoch', async () => {
    const h = setup();
    const socket = await h.start({ from: 100, total: 100 });
    socket.bytes('12345');
    socket.drop();
    await h.timers.advance(300);
    expect(h.connects).toHaveLength(2);
    expect(h.connects[1]).toEqual({
      query: buildTerminalConnectQuery({ client: 'win.2', cols: 80, rows: 24, from: 105, epoch: 'epoch-a' }),
      wake: false,
    });
  });
});

describe('start', () => {
  test('writes the mode delta before the stream, and nothing when the modes are equal', async () => {
    const h = setup();
    const socket = await h.start({ modes: modes({ bracketedPaste: true, altScreen: 1049 }) });
    expect(h.text()).toBe('\x1b[?1049h\x1b[?2004h');
    expect(h.attachment.modes.altScreen).toBe(1049);
    socket.bytes('x');
    expect(h.text()).toBe('\x1b[?1049h\x1b[?2004hx');

    const equal = setup();
    await equal.start();
    expect(equal.text()).toBe('');
  });

  test('strips terminal queries from a replay and passes them once the replay ends', async () => {
    const h = setup();
    const socket = await h.start({ from: 0, total: 10 });
    // 10 replayed bytes: "ab" + DSR (4 bytes) + "cdef".
    socket.bytes('ab\x1b[6ncdef');
    expect(h.text()).toBe('abcdef');
    socket.bytes('live\x1b[6n');
    expect(h.text()).toBe('abcdeflive\x1b[6n');
  });

  test('splits a frame that crosses the end of the replay', async () => {
    const h = setup();
    const socket = await h.start({ from: 0, total: 6 });
    socket.bytes('a\x1b[6nb\x1b[6nc');
    expect(h.text()).toBe('ab\x1b[6nc');
  });

  test('a sequence that starts in the replay and ends live passes whole', async () => {
    const h = setup();
    const socket = await h.start({ from: 0, total: 3 });
    socket.bytes('\x1b[6');
    expect(h.text()).toBe('\x1b[6');
    socket.bytes('n');
    expect(h.text()).toBe('\x1b[6n');
  });

  test('tracks the local modes over every byte it writes', async () => {
    const h = setup();
    const socket = await h.start();
    socket.bytes('\x1b[?1000h\x1b[?10');
    socket.bytes('06h');
    expect(h.attachment.modes.mouse).toEqual([1000]);
    expect(h.attachment.modes.mouseEncoding).toEqual([1006]);
  });

  test('reason new: one notice, the new epoch and position replace the old', async () => {
    const h = setup();
    const first = await h.start({ from: 0, total: 0 });
    first.bytes('\x1b[?1049hvim');
    first.drop();
    await h.timers.advance(300);
    const second = await h.start({ reason: 'new', epoch: 'epoch-b', from: 0, total: 4 });
    expect(h.notices).toEqual(['terminal restarted']);
    // The delta leaves the alternate screen the old shell was on.
    expect(h.text()).toBe('\x1b[?1049hvim\x1b[?1049l');
    second.bytes('new$');
    second.drop();
    await h.timers.advance(300);
    expect(h.query(2).get('from')).toBe('4');
    expect(h.query(2).get('epoch')).toBe('epoch-b');
  });

  test('reason gap: a fresh position without a notice', async () => {
    const h = setup();
    const first = await h.start({ from: 0, total: 0 });
    first.bytes('abc');
    first.drop();
    await h.timers.advance(300);
    const second = await h.start({ reason: 'gap', from: 5000, total: 5000 });
    second.bytes('z');
    expect(h.notices).toEqual([]);
    second.drop();
    await h.timers.advance(300);
    expect(h.query(2).get('from')).toBe('5001');
  });

  test('a second start on a live connection moves the position', async () => {
    const h = setup();
    const socket = await h.start({ from: 0, total: 0 });
    socket.bytes('abc');
    socket.text(startFrame({ reason: 'gap', from: 9000, total: 9000 }));
    socket.bytes('de');
    socket.drop();
    await h.timers.advance(300);
    expect(h.query(1).get('from')).toBe('9002');
  });
});

describe('from: a first connect at a named byte', () => {
  test('the first connect asks for the offset and the epoch', async () => {
    const h = setup({ from: { epoch: 'epoch-a', offset: 0 } });
    await flush();
    expect(h.connects[0]).toEqual({
      query: buildTerminalConnectQuery({ client: 'win.1', cols: 80, rows: 24, from: 0, epoch: 'epoch-a' }),
      wake: true,
    });
    expect(h.query(0).get('from')).toBe('0');
    expect(h.query(0).get('epoch')).toBe('epoch-a');
  });

  test('a resume start at that byte continues the stream: no notice, the normal replay rule', async () => {
    const h = setup({ from: { epoch: 'epoch-a', offset: 0 } });
    const socket = await h.start({ reason: 'resume', from: 0, total: 9 });
    expect(h.notices).toEqual([]);
    expect(h.statuses).toEqual([{ state: 'live' }]);
    // 9 bytes the terminal printed before the client connected.
    socket.bytes('out\x1b[6n\r\n');
    socket.bytes('live\x1b[6n');
    expect(h.text()).toBe('out\r\nlive\x1b[6n');
    socket.drop();
    await h.timers.advance(300);
    expect(h.query(1).get('from')).toBe('17');
    expect(h.query(1).get('epoch')).toBe('epoch-a');
  });

  test('the whole output and the exit code of a shell that ended before the connect', async () => {
    const h = setup({ from: { epoch: 'epoch-a', offset: 0 } });
    const socket = await h.start({ reason: 'resume', from: 0, total: 6 });
    socket.bytes('fast\r\n');
    socket.text('{"t":"exit","code":4,"signal":null}');
    socket.drop(1000, 'pty exited (4)');
    await flush();
    expect(h.text()).toBe('fast\r\n');
    expect(h.ends).toEqual([{ kind: 'exit', code: 4, signal: null }]);
    expect(h.connects).toHaveLength(1);
  });

  test('a new start still works: the shell of that epoch is gone', async () => {
    const h = setup({ from: { epoch: 'epoch-a', offset: 0 } });
    const socket = await h.start({ reason: 'new', epoch: 'epoch-b', from: 40, total: 40 });
    expect(h.notices).toEqual(['terminal restarted']);
    socket.bytes('$ ');
    expect(h.text()).toBe('$ ');
    socket.drop();
    await h.timers.advance(300);
    expect(h.query(1).get('from')).toBe('42');
    expect(h.query(1).get('epoch')).toBe('epoch-b');
  });

  test('an offset or an epoch that is not valid asks for a fresh position', async () => {
    const negative = setup({ from: { epoch: 'epoch-a', offset: -1 } });
    await flush();
    expect(negative.connects[0]!.query).toBe(buildTerminalConnectQuery({ client: 'win.1', cols: 80, rows: 24 }));
    const empty = setup({ from: { epoch: '', offset: 0 } });
    await flush();
    expect(empty.connects[0]!.query).toBe(buildTerminalConnectQuery({ client: 'win.1', cols: 80, rows: 24 }));
  });

  test('the previous protocol has no offsets: from changes nothing', async () => {
    const h = setup({ resume: false, from: { epoch: 'epoch-a', offset: 0 } });
    await flush();
    expect(h.connects).toEqual([{ query: '', wake: true }]);
  });
});

describe('acknowledgements', () => {
  test('acknowledges every TERMINAL_ACK_EVERY_BYTES received', async () => {
    const h = setup();
    const socket = await h.start({ from: 1000, total: 1000 });
    const chunk = new Uint8Array(TERMINAL_ACK_EVERY_BYTES / 2).fill(0x78);
    socket.bytes(chunk);
    expect(socket.control).toEqual([]);
    socket.bytes(chunk);
    expect(socket.control).toEqual([{ t: 'ack', offset: 1000 + TERMINAL_ACK_EVERY_BYTES }]);
  });

  test('acknowledges when output has been quiet for 50 ms, with one timer for many frames', async () => {
    const h = setup();
    const socket = await h.start();
    const idle = h.timers.armed;
    socket.bytes('a');
    const armed = h.timers.armed;
    expect(armed).toBe(idle + 1);
    await h.timers.advance(30);
    socket.bytes('b');
    socket.bytes('c');
    expect(h.timers.armed).toBe(armed);
    await h.timers.advance(30);
    // 60 ms after the first frame, 30 ms after the last: not quiet yet.
    expect(socket.control).toEqual([]);
    await h.timers.advance(20);
    expect(socket.control).toEqual([{ t: 'ack', offset: 3 }]);
    await h.timers.advance(500);
    expect(socket.control).toEqual([{ t: 'ack', offset: 3 }]);
  });
});

describe('liveness', () => {
  test('pings every TERMINAL_PING_MS with a rising number', async () => {
    const h = setup();
    const socket = await h.start();
    await h.timers.advance(2000);
    socket.text('{"t":"pong","n":1}');
    await h.timers.advance(2000);
    expect(socket.control).toEqual([
      { t: 'ping', n: 1 },
      { t: 'ping', n: 2 },
    ]);
  });

  test('closes the socket and reconnects when no frame arrived for TERMINAL_DEAD_AFTER_MS', async () => {
    const h = setup();
    const socket = await h.start();
    await h.timers.advance(5999);
    expect(socket.closed).toBeNull();
    await h.timers.advance(1);
    expect(socket.closed).not.toBeNull();
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', attempt: 1, downMs: 0 });
    await h.timers.advance(300);
    expect(h.connects).toHaveLength(2);
  });

  test('a frame of any kind keeps the connection', async () => {
    const h = setup();
    const socket = await h.start();
    for (let n = 1; n <= 5; n++) {
      await h.timers.advance(2000);
      socket.text(`{"t":"pong","n":${n}}`);
    }
    expect(socket.closed).toBeNull();
    expect(h.connects).toHaveLength(1);
  });
});

describe('reconnect', () => {
  test('backs off 300 ms times the attempt, capped at 2 s, without a limit after it was live', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop();
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 12; attempt++) {
      const before = h.timers.time;
      const count = h.connects.length;
      while (h.connects.length === count) await h.timers.advance(50);
      waits.push(h.timers.time - before);
      h.last().refuse();
      await flush();
    }
    expect(waits).toEqual([300, 600, 900, 1200, 1500, 1800, 2000, 2000, 2000, 2000, 2000, 2000]);
    expect(h.ends).toEqual([]);
    expect(h.statuses.at(-1)?.state).toBe('reconnecting');
  });

  test('reports the attempt and the time it has been down', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop();
    await h.timers.advance(300);
    h.last().refuse();
    await flush();
    expect(h.statuses).toEqual([
      { state: 'live' },
      { state: 'reconnecting', attempt: 1, downMs: 0 },
      { state: 'reconnecting', attempt: 2, downMs: 300 },
    ]);
    await h.timers.advance(600);
    await h.start({ reason: 'resume' });
    expect(h.statuses.at(-1)).toEqual({ state: 'live' });
  });

  test('before it was ever live: three failed attempts, then failed', async () => {
    const h = setup();
    await flush();
    h.last().refuse();
    await h.timers.advance(300);
    expect(h.connects).toHaveLength(2);
    h.last().refuse();
    await h.timers.advance(600);
    expect(h.connects).toHaveLength(3);
    expect(h.connects.every((connect) => connect.wake)).toBe(true);
    h.last().refuse();
    await h.timers.advance(10_000);
    expect(h.connects).toHaveLength(3);
    expect(h.ends).toHaveLength(1);
    expect(h.ends[0]!.kind).toBe('failed');
    expect(h.timers.armed).toBe(0);
  });

  test('a connectUrl that rejects is a failed attempt', async () => {
    let calls = 0;
    const h = setup({
      connectUrl: async () => {
        calls += 1;
        throw new Error('no token');
      },
    });
    await h.timers.advance(10_000);
    expect(calls).toBe(3);
    expect(h.ends[0]!.kind).toBe('failed');
  });

  test('close 4403 is an access refusal: failed, no reconnect', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop(4403, 'access revoked');
    await h.timers.advance(10_000);
    expect(h.ends).toHaveLength(1);
    expect(h.ends[0]!.kind).toBe('failed');
    expect(h.connects).toHaveLength(1);
    expect(h.timers.armed).toBe(0);
  });

  test('a connect that fails while the probe answers gone is a refusal', async () => {
    const h = setup({ probe: async () => 'gone' });
    const socket = await h.start();
    socket.drop();
    await h.timers.advance(300);
    h.last().refuse();
    await h.timers.advance(10_000);
    expect(h.ends).toHaveLength(1);
    expect(h.ends[0]!.kind).toBe('failed');
    expect(h.connects).toHaveLength(2);
  });

  test('close 4409: another connection of this window took over, the attach is detached', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop(TERMINAL_CLOSE_SUPERSEDED, 'superseded');
    await h.timers.advance(10_000);
    expect(h.ends).toEqual([{ kind: 'detached' }]);
    expect(h.connects).toHaveLength(1);
  });
});

describe('outage', () => {
  test('after 1 s down it turns mouse and focus reporting off, and start turns them back on', async () => {
    const h = setup();
    const on = modes({ mouse: [1002], mouseEncoding: [1006], focus: true, altScreen: 1049 });
    const socket = await h.start({ modes: on });
    h.clear();
    socket.drop();
    await h.timers.advance(999);
    expect(h.text()).toBe('');
    await h.timers.advance(1);
    expect(h.attachment.modes.mouse).toEqual([]);
    expect(h.attachment.modes.focus).toBe(false);
    expect(h.attachment.modes.altScreen).toBe(1049);
    expect(h.text()).toContain('\x1b[?1002l');
    expect(h.text()).toContain('\x1b[?1004l');
    h.clear();
    await h.timers.advance(2000);
    await h.start({ reason: 'resume', modes: on });
    expect(h.text()).toBe('\x1b[?1002h\x1b[?1004h');
    expect(h.attachment.modes).toEqual(on);
  });

  const CAN = '\x18';

  test('a cut inside an escape sequence: cancel it, rewind to its first byte, then go quiet', async () => {
    const h = setup();
    const on = modes({ mouse: [1002], focus: true });
    const socket = await h.start({ modes: on });
    // The ESC is at offset 3.
    socket.bytes('abc\x1b[38;5');
    h.clear();
    socket.drop();
    await h.timers.advance(999);
    expect(h.text()).toBe('');
    // The connect of 300 ms asked for the byte after the half sequence.
    expect(h.query(1).get('from')).toBe('9');
    const stale = h.last();
    await h.timers.advance(1);
    const quietDelta = h.text().slice(1);
    expect(h.text().startsWith(CAN)).toBe(true);
    expect(quietDelta).toContain('\x1b[?1002l');
    expect(quietDelta).toContain('\x1b[?1004l');
    expect(quietDelta).not.toContain(CAN);
    expect(h.attachment.modes.mouse).toEqual([]);
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', attempt: 1, downMs: 1000 });
    // That connect is given up: the next one asks for the sequence from its ESC.
    expect(stale.closed).not.toBeNull();
    expect(h.connects).toHaveLength(3);
    expect(h.query(2).get('from')).toBe('3');
    expect(h.query(2).get('epoch')).toBe('epoch-a');

    h.clear();
    const resumed = await h.start({ reason: 'resume', from: 3, total: 9, modes: on });
    resumed.bytes('\x1b[38;5');
    resumed.bytes(';196mred\x1b[?2004h');
    expect(h.text()).toBe('\x1b[?1002h\x1b[?1004h\x1b[38;5;196mred\x1b[?2004h');
    expect(h.attachment.modes).toEqual(modes({ mouse: [1002], focus: true, bracketedPaste: true }));
    expect(h.notices).toEqual([]);
    resumed.drop();
    await h.timers.advance(300);
    expect(h.query(3).get('from')).toBe('25');
  });

  test('a cut inside a sequence that began in an earlier frame rewinds to that frame', async () => {
    const h = setup();
    const socket = await h.start();
    socket.bytes('ab\x1b]0;a ti');
    socket.bytes('tle that is not ');
    h.clear();
    socket.drop();
    await h.timers.advance(1000);
    expect(h.text()).toBe(CAN);
    expect(h.query(2).get('from')).toBe('2');
  });

  test('a sequence that ended before the cut is not sent again', async () => {
    const h = setup();
    const socket = await h.start();
    // Two frames: the first ends inside a sequence, the second ends it and begins another.
    socket.bytes('ab\x1b[3');
    socket.bytes('1mcd\x1b[');
    h.clear();
    socket.drop();
    await h.timers.advance(1000);
    expect(h.text()).toBe(CAN);
    // `ab ESC[31m cd` is 9 bytes: the ESC of the open sequence is at offset 9.
    expect(h.query(2).get('from')).toBe('9');
  });

  test('a sequence longer than the kept tail rewinds to its first byte', async () => {
    const h = setup();
    const socket = await h.start();
    const filler = 'x'.repeat(35_000);
    socket.bytes(`ab\x1b]0;${filler}`);
    socket.bytes(filler);
    h.clear();
    socket.drop();
    await h.timers.advance(1000);
    expect(h.text()).toBe(CAN);
    expect(h.query(2).get('from')).toBe('2');
  });

  test('a rewind never goes before the byte the attach started from', async () => {
    const h = setup({ from: { epoch: 'epoch-a', offset: 500 } });
    const socket = await h.start({ reason: 'resume', from: 500, total: 500 });
    socket.bytes('ab\x1b[3');
    h.clear();
    socket.drop();
    await h.timers.advance(1000);
    expect(h.text()).toBe(CAN);
    expect(h.query(2).get('from')).toBe('502');
  });

  test('a rewind inside a replay starts the request filter over', async () => {
    const h = setup();
    const socket = await h.start({ from: 0, total: 50 });
    // `ab`, two bytes of a three-byte character, and a request the filter holds back.
    socket.bytes(new Uint8Array([0x61, 0x62, 0xe2, 0x82, 0x1b, 0x5b, 0x36]));
    h.clear();
    socket.drop();
    await h.timers.advance(1000);
    expect(h.text()).toBe(CAN);
    expect(h.query(2).get('from')).toBe('2');
    h.clear();
    const resumed = await h.start({ reason: 'resume', from: 2, total: 50 });
    resumed.bytes(new Uint8Array([0xe2, 0x82, 0xac, 0x1b, 0x5b, 0x36, 0x6e, 0x7a]));
    expect(h.text()).toBe('€z');
  });

  test('a cut at a boundary writes no cancel and keeps the position', async () => {
    const h = setup();
    const on = modes({ mouse: [1000] });
    const socket = await h.start({ modes: on });
    socket.bytes('abc\x1b[31mred');
    h.clear();
    socket.drop();
    await h.timers.advance(1000);
    expect(h.text()).not.toContain(CAN);
    expect(h.text()).toContain('\x1b[?1000l');
    expect(h.statuses.at(-1)).toEqual({ state: 'reconnecting', attempt: 1, downMs: 1000 });
    // The connect that is out stays: it asked for the right byte.
    expect(h.connects).toHaveLength(2);
    expect(h.query(1).get('from')).toBe('11');
    expect(h.last().closed).toBeNull();
  });

  test('a cut inside a 3-byte character follows the same rule', async () => {
    const h = setup();
    const socket = await h.start();
    // The first two bytes of a three-byte character, after `ab`.
    socket.bytes(new Uint8Array([0x61, 0x62, 0xe2, 0x82]));
    h.clear();
    socket.drop();
    await h.timers.advance(1000);
    expect(h.text()).toBe(CAN);
    expect(h.query(2).get('from')).toBe('2');
    const resumed = await h.start({ reason: 'resume', from: 2, total: 5 });
    resumed.bytes(new Uint8Array([0xe2, 0x82, 0xac]));
    expect(h.text()).toBe(`${CAN}€`);
  });

  test('a status that needs a title comes after the cancel and the quiet bytes', async () => {
    const log: string[] = [];
    const h = setup({
      probe: async () => 'stopped',
      write: (bytes) => log.push(`write:${decoder.decode(bytes)}`),
      onStatus: (status) => log.push(`status:${status.state}${status.state === 'reconnecting' ? `:${status.downMs}` : ''}`),
    });
    const socket = await h.start({ modes: modes({ mouse: [1000] }) });
    socket.bytes('abc\x1b[38;5');
    log.length = 0;
    socket.drop();
    // The connect of 300 ms fails at once and the sandbox is stopped: asleep long before 1 s.
    await h.timers.advance(300);
    h.last().refuse();
    await flush();
    expect(log[0]).toBe('status:reconnecting:0');
    expect(log[1]).toBe(`write:${CAN}`);
    expect(log[2]!.startsWith('write:\x1b[?')).toBe(true);
    expect(log.slice(3)).toEqual(['status:asleep']);
    await h.timers.advance(5000);
    expect(log.slice(3)).toEqual(['status:asleep']);
    // The key that wakes it asks for the sequence from its ESC.
    h.attachment.input(bytesOf('x'));
    await flush();
    expect(h.query(2).get('from')).toBe('3');
    expect(log.at(-1)).toBe('status:waking');
  });

  test('every reconnecting status of 1 s or more comes after the quiet step', async () => {
    const log: string[] = [];
    const h = setup({
      write: (bytes) => log.push(`write:${decoder.decode(bytes)}`),
      onStatus: (status) => log.push(`status:${status.state === 'reconnecting' ? status.downMs : status.state}`),
    });
    const socket = await h.start({ modes: modes({ focus: true }) });
    socket.bytes('abc\x1b[38;5');
    log.length = 0;
    socket.drop();
    await h.timers.advance(4000);
    const firstLong = log.findIndex((entry) => /^status:\d{4,}$/.test(entry));
    expect(log.indexOf(`write:${CAN}`)).toBeGreaterThanOrEqual(0);
    expect(log.indexOf(`write:${CAN}`)).toBeLessThan(firstLong);
    expect(log.indexOf('write:\x1b[?1004l')).toBeLessThan(firstLong);
    expect(log[firstLong]).toBe('status:1000');
  });

  test('the previous protocol cancels a half sequence too, and has no position to rewind', async () => {
    const h = setup({ resume: false });
    await flush();
    h.last().open();
    h.last().text('abc\x1b[?1000h\x1b[38;5');
    h.clear();
    h.last().drop(1006, '');
    await h.timers.advance(1000);
    expect(h.text().startsWith(`${CAN}\x1b[?`)).toBe(true);
    expect(h.connects.every((connect) => connect.query === '')).toBe(true);
  });

  test('a short outage writes nothing to the local terminal', async () => {
    const h = setup();
    const socket = await h.start({ modes: modes({ mouse: [1000], focus: true }) });
    h.clear();
    socket.drop();
    await h.timers.advance(300);
    await h.start({ reason: 'resume', modes: modes({ mouse: [1000], focus: true }) });
    await h.timers.advance(5000);
    expect(h.text()).toBe('');
  });
});

describe('input', () => {
  test('sends bytes as binary frames while live', async () => {
    const h = setup();
    const socket = await h.start();
    h.attachment.input(bytesOf('ls\r'));
    expect(socket.typed).toBe('ls\r');
  });

  test('sends and holds a copy: the caller may reuse its buffer', async () => {
    const h = setup();
    const buffer = bytesOf('ab');
    h.attachment.input(buffer);
    buffer.fill(0x7a);
    const socket = await h.start();
    h.attachment.input(buffer);
    buffer.fill(0x21);
    expect(socket.typed).toBe('abzz');
  });

  test('holds input typed before the first start and sends it after', async () => {
    const h = setup();
    h.attachment.input(bytesOf('ab'));
    await flush();
    h.attachment.input(bytesOf('cd'));
    await h.timers.advance(4000);
    const socket = await h.start();
    expect(socket.typed).toBe('abcd');
  });

  test('caps held input at 64 KiB', async () => {
    const h = setup();
    h.attachment.input(new Uint8Array(64 * 1024).fill(0x61));
    h.attachment.input(bytesOf('overflow'));
    const socket = await h.start();
    expect(socket.typed.length).toBe(64 * 1024);
  });

  test('holds input from the first second of an outage and sends it when the outage ends within 3 s', async () => {
    const h = setup();
    const first = await h.start();
    first.drop();
    await h.timers.advance(500);
    h.attachment.input(bytesOf('early'));
    await h.timers.advance(600);
    h.attachment.input(bytesOf('late'));
    await h.timers.advance(1000);
    const second = await h.start({ reason: 'resume' });
    expect(second.typed).toBe('early');
  });

  test('a terminal report is never held during an outage and never sent after it', async () => {
    const h = setup();
    const first = await h.start();
    first.drop();
    await h.timers.advance(100);
    h.attachment.input(bytesOf('\x1b[<35;10;5M'));
    h.attachment.input(bytesOf('\x1b[I'));
    h.attachment.input(bytesOf('k'));
    h.attachment.input(bytesOf('\x1b[24;80R'));
    await h.timers.advance(400);
    const second = await h.start({ reason: 'resume' });
    expect(second.typed).toBe('k');
  });

  test('a terminal report typed before the first start is not sent either', async () => {
    const h = setup();
    h.attachment.input(bytesOf('\x1b[I'));
    h.attachment.input(bytesOf('ls\r'));
    const socket = await h.start();
    expect(socket.typed).toBe('ls\r');
  });

  test('drops held input when the outage lasted 3 s or more', async () => {
    const h = setup();
    const first = await h.start();
    first.drop();
    h.attachment.input(bytesOf('early'));
    await h.timers.advance(3000);
    const second = await h.start({ reason: 'resume' });
    expect(second.typed).toBe('');
  });
});

describe('stall', () => {
  test('a timer that fires more than 2 s late drops the connection and reconnects at once', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop();
    await h.timers.advance(300);
    h.last().refuse();
    await flush();
    await h.timers.advance(600);
    const stale = await h.start({ reason: 'resume' });
    h.attachment.input(bytesOf('typed'));
    expect(h.connects).toHaveLength(3);

    h.timers.jump(60_000);
    await h.timers.advance(0);
    expect(stale.closed).not.toBeNull();
    // No backoff wait: the connect is already out.
    expect(h.connects).toHaveLength(4);
    expect(h.query(3).get('client')).toBe('win.4');
    const fresh = await h.start({ reason: 'resume' });
    expect(fresh.typed).toBe('');
    expect(h.statuses.at(-1)).toEqual({ state: 'live' });
  });

  test('drops input held during an outage when the stall is seen', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop();
    h.attachment.input(bytesOf('held'));
    h.timers.jump(2400);
    await h.timers.advance(0);
    expect(h.connects).toHaveLength(2);
    const fresh = await h.start({ reason: 'resume' });
    expect(fresh.typed).toBe('');
  });

  test('a timer that is on time is not a stall', async () => {
    const h = setup();
    await h.start();
    const socket = h.last();
    // The 2 s ping fires 1.9 s late.
    h.timers.jump(3900);
    await h.timers.advance(0);
    expect(h.connects).toHaveLength(1);
    expect(socket.closed).toBeNull();
    expect(socket.control).toEqual([{ t: 'ping', n: 1 }]);
  });
});

describe('sleeping sandbox', () => {
  async function asleep(probe: () => Promise<'running' | 'stopped' | 'gone'>) {
    const h = setup({ probe });
    const socket = await h.start({ modes: modes({ mouse: [1003], mouseEncoding: [1006] }) });
    socket.drop();
    await h.timers.advance(300);
    h.last().refuse();
    await flush();
    return h;
  }

  test('a failed connect with a stopped sandbox stops the retries and probes every 30 s', async () => {
    let probes = 0;
    const h = await asleep(async () => {
      probes += 1;
      return 'stopped';
    });
    expect(h.statuses.at(-1)).toEqual({ state: 'asleep' });
    expect(probes).toBe(1);
    await h.timers.advance(29_999);
    expect(probes).toBe(1);
    await h.timers.advance(1);
    expect(probes).toBe(2);
    await h.timers.advance(60_000);
    expect(probes).toBe(4);
    expect(h.connects).toHaveLength(2);
    expect(h.statuses.at(-1)).toEqual({ state: 'asleep' });
  });

  test('a terminal report does not wake it', async () => {
    const h = await asleep(async () => 'stopped');
    h.attachment.input(bytesOf('\x1b[<35;10;5M'));
    h.attachment.input(bytesOf('\x1b[I'));
    await h.timers.advance(1000);
    expect(h.connects).toHaveLength(2);
    expect(h.statuses.at(-1)).toEqual({ state: 'asleep' });
  });

  test('a key wakes it: marked connects until live, and the key is not typed', async () => {
    const h = await asleep(async () => 'stopped');
    h.attachment.input(bytesOf('x'));
    await flush();
    expect(h.statuses.at(-1)).toEqual({ state: 'waking' });
    expect(h.connects).toHaveLength(3);
    expect(h.connects[2]!.wake).toBe(true);
    // The sandbox is still starting: the probe keeps answering stopped.
    h.last().refuse();
    await h.timers.advance(300);
    expect(h.connects).toHaveLength(4);
    expect(h.connects[3]!.wake).toBe(true);
    expect(h.statuses.at(-1)).toEqual({ state: 'waking' });
    h.attachment.input(bytesOf('y'));
    const socket = await h.start({ reason: 'new', epoch: 'epoch-b' });
    expect(socket.typed).toBe('');
    expect(h.statuses.at(-1)).toEqual({ state: 'live' });
    // After it is live again a reconnect is not marked.
    socket.drop();
    await h.timers.advance(300);
    expect(h.connects.at(-1)!.wake).toBe(false);
  });

  test('reconnects without a wake when a later probe finds it running', async () => {
    let answer: 'running' | 'stopped' = 'stopped';
    const h = await asleep(async () => answer);
    answer = 'running';
    await h.timers.advance(30_000);
    expect(h.connects).toHaveLength(3);
    expect(h.connects[2]!.wake).toBe(false);
    await h.start({ reason: 'resume' });
    expect(h.statuses.at(-1)).toEqual({ state: 'live' });
  });

  test('before it was ever live a stopped sandbox is a failed attempt, not asleep', async () => {
    const h = setup({ probe: async () => 'stopped' });
    await flush();
    h.last().refuse();
    // The two later connects never open: each is given up after 6 s.
    await h.timers.advance(20_000);
    expect(h.connects).toHaveLength(3);
    expect(h.statuses.some((status) => status.state === 'asleep')).toBe(false);
    expect(h.ends[0]!.kind).toBe('failed');
  });

  test('isTerminalReport tells reports from keys', () => {
    const reports = [
      '\x1b[<0;12;7M',
      '\x1b[<0;12;7m',
      '\x1b[M !!',
      '\x1b[I',
      '\x1b[O',
      '\x1b[24;80R',
      '\x1b[?62;4c',
      '\x1b[>0;276;0c',
      '\x1b[0n',
      '\x1b[?2004;1$y',
      '\x1b[I\x1b[<35;1;1M',
    ];
    for (const report of reports) expect([report, isTerminalReport(bytesOf(report))]).toEqual([report, true]);
    const keys = ['a', '\r', '\x03', '\x1b', '\x1b[A', '\x1bOA', '\x1b[3~', '\x1b[I x', '\x1b[<0;1', ''];
    for (const key of keys) expect([key, isTerminalReport(bytesOf(key))]).toEqual([key, false]);
  });
});

describe('unresponsive', () => {
  test('no output for 5 s after input asks the probe, and no answer in 4 s is unresponsive', async () => {
    let probes = 0;
    const h = setup({
      probe: () => {
        probes += 1;
        return new Promise(() => {});
      },
    });
    const socket = await h.start();
    const pong = async (ms: number) => {
      for (let waited = 0; waited < ms; waited += 1000) {
        await h.timers.advance(1000);
        socket.text('{"t":"pong","n":0}');
      }
    };
    h.attachment.input(bytesOf('x'));
    await pong(4000);
    h.attachment.input(bytesOf('y'));
    expect(probes).toBe(0);
    await pong(1000);
    expect(probes).toBe(1);
    await pong(3000);
    expect(h.statuses.at(-1)).toEqual({ state: 'live' });
    await pong(1000);
    expect(h.statuses.at(-1)).toEqual({ state: 'unresponsive' });
    socket.bytes('output');
    expect(h.statuses.at(-1)).toEqual({ state: 'live' });
  });

  test('a running sandbox with a quiet program is not unresponsive', async () => {
    let probes = 0;
    const h = setup({
      probe: async () => {
        probes += 1;
        return 'running';
      },
    });
    const socket = await h.start();
    h.attachment.input(bytesOf('sleep 60\r'));
    for (let second = 0; second < 20; second++) {
      await h.timers.advance(1000);
      socket.text('{"t":"pong","n":0}');
    }
    expect(probes).toBe(1);
    expect(h.statuses).toEqual([{ state: 'live' }]);
  });

  test('a stream that stopped inside a sequence is not reported: a title written there would end it', async () => {
    const h = setup({ probe: () => new Promise(() => {}) });
    const socket = await h.start();
    socket.bytes('abc\x1b[38;5');
    h.attachment.input(bytesOf('k'));
    for (let second = 0; second < 12; second++) {
      await h.timers.advance(1000);
      socket.text('{"t":"pong","n":0}');
    }
    expect(h.statuses).toEqual([{ state: 'live' }]);
  });

  test('output before the 5 s are over asks nothing', async () => {
    let probes = 0;
    const h = setup({
      probe: async () => {
        probes += 1;
        return 'running';
      },
    });
    const socket = await h.start();
    h.attachment.input(bytesOf('x'));
    await h.timers.advance(1000);
    socket.bytes('x');
    await h.timers.advance(5500);
    expect(probes).toBe(0);
  });
});

describe('exit and detach', () => {
  test('an exit message restores the local modes, resolves done and never reconnects', async () => {
    const h = setup();
    const socket = await h.start();
    socket.bytes('\x1b[?1049h\x1b[?25l');
    h.clear();
    socket.text('{"t":"exit","code":3,"signal":null}');
    socket.drop(1000, 'pty exited (3)');
    await h.timers.advance(10_000);
    expect(h.ends).toEqual([{ kind: 'exit', code: 3, signal: null }]);
    expect(h.text()).toBe('\x1b[?1049l\x1b[?25h');
    expect(h.attachment.modes).toEqual(initialTerminalModes());
    expect(h.connects).toHaveLength(1);
    expect(h.timers.armed).toBe(0);
  });

  test('an exit message as the first frame resolves done', async () => {
    const h = setup();
    await flush();
    h.last().open();
    h.last().text('{"t":"exit","code":7,"signal":null}');
    await flush();
    expect(h.ends).toEqual([{ kind: 'exit', code: 7, signal: null }]);
  });

  test('restores to the modes the local terminal had before the attach', async () => {
    const before = modes({ bracketedPaste: true });
    const h = setup({ initialModes: before });
    const socket = await h.start({ modes: modes({ bracketedPaste: true, cursorHidden: true }) });
    expect(h.text()).toBe('\x1b[?25l');
    h.clear();
    socket.text('{"t":"exit","code":0,"signal":null}');
    expect(h.text()).toBe('\x1b[?25h');
    expect(h.attachment.modes).toEqual(before);
  });

  test('detach closes the socket, restores the modes and resolves detached', async () => {
    const h = setup();
    const socket = await h.start();
    socket.bytes('\x1b[?2004h');
    h.attachment.input(bytesOf('x'));
    h.clear();
    h.attachment.detach();
    await flush();
    expect(socket.closed).not.toBeNull();
    expect(h.text()).toBe('\x1b[?2004l');
    expect(h.ends).toEqual([{ kind: 'detached' }]);
    expect(h.timers.armed).toBe(0);
  });

  test('after done every method does nothing and no timer is armed', async () => {
    const h = setup();
    const socket = await h.start();
    h.attachment.detach();
    await flush();
    h.clear();
    const sent = socket.sent.length;
    h.attachment.detach();
    h.attachment.input(bytesOf('x'));
    h.attachment.resize(100, 30);
    socket.bytes('late');
    socket.drop();
    await h.timers.advance(60_000);
    expect(h.text()).toBe('');
    expect(socket.sent.length).toBe(sent);
    expect(h.ends).toEqual([{ kind: 'detached' }]);
    expect(h.connects).toHaveLength(1);
    expect(h.timers.armed).toBe(0);
  });

  test('an attach that ends inside a sequence cancels it before the reset', async () => {
    const h = setup();
    const socket = await h.start();
    socket.bytes('\x1b[?25l\x1b]0;half a ti');
    h.clear();
    h.attachment.detach();
    expect(h.text()).toBe('\x18\x1b[?25h');
  });

  test('detach while down leaves no connect behind', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop();
    expect(h.timers.armed).toBeGreaterThan(0);
    h.attachment.detach();
    expect(h.timers.armed).toBe(0);
    await h.timers.advance(60_000);
    expect(h.connects).toHaveLength(1);
  });

  test('detach while asleep, and while a key waits for output, leaves no timer armed', async () => {
    const sleeping = setup({ probe: async () => 'stopped' });
    const first = await sleeping.start();
    first.drop();
    await sleeping.timers.advance(300);
    sleeping.last().refuse();
    await flush();
    expect(sleeping.statuses.at(-1)).toEqual({ state: 'asleep' });
    sleeping.attachment.detach();
    expect(sleeping.timers.armed).toBe(0);

    const waiting = setup({ probe: () => new Promise(() => {}) });
    await waiting.start();
    waiting.attachment.input(bytesOf('x'));
    await waiting.timers.advance(5000);
    waiting.attachment.detach();
    expect(waiting.timers.armed).toBe(0);
  });
});

describe('resize', () => {
  test('sends a resize message while live, once per size', async () => {
    const h = setup();
    const socket = await h.start();
    h.attachment.resize(100, 30);
    h.attachment.resize(100, 30);
    h.attachment.resize(120, 40);
    expect(socket.control).toEqual([
      { t: 'resize', cols: 100, rows: 30 },
      { t: 'resize', cols: 120, rows: 40 },
    ]);
  });

  test('while down only the latest size is kept, and the next connect carries it', async () => {
    const h = setup();
    const socket = await h.start();
    socket.drop();
    h.attachment.resize(90, 20);
    h.attachment.resize(91, 21);
    await h.timers.advance(300);
    expect(h.query(1).get('cols')).toBe('91');
    expect(h.query(1).get('rows')).toBe('21');
    const second = await h.start({ reason: 'resume', cols: 91, rows: 21 });
    expect(second.control).toEqual([]);
  });

  test('a size that changes between the connect and the start is sent after the start', async () => {
    const h = setup();
    await flush();
    h.attachment.resize(101, 31);
    const socket = await h.start();
    expect(socket.control).toEqual([{ t: 'resize', cols: 101, rows: 31 }]);
  });
});

describe('previous protocol', () => {
  test('connects without a query and treats text and binary frames as output', async () => {
    const h = setup({ resume: false });
    await flush();
    expect(h.connects).toEqual([{ query: '', wake: true }]);
    const socket = h.last();
    socket.open();
    expect(h.statuses).toEqual([{ state: 'live' }]);
    socket.text('héllo ');
    socket.bytes('wörld');
    expect(h.text()).toBe('héllo wörld');
  });

  test('removes shell-integration noise from the output', async () => {
    const h = setup({ resume: false });
    await flush();
    h.last().open();
    h.last().text('a\x1b]697;OSCLock=1\x07b{"cursor":3}c');
    expect(h.text()).toBe('abc');
  });

  test('sends no acknowledgement, ping or resize, and arms no timer while live', async () => {
    const h = setup({ resume: false });
    await flush();
    const socket = h.last();
    socket.open();
    socket.text('output');
    h.attachment.resize(100, 30);
    expect(h.timers.armed).toBe(0);
    await h.timers.advance(60_000);
    expect(socket.sent).toEqual([]);
    expect(socket.closed).toBeNull();
  });

  test('sends held input when the socket opens', async () => {
    const h = setup({ resume: false });
    h.attachment.input(bytesOf('ab'));
    await flush();
    h.last().open();
    expect(h.last().typed).toBe('ab');
  });

  test('a close that says the shell exited ends the attach with its code', async () => {
    const h = setup({ resume: false });
    await flush();
    h.last().open();
    h.last().text('\x1b[?2004h');
    h.clear();
    h.last().drop(1000, 'pty exited (3)');
    await flush();
    expect(h.ends).toEqual([{ kind: 'exit', code: 3, signal: null }]);
    expect(h.text()).toBe('\x1b[?2004l');
  });

  test('a transport loss reconnects, and the replayed tail is accepted as it is', async () => {
    const h = setup({ resume: false });
    await flush();
    h.last().open();
    h.last().text('tail');
    h.last().drop(1006, '');
    await h.timers.advance(300);
    expect(h.connects).toEqual([
      { query: '', wake: true },
      { query: '', wake: false },
    ]);
    h.last().open();
    h.last().text('tail');
    expect(h.text()).toBe('tailtail');
    expect(h.statuses.at(-1)).toEqual({ state: 'live' });
  });

  test('a terminal the daemon forgot fails the attach', async () => {
    const h = setup({ resume: false });
    await flush();
    h.last().open();
    h.last().drop(1000, 'pty not found');
    await flush();
    expect(h.ends[0]!.kind).toBe('failed');
  });

  test('a text frame that is no start message switches a resume attach to the previous protocol', async () => {
    const h = setup();
    await flush();
    const socket = h.last();
    socket.open();
    socket.text('prompt$ ');
    expect(h.text()).toBe('prompt$ ');
    expect(h.statuses).toEqual([{ state: 'live' }]);
    await h.timers.advance(20_000);
    expect(socket.sent).toEqual([]);
    expect(socket.closed).toBeNull();
    socket.drop(1006, '');
    await h.timers.advance(300);
    expect(h.connects[1]).toEqual({ query: '', wake: false });
  });
});
