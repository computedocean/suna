/**
 * The client half of the terminal protocol: one attach to a session terminal
 * that outlives its connection. It reconnects at the exact byte, keeps the
 * local terminal in the modes the remote program expects, and reports what a
 * person needs to know: reconnecting, asleep, not answering.
 *
 * Why here: every host that owns a terminal socket (the CLI, the TUI, the web
 * panel) needs the same rules, and a second copy of a reconnect loop is a
 * second set of bugs. The wire is in `./protocol`; the rules are in
 * `.agents/skills/learnings/work/local-terminal/terminal-protocol.md`.
 *
 * It is a state machine with no environment of its own. The socket, the
 * clock, the timers, the sinks and the window id are injected, so it runs
 * unchanged in a browser, Bun, Node and React Native, and a test drives it
 * without real time.
 */
import { classifyPtyClose, sanitizePtyChunk } from '../runtime/pty';
import type { SandboxWebSocketTarget } from '../session/preview-auth';
import {
  TERMINAL_ACK_EVERY_BYTES,
  TERMINAL_CLOSE_SUPERSEDED,
  TERMINAL_DEAD_AFTER_MS,
  TERMINAL_PING_MS,
  TerminalModeTracker,
  TerminalQueryStripper,
  buildTerminalConnectQuery,
  cloneTerminalModes,
  initialTerminalModes,
  parseTerminalServerMessage,
  quietTerminalModes,
  terminalModeDelta,
  type TerminalModes,
  type TerminalStartMessage,
} from './protocol';

/**
 * A handler slot of a socket. The parameter is bivariant, so the platform
 * `WebSocket`, whose handlers take DOM events, fits without a cast.
 */
type SocketHandler<E> = { bivarianceHack(event: E): void }['bivarianceHack'] | null;

/**
 * The part of a WebSocket the attach uses. The platform `WebSocket` is one.
 * Control messages are sent as strings and input as an `ArrayBuffer`: the one
 * binary type every WebSocket and every TypeScript library version accepts.
 */
export interface TerminalSocketLike {
  binaryType: string;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: SocketHandler<unknown>;
  onmessage: SocketHandler<{ data: unknown }>;
  onclose: SocketHandler<{ code: number; reason: string }>;
  onerror: SocketHandler<unknown>;
}

/** The clock and the timers of the host. */
export interface TerminalAttachTimers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** What the attach is doing. It starts in `connecting`. */
export type TerminalAttachStatus =
  | { state: 'connecting' }
  | { state: 'live' }
  | { state: 'reconnecting'; attempt: number; downMs: number }
  /** The sandbox is stopped. A key wakes it. */
  | { state: 'asleep' }
  | { state: 'waking' }
  /** Keys got no output and the probe did not answer `running`. */
  | { state: 'unresponsive' };

/** How an attach ended. */
export type TerminalAttachEnd =
  /** The remote shell ended. */
  | { kind: 'exit'; code: number | null; signal: string | null }
  /** The client left, or another connection of this window took over. The remote shell keeps running. */
  | { kind: 'detached' }
  /** Refused, or never connected within the first-connect budget. */
  | { kind: 'failed'; message: string };

export interface TerminalAttachOptions {
  /** The terminal to attach to. Absent: the daemon picks or creates one. */
  ptyId?: string;
  /**
   * Builds what one attempt dials. `query` is the protocol query string, or
   * `''` for the previous protocol. `wake` marks a user-initiated attempt,
   * which may start a stopped sandbox. A `{ url, protocols }` target
   * (`getKortixPtyWebSocket`) carries the credential in the subprotocols; the
   * URL never carries one (CASA ADA 2.1.1).
   */
  connectUrl(input: { query: string; wake: boolean }): Promise<string | SandboxWebSocketTarget>;
  /** Opens one socket: `new WebSocket(url, protocols)`. `protocols` is absent when `connectUrl` answered a string. */
  openSocket(url: string, protocols?: string[]): TerminalSocketLike;
  /** The size of the local terminal. `resize()` replaces it. */
  size(): { cols: number; rows: number };
  /** Bytes for the local terminal: output, and mode changes the client itself makes. */
  write(bytes: Uint8Array): void;
  /** The daemon lists `terminal.resume`. False: speak the previous protocol (text frames, no resume). */
  resume: boolean;
  /** State of the sandbox, asked when a connect fails and when keys get no output. */
  probe?(): Promise<'running' | 'stopped' | 'gone'>;
  /** Every change of status after the initial `connecting`. */
  onStatus?(status: TerminalAttachStatus): void;
  /** One dim line for the person ("terminal restarted"). The host decides how to show it. */
  onNotice?(text: string): void;
  timers: TerminalAttachTimers;
  /** A random id for this window: 1 to 64 of `A-Z a-z 0-9 _ -`. Injected so the core needs no crypto global. */
  windowId: string;
  /** Modes of the local terminal before the attach. Default: `initialTerminalModes()`. */
  initialModes?: TerminalModes;
  /**
   * The first connect asks for this byte of this incarnation of the terminal
   * instead of a fresh position. For a terminal the caller just created,
   * `{ epoch, offset: 0 }` reads its output from the first byte. The previous
   * protocol has no offsets and ignores it.
   */
  from?: { epoch: string; offset: number };
}

export interface TerminalAttachment {
  /** Bytes the person typed, and reports of the local terminal. */
  input(bytes: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Leave. The remote shell keeps running. Restores the local modes. */
  detach(): void;
  /** The modes the local terminal is in now. */
  readonly modes: TerminalModes;
  /** The daemon's id of the terminal, known after the first start. */
  readonly ptyId: string | undefined;
  /**
   * The next byte this client needs, and the incarnation it belongs to. A later
   * attach that passes it as `from` continues there: nothing shows twice.
   * Undefined before the first start and with the previous protocol.
   */
  readonly position: { epoch: string; offset: number } | undefined;
  /** Resolves once, when the attach is over. It never rejects. */
  readonly done: Promise<TerminalAttachEnd>;
}

/** WebSocket close code: the API closed the socket because access was revoked. */
const CLOSE_ACCESS_REVOKED = 4403;
/** Output this quiet with unacknowledged bytes: acknowledge. */
const ACK_QUIET_MS = 50;
const BACKOFF_STEP_MS = 300;
const BACKOFF_MAX_MS = 2000;
/** Failed attempts allowed before the attach was ever live. */
const FIRST_CONNECT_ATTEMPTS = 3;
/** Down this long: the local terminal stops reporting mouse and focus. */
const QUIET_AFTER_MS = 1000;
/** Input is held only when typed this early in an outage. */
const HOLD_WINDOW_MS = 1000;
/** Held input is sent only when the outage ended this fast. */
const HOLD_SEND_WITHIN_MS = 3000;
const HOLD_MAX_BYTES = 64 * 1024;
/** A timer this late means the process was stopped or the computer slept. */
const STALL_MS = 2000;
const ASLEEP_PROBE_MS = 30_000;
/** Input without any output for this long: ask the probe. */
const UNANSWERED_MS = 5000;
const PROBE_TIMEOUT_MS = 4000;
const MAX_SIZE = 1000;
/** The most output kept to find the first byte of a half-written sequence. */
const TAIL_MAX_BYTES = 64 * 1024;

const ESC = 0x1b;
/** CAN: a terminal drops the escape sequence it is in the middle of. */
const CANCEL = new Uint8Array([0x18]);

type ProbeAnswer = 'running' | 'stopped' | 'gone' | 'unknown';

/**
 * True when `bytes` holds only reports a terminal sends by itself: mouse
 * reports, focus reports, and answers to cursor, device and status requests.
 * A key press is never one. A sleeping sandbox is not woken by a report.
 */
export function isTerminalReport(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let i = 0;
  while (i < bytes.length) {
    // Every report here is a control sequence: ESC [ ...
    if (bytes[i] !== ESC || bytes[i + 1] !== 0x5b) return false;
    i += 2;
    const first = bytes[i];
    if (first === 0x4d) {
      // ESC [ M and three bytes: the X10 mouse report.
      if (i + 3 >= bytes.length) return false;
      i += 4;
      continue;
    }
    if (first === 0x49 || first === 0x4f) {
      // ESC [ I and ESC [ O: focus in and out.
      i += 1;
      continue;
    }
    const marker = first === 0x3c || first === 0x3f || first === 0x3e ? first : 0;
    if (marker !== 0) i += 1;
    let params = 0;
    while (i < bytes.length && ((bytes[i]! >= 0x30 && bytes[i]! <= 0x39) || bytes[i] === 0x3b)) {
      params += 1;
      i += 1;
    }
    const dollar = bytes[i] === 0x24;
    if (dollar) i += 1;
    const final = bytes[i];
    i += 1;
    if (final === undefined || params === 0) return false;
    // `$ y`: the answer to a mode request.
    if (dollar) {
      if (final !== 0x79) return false;
      continue;
    }
    const report =
      // `< … M` and `< … m`: SGR mouse (encoding 1006). `… M` without a marker: encoding 1015.
      (final === 0x4d && (marker === 0x3c || marker === 0)) ||
      (final === 0x6d && marker === 0x3c) ||
      // `… R`: cursor position.
      (final === 0x52 && (marker === 0 || marker === 0x3f)) ||
      // `? … c` and `> … c`: device attributes.
      (final === 0x63 && (marker === 0x3f || marker === 0x3e)) ||
      // `… n` and `? … n`: device status.
      (final === 0x6e && (marker === 0 || marker === 0x3f));
    if (!report) return false;
  }
  return true;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return null;
}

/** The bytes in a buffer of their own: the caller may reuse its buffer. */
function copyToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer as ArrayBuffer;
}

/** A size the daemon accepts: the connect is refused for any other. */
function clampSize(size: { cols: number; rows: number }): { cols: number; rows: number } {
  const clamp = (value: number, fallback: number) =>
    Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), MAX_SIZE) : fallback;
  return { cols: clamp(size.cols, 80), rows: clamp(size.rows, 24) };
}

/** The exit code in the close reason of the previous protocol, `pty exited (3)`. */
function exitCodeOfReason(reason: string): number | null {
  const match = /pty exited \((\d+)\)/.exec(reason);
  return match ? Number(match[1]) : null;
}

/**
 * Attaches to a session terminal and keeps the attach alive until the shell
 * exits, the caller detaches, or access ends. See the module header.
 */
export function attachTerminal(options: TerminalAttachOptions): TerminalAttachment {
  const { timers } = options;
  const initialModes = cloneTerminalModes(options.initialModes ?? initialTerminalModes());
  /** The modes of the local terminal: it sees every byte written. */
  const tracker = new TerminalModeTracker(initialModes);

  let ended = false;
  let resolveDone!: (end: TerminalAttachEnd) => void;
  const done = new Promise<TerminalAttachEnd>((resolve) => {
    resolveDone = resolve;
  });

  /** The previous protocol: text frames, no offsets, no control messages. */
  let legacy = !options.resume;
  /** A start message arrived once: the daemon speaks the protocol. */
  let protocolSeen = false;
  let ptyId = options.ptyId;

  // ── The connection ──
  let socket: TerminalSocketLike | null = null;
  /** Changes with every connect and every drop. An event of an older value is stale. */
  let generation = 0;
  /** `<n>` of the client id: the number of this window's connection. */
  let connection = 0;
  let opened = false;
  let hadError = false;
  /** This connection carries the stream: `start` arrived, or the previous protocol's socket opened. */
  let live = false;
  let everLive = false;

  // ── The stream ──
  /** Offset of the next byte the client needs. */
  let position = 0;
  let epoch: string | undefined;
  // The caller names where the stream starts: the first connect is a resume there.
  if (options.from && options.from.epoch.length > 0 && Number.isSafeInteger(options.from.offset) && options.from.offset >= 0) {
    position = options.from.offset;
    epoch = options.from.epoch;
  }
  let acked = 0;
  /** Bytes before this offset are a replay: requests in them are removed. */
  let replayEnd = 0;
  let stripper: TerminalQueryStripper | null = null;
  /**
   * Finds where a half-written sequence began. `scout` reads the stream as the
   * daemon sent it. `boundaryOffset` is an offset at which it was between
   * sequences and between characters, and `tail` holds the bytes received
   * since: the last such offset inside them is found only when it is needed.
   */
  let scout = new TerminalModeTracker();
  let boundaryOffset = position;
  let tail: Uint8Array[] = [];
  let tailBytes = 0;
  /** The tail outgrew its limit and was dropped: `boundaryOffset` is the best offset known. */
  let tailLost = false;
  let lastFrameAt = 0;
  let lastOutputAt = 0;
  let pingNumber = 0;
  let decoder: TextDecoder | null = null;
  let encoder: TextEncoder | null = null;

  // ── The outage ──
  let downSince = timers.now();
  /** A connect is out: its query carries the position it was built with. */
  let connecting = false;
  /** The quiet step of this outage has run. True while there is no outage. */
  let quietDone = true;
  /** Failed connects in a row. */
  let failures = 0;
  /** Reconnects scheduled since the attach was last live. */
  let retries = 0;
  /** The modes before the local terminal was made quiet; null while it is not. */
  let restoreModes: TerminalModes | null = null;
  let asleep = false;
  let waking = false;
  let held: Uint8Array[] = [];
  let heldBytes = 0;

  /** The size `resize()` gave. It replaces `options.size()`. */
  let explicitSize: { cols: number; rows: number } | null = null;
  /** The size the daemon knows. */
  let sentSize = { cols: 0, rows: 0 };

  let status: TerminalAttachStatus = { state: 'connecting' };
  /** Input was sent and no output has arrived since. */
  let awaitingOutput = false;
  let unresponsive = false;
  /** Changes with every probe. An answer for an older value is stale. */
  let probeToken = 0;

  // ── Timers ──

  interface Slot {
    arm(ms: number, fn: () => void): void;
    clear(): void;
    readonly armed: boolean;
  }
  const slots: Slot[] = [];

  /** One timer that is armed or not. Every timer watches for a stall. */
  function slot(): Slot {
    let handle: unknown = null;
    let armed = false;
    const self: Slot = {
      arm(ms, fn) {
        self.clear();
        const due = timers.now() + ms;
        armed = true;
        handle = timers.setTimeout(() => {
          armed = false;
          handle = null;
          if (ended) return;
          if (timers.now() - due > STALL_MS && stalled()) return;
          fn();
        }, ms);
      },
      clear() {
        if (!armed) return;
        timers.clearTimeout(handle);
        armed = false;
        handle = null;
      },
      get armed() {
        return armed;
      },
    };
    slots.push(self);
    return self;
  }

  /** Pings, and the check that frames still arrive. */
  const liveness = slot();
  const ackTimer = slot();
  const retryTimer = slot();
  const quietTimer = slot();
  const sleepTimer = slot();
  /** Runs while input waits for output. */
  const watch = slot();
  const probeTimer = slot();

  // ── Sinks ──

  function emit(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    tracker.observe(bytes);
    options.write(bytes);
  }

  function setStatus(next: TerminalAttachStatus): void {
    const same =
      next.state === status.state &&
      (next.state !== 'reconnecting' ||
        (status.state === 'reconnecting' && next.attempt === status.attempt && next.downMs === status.downMs));
    if (same) return;
    status = next;
    options.onStatus?.(next);
  }

  function send(data: string | ArrayBuffer): void {
    try {
      socket?.send(data);
    } catch {
      // The socket is closing: its close event starts the reconnect.
    }
  }

  // ── Input ──

  function hold(bytes: Uint8Array): void {
    if (heldBytes + bytes.length > HOLD_MAX_BYTES) return;
    // The caller may reuse its buffer.
    held.push(bytes.slice());
    heldBytes += bytes.length;
  }

  function dropHeld(): void {
    held = [];
    heldBytes = 0;
  }

  function sendInput(bytes: Uint8Array): void {
    send(copyToArrayBuffer(bytes));
    // A report gets no answer from most programs: only a key starts the watch.
    if (awaitingOutput || !options.probe || isTerminalReport(bytes)) return;
    awaitingOutput = true;
    watch.arm(UNANSWERED_MS, unanswered);
  }

  function unanswered(): void {
    awaitingOutput = false;
    // A quiet program after a key is normal. The sandbox decides.
    askProbe((answer) => {
      if (answer === 'running' || !live) return;
      // The host writes a title for this status. Inside a half-written
      // sequence that write would end the sequence, so nothing is reported.
      if (!tracker.atBoundary) return;
      unresponsive = true;
      setStatus({ state: 'unresponsive' });
    });
  }

  /** An output frame arrived: whatever was typed got through. */
  function answered(): void {
    if (awaitingOutput) {
      awaitingOutput = false;
      watch.clear();
    }
    if (live && probeTimer.armed) cancelProbe();
    if (unresponsive) {
      unresponsive = false;
      setStatus({ state: 'live' });
    }
  }

  // ── The probe ──

  function cancelProbe(): void {
    probeToken += 1;
    probeTimer.clear();
  }

  /** Asks the probe once. No answer within the timeout, or an error, is `unknown`. */
  function askProbe(then: (answer: ProbeAnswer) => void): void {
    cancelProbe();
    const token = probeToken;
    const settle = (answer: ProbeAnswer) => {
      if (token !== probeToken || ended) return;
      cancelProbe();
      then(answer);
    };
    probeTimer.arm(PROBE_TIMEOUT_MS, () => settle('unknown'));
    let asked: Promise<ProbeAnswer>;
    try {
      asked = options.probe!();
    } catch {
      asked = Promise.resolve('unknown');
    }
    asked.then(settle, () => settle('unknown'));
  }

  // ── Connect ──

  function currentSize(): { cols: number; rows: number } {
    return explicitSize ?? clampSize(options.size());
  }

  function connect(): void {
    generation += 1;
    const gen = generation;
    connection += 1;
    connecting = true;
    opened = false;
    hadError = false;
    // The marker stays until the attach is live: a wake takes several attempts.
    const wake = waking || !everLive;
    const size = currentSize();
    sentSize = size;
    const query = legacy
      ? ''
      : buildTerminalConnectQuery({
          client: `${options.windowId}.${connection}`,
          cols: size.cols,
          rows: size.rows,
          ...(epoch === undefined ? {} : { from: position, epoch }),
        });
    if (!legacy) {
      // The first frame is due at once: a connect that brings none is dead too.
      lastFrameAt = timers.now();
      liveness.arm(TERMINAL_PING_MS, beat);
    }
    let url: Promise<string | SandboxWebSocketTarget>;
    try {
      url = options.connectUrl({ query, wake });
    } catch (error) {
      url = Promise.reject(error);
    }
    url.then(
      (resolved) => {
        if (gen === generation && !ended) open(gen, resolved);
      },
      () => {
        if (gen === generation && !ended) lost();
      },
    );
  }

  function open(gen: number, target: string | SandboxWebSocketTarget): void {
    let next: TerminalSocketLike;
    try {
      next = typeof target === 'string' ? options.openSocket(target) : options.openSocket(target.url, target.protocols);
    } catch {
      lost();
      return;
    }
    socket = next;
    next.binaryType = 'arraybuffer';
    next.onopen = () => {
      if (gen !== generation) return;
      opened = true;
      if (legacy) goLive();
    };
    next.onmessage = (event) => {
      if (gen === generation) frame(event.data);
    };
    next.onerror = () => {
      if (gen === generation) hadError = true;
    };
    next.onclose = (event) => {
      if (gen === generation) closed(event.code, typeof event.reason === 'string' ? event.reason : '');
    };
  }

  function closeSocket(): void {
    generation += 1;
    connecting = false;
    liveness.clear();
    ackTimer.clear();
    const old = socket;
    socket = null;
    if (!old) return;
    old.onopen = null;
    old.onmessage = null;
    old.onerror = null;
    old.onclose = null;
    try {
      old.close(1000);
    } catch {
      // Already closed.
    }
  }

  function beat(): void {
    if (timers.now() - lastFrameAt >= TERMINAL_DEAD_AFTER_MS) {
      lost();
      return;
    }
    if (live) {
      pingNumber += 1;
      send(JSON.stringify({ t: 'ping', n: pingNumber }));
    }
    liveness.arm(TERMINAL_PING_MS, beat);
  }

  // ── Frames ──

  function frame(data: unknown): void {
    lastFrameAt = timers.now();
    if (typeof data === 'string') {
      if (legacy) {
        legacyOutput(data);
        return;
      }
      const message = parseTerminalServerMessage(data);
      if (message === null) {
        // A daemon that does not know the protocol sends output as text frames.
        if (protocolSeen) return;
        legacy = true;
        liveness.clear();
        goLive();
        legacyOutput(data);
      } else if (message.t === 'start') {
        started(message);
      } else if (message.t === 'exit') {
        end({ kind: 'exit', code: message.code, signal: message.signal });
      }
      return;
    }
    const bytes = toBytes(data);
    if (bytes === null) return;
    if (legacy) {
      decoder ??= new TextDecoder();
      legacyOutput(decoder.decode(bytes, { stream: true }));
    } else if (live) {
      // Nothing precedes `start`: bytes before it have no offset.
      received(bytes);
    }
  }

  function legacyOutput(text: string): void {
    answered();
    const clean = sanitizePtyChunk(text);
    if (clean.length === 0) return;
    encoder ??= new TextEncoder();
    emit(encoder.encode(clean));
  }

  function started(start: TerminalStartMessage): void {
    protocolSeen = true;
    ptyId = start.id;
    const contiguous = start.reason === 'resume' && start.epoch === epoch && start.from === position;
    // A stream that does not continue leaves nothing worth holding.
    if (!contiguous) {
      stripper = null;
      restartScout(start.from);
    }
    position = start.from;
    epoch = start.epoch;
    acked = start.from;
    emit(terminalModeDelta(tracker.modes, start.modes));
    if (start.reason === 'new') options.onNotice?.('terminal restarted');
    replayEnd = start.total;
    if (position < replayEnd) stripper ??= new TerminalQueryStripper();
    else endReplay();
    if (!live) goLive();
  }

  /** The replay is over: a sequence it left open is live output. */
  function endReplay(): void {
    if (stripper === null) return;
    const rest = stripper.flush();
    stripper = null;
    emit(rest);
  }

  function received(bytes: Uint8Array): void {
    lastOutputAt = timers.now();
    answered();
    let rest = bytes;
    if (stripper !== null) {
      const room = replayEnd - position;
      const head = rest.length > room ? rest.subarray(0, room) : rest;
      rest = rest.subarray(head.length);
      position += head.length;
      emit(stripper.push(head));
      if (position >= replayEnd) endReplay();
    }
    if (rest.length > 0) {
      position += rest.length;
      emit(rest);
    }
    observeStream(bytes);
    if (position - acked >= TERMINAL_ACK_EVERY_BYTES) acknowledge();
    else if (!ackTimer.armed) ackTimer.arm(ACK_QUIET_MS, acknowledgeWhenQuiet);
  }

  // ── Where a half-written sequence began ──

  /** The stream starts over at `offset`, between sequences. */
  function restartScout(offset: number): void {
    scout = new TerminalModeTracker();
    markBoundary(offset);
  }

  /** The stream is between sequences at `offset`: nothing before it matters any more. */
  function markBoundary(offset: number): void {
    boundaryOffset = offset;
    tailLost = false;
    if (tailBytes === 0) return;
    tail = [];
    tailBytes = 0;
  }

  /** Follows the stream after `bytes`, which end at `position`. */
  function observeStream(bytes: Uint8Array): void {
    scout.observe(bytes);
    if (scout.atBoundary) {
      // The common case: a frame ends between sequences and nothing is kept.
      markBoundary(position);
      return;
    }
    if (tailLost) return;
    tail.push(bytes.slice());
    tailBytes += bytes.length;
    if (tailBytes <= TAIL_MAX_BYTES) return;
    // Keep only the sequence that is still open.
    const boundary = lastBoundary();
    let skip = boundary - boundaryOffset;
    const kept: Uint8Array[] = [];
    for (const chunk of tail) {
      if (skip >= chunk.length) skip -= chunk.length;
      else {
        kept.push(skip > 0 ? chunk.subarray(skip) : chunk);
        skip = 0;
      }
    }
    boundaryOffset = boundary;
    tail = kept;
    tailBytes = position - boundary;
    if (tailBytes > TAIL_MAX_BYTES) {
      // One sequence longer than the limit. A rewind then starts at its first
      // byte, or later at output that came after it: output may show twice.
      tail = [];
      tailBytes = 0;
      tailLost = true;
    }
  }

  /** The last offset up to `position` at which the stream was between sequences and between characters. */
  function lastBoundary(): number {
    const probe = new TerminalModeTracker();
    let last = boundaryOffset;
    let at = boundaryOffset;
    for (const chunk of tail) {
      for (let i = 0; i < chunk.length; i++) {
        probe.observe(chunk.subarray(i, i + 1));
        at += 1;
        if (probe.atBoundary) last = at;
      }
    }
    return last;
  }

  function acknowledge(): void {
    ackTimer.clear();
    if (position === acked) return;
    acked = position;
    send(JSON.stringify({ t: 'ack', offset: position }));
  }

  /** One timer for any number of frames: it waits out the frames that came after it was armed. */
  function acknowledgeWhenQuiet(): void {
    const quietFor = timers.now() - lastOutputAt;
    if (quietFor >= ACK_QUIET_MS) acknowledge();
    else ackTimer.arm(ACK_QUIET_MS - quietFor, acknowledgeWhenQuiet);
  }

  // ── Up and down ──

  function goLive(): void {
    const first = !everLive;
    const outage = timers.now() - downSince;
    live = true;
    everLive = true;
    asleep = false;
    waking = false;
    failures = 0;
    retries = 0;
    connecting = false;
    quietDone = true;
    retryTimer.clear();
    quietTimer.clear();
    sleepTimer.clear();
    cancelProbe();
    // The previous protocol has no modes in its start: restore what the quiet took.
    if (legacy && restoreModes !== null) emit(terminalModeDelta(tracker.modes, restoreModes));
    restoreModes = null;
    setStatus({ state: 'live' });
    if (!legacy) syncSize();
    const pending = held;
    dropHeld();
    // Type-ahead is always sent. Keys from an outage are sent only when it was short.
    if (first || outage < HOLD_SEND_WITHIN_MS) for (const bytes of pending) sendInput(bytes);
  }

  function goDown(): void {
    live = false;
    downSince = timers.now();
    awaitingOutput = false;
    unresponsive = false;
    quietDone = false;
    watch.clear();
    cancelProbe();
    quietTimer.arm(QUIET_AFTER_MS, quietDue);
  }

  /** The outage reached 1 s. The status comes last: the host shows its outage sign from it. */
  function quietDue(): void {
    quietStep();
    if (asleep) return;
    setStatus({ state: 'reconnecting', attempt: Math.max(retries, 1), downMs: timers.now() - downSince });
  }

  /**
   * Makes the local terminal safe to write to while nothing is connected, once
   * per outage. After it the terminal is between sequences, and mouse and
   * focus reporting are off: the person's mouse must not type into nothing.
   * Every status a host writes a title for comes after this step.
   *
   * A stream cut inside an escape sequence is cancelled with CAN and rewound
   * to the first byte of that sequence. The next connect asks for that byte,
   * so the sequence arrives whole. Nothing is lost and nothing shows twice: a
   * half-written sequence has drawn nothing. A cut inside a multi-byte
   * character follows the same rule, and there the cancel may draw one
   * replacement glyph. That case needs a cut inside a character and an outage
   * of 1 s.
   */
  function quietStep(): void {
    if (quietDone) return;
    quietDone = true;
    quietTimer.clear();
    if (!tracker.atBoundary) {
      emit(CANCEL);
      // The previous protocol has no offsets: its reconnect replays the tail.
      if (!legacy) rewind(lastBoundary());
    }
    const local = tracker.modes;
    restoreModes = local;
    emit(terminalModeDelta(local, quietTerminalModes(local)));
  }

  /** The stream continues at `offset`, the first byte of the sequence that was cancelled. */
  function rewind(offset: number): void {
    position = offset;
    restartScout(offset);
    // What the replay filter held belongs to the bytes that come again.
    stripper = null;
    if (!connecting) return;
    // A connect that is out asked for the byte after the half sequence.
    closeSocket();
    connect();
  }

  function syncSize(): void {
    const size = currentSize();
    if (size.cols === sentSize.cols && size.rows === sentSize.rows) return;
    sentSize = size;
    send(JSON.stringify({ t: 'resize', cols: size.cols, rows: size.rows }));
  }

  function closed(code: number, reason: string): void {
    // Another connection of this window took over. Never fight it.
    if (code === TERMINAL_CLOSE_SUPERSEDED) {
      end({ kind: 'detached' });
      return;
    }
    if (code === CLOSE_ACCESS_REVOKED) {
      end({ kind: 'failed', message: 'Access to this session ended.' });
      return;
    }
    if (legacy && opened) {
      const action = classifyPtyClose({ code, reason, hadError });
      if (action === 'ended') {
        end({ kind: 'exit', code: exitCodeOfReason(reason), signal: null });
        return;
      }
      if (action === 'replace') {
        end({ kind: 'failed', message: 'The terminal no longer exists.' });
        return;
      }
    }
    lost();
  }

  /** The connection is over and the attach is not. */
  function lost(): void {
    const wasLive = live;
    closeSocket();
    if (wasLive) {
      goDown();
      retry(0);
      return;
    }
    // A connect that never carried the stream.
    failures += 1;
    const failedAt = timers.now();
    const decide = (answer: ProbeAnswer) => {
      if (answer === 'gone') {
        end({ kind: 'failed', message: 'The session no longer exists.' });
      } else if (answer === 'stopped' && everLive && !waking) {
        sleep();
      } else if (!everLive && failures >= FIRST_CONNECT_ATTEMPTS) {
        end({ kind: 'failed', message: 'Could not connect to the terminal.' });
      } else {
        retry(timers.now() - failedAt);
      }
    };
    if (options.probe) askProbe(decide);
    else decide('unknown');
  }

  /** Schedules the next attempt. `elapsed` is the part of the wait that already passed. */
  function retry(elapsed: number): void {
    retries += 1;
    // A status of 1 s or more never precedes the quiet step, however late its timer is.
    if (timers.now() - downSince >= QUIET_AFTER_MS) quietStep();
    if (!waking) setStatus({ state: 'reconnecting', attempt: retries, downMs: timers.now() - downSince });
    const wait = Math.min(BACKOFF_STEP_MS * retries, BACKOFF_MAX_MS);
    retryTimer.arm(Math.max(0, wait - elapsed), connect);
  }

  /** The sandbox is stopped. A window that was connected does not wake it. */
  function sleep(): void {
    asleep = true;
    dropHeld();
    // The outage will be long. The host writes a title for `asleep`: make the terminal safe first.
    quietStep();
    setStatus({ state: 'asleep' });
    sleepTimer.arm(ASLEEP_PROBE_MS, checkAsleep);
  }

  function checkAsleep(): void {
    askProbe((answer) => {
      if (answer === 'gone') {
        end({ kind: 'failed', message: 'The session no longer exists.' });
      } else if (answer === 'running') {
        // Someone else started it.
        asleep = false;
        retries = 0;
        setStatus({ state: 'reconnecting', attempt: 1, downMs: timers.now() - downSince });
        connect();
      } else {
        sleepTimer.arm(ASLEEP_PROBE_MS, checkAsleep);
      }
    });
  }

  function wake(): void {
    waking = true;
    sleepTimer.clear();
    cancelProbe();
    retries = 0;
    setStatus({ state: 'waking' });
    connect();
  }

  /**
   * A timer fired late: the process was stopped or the computer slept. The
   * socket is dead whatever it says, and keys from before are stale. False
   * while asleep: nothing is connected, and the late timer runs as usual.
   */
  function stalled(): boolean {
    if (asleep && !waking) return false;
    dropHeld();
    retries = 0;
    cancelProbe();
    retryTimer.clear();
    const wasLive = live;
    closeSocket();
    if (wasLive) {
      goDown();
    } else if (!quietDone) {
      // The late timer may be the one of the quiet step.
      const left = QUIET_AFTER_MS - (timers.now() - downSince);
      if (left <= 0) quietStep();
      else quietTimer.arm(left, quietDue);
    }
    if (everLive && !waking) setStatus({ state: 'reconnecting', attempt: 1, downMs: timers.now() - downSince });
    connect();
    return true;
  }

  function end(result: TerminalAttachEnd): void {
    if (ended) return;
    ended = true;
    closeSocket();
    for (const timer of slots) timer.clear();
    probeToken += 1;
    dropHeld();
    stripper = null;
    // A sequence the stream left half-written would swallow what the person's
    // own shell prints next: cancel it.
    if (!tracker.atBoundary) {
      tracker.observe(CANCEL);
      options.write(CANCEL);
    }
    // The local terminal returns to the modes it had before the attach.
    const reset = terminalModeDelta(tracker.modes, initialModes);
    if (reset.length > 0) {
      tracker.observe(reset);
      options.write(reset);
    }
    resolveDone(result);
  }

  connect();

  return {
    input(bytes) {
      if (ended || bytes.length === 0) return;
      if (live) {
        sendInput(bytes);
      } else if (isTerminalReport(bytes)) {
        // A report answers the moment it was sent in. It is never held, never
        // sent later, and it wakes nothing.
      } else if (asleep) {
        // The key wakes the sandbox and is not typed.
        if (!waking) wake();
      } else if (!everLive || timers.now() - downSince < HOLD_WINDOW_MS) {
        hold(bytes);
      }
    },
    resize(cols, rows) {
      if (ended) return;
      explicitSize = clampSize({ cols, rows });
      // The previous protocol resizes over HTTP: the host does it.
      if (live && !legacy) syncSize();
    },
    detach() {
      end({ kind: 'detached' });
    },
    get modes() {
      return tracker.modes;
    },
    get ptyId() {
      return ptyId;
    },
    get position() {
      return epoch === undefined ? undefined : { epoch, offset: position };
    },
    done,
  };
}
