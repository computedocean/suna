/**
 * The computer's end of one session's computer link.
 *
 * Dials `<runtimeUrl as ws(s)>/kortix/link` with this machine's credential in
 * `Authorization` and the link ticket in `COMPUTER_LINK_TICKET_HEADER`, sends
 * the hello, then answers the sandbox's requests until the link is no longer
 * wanted. No credential goes in the URL (CASA ADA 2.1.1). The wire is
 * `src/shared/computer-link.ts`.
 *
 * | Event | What the link does |
 * | --- | --- |
 * | the link drops, or a dial fails | redials after 300 ms × attempt, at most 5 s |
 * | HTTP 503 at the upgrade (the sandbox is stopped) | backs off 1 s, doubling, to 30 s; stops after 5 min |
 * | HTTP 401, 403 or 404 at the upgrade | stops: the session or ticket is gone |
 * | HTTP 426 at the upgrade | stops: the server refuses this build, update it |
 * | close 4409 (a newer link of the session) | stops |
 * | close 4400 (the daemon refused the hello) | stops |
 * | no request for `COMPUTER_LINK_IDLE_MS` | closes with 1000 `idle` and stops |
 * | no frame for `COMPUTER_LINK_DEAD_AFTER_MS` | closes with 4000 `dead`, redials |
 * | a clock jump (the computer slept) or `wake()` | redials at once |
 *
 * The link never asks to wake a stopped sandbox: a stopped sandbox stays
 * stopped until its session runs again, and the next need sends a new
 * `computer.link`.
 */
import {
  COMPUTER_LINK_CLOSE_REFUSED,
  COMPUTER_LINK_CLOSE_SUPERSEDED,
  COMPUTER_LINK_DEAD_AFTER_MS,
  COMPUTER_LINK_IDLE_MS,
  COMPUTER_LINK_MAX_CLIPBOARD_IMAGE,
  COMPUTER_LINK_MAX_FRAME,
  COMPUTER_LINK_MAX_IO,
  COMPUTER_LINK_PATH,
  COMPUTER_LINK_PING_MS,
  COMPUTER_LINK_TICKET_HEADER,
  COMPUTER_LINK_VERSION,
  ComputerFrameKind,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
  parseComputerRequest,
  type ComputerHello,
  type ComputerLinkOpen,
  type ComputerOs,
  type ComputerRequest,
  type ComputerResponse,
} from '../../shared/computer-link';
import type { ComputerAnswer } from './answer';

/** A timer tick this much later than scheduled means the computer slept (as the relay watchdog). */
export const LINK_CLOCK_JUMP_MS = 30_000;
const MAX_IN_FLIGHT = 32;
const MAX_QUEUED = 1_024;
const REDIAL_STEP_MS = 300;
const REDIAL_CAP_MS = 5_000;
const STOPPED_FIRST_MS = 1_000;
const STOPPED_CAP_MS = 30_000;
const STOPPED_GIVE_UP_MS = 5 * 60_000;
/** Node's WebSocket fires no `close` after a failed upgrade: stand in for it. */
const CLOSE_STAND_IN_MS = 1_000;
const PROBE_TIMEOUT_MS = 10_000;
/**
 * The daemon accepts one answer above `COMPUTER_LINK_MAX_FRAME`: a clipboard
 * image, up to `COMPUTER_LINK_MAX_CLIPBOARD_IMAGE` plus the frame overhead.
 */
const MAX_CLIPBOARD_FRAME = COMPUTER_LINK_MAX_CLIPBOARD_IMAGE + (COMPUTER_LINK_MAX_FRAME - COMPUTER_LINK_MAX_IO);

export function redialDelay(attempt: number): number {
  return Math.min(REDIAL_STEP_MS * Math.max(1, attempt), REDIAL_CAP_MS);
}

export function stoppedSandboxDelay(attempt: number): number {
  return Math.min(STOPPED_FIRST_MS * 2 ** Math.min(Math.max(0, attempt - 1), 20), STOPPED_CAP_MS);
}

/** The link's socket URL. It carries no credential: the ticket goes in `COMPUTER_LINK_TICKET_HEADER`. */
export function linkDialUrl(runtimeUrl: string): string {
  const url = new URL(runtimeUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${COMPUTER_LINK_PATH}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

/** The hello for this computer. Paths the sandbox maps at the same spelling: macOS's user and temp folders, Linux's home. */
export function buildComputerHello(input: {
  os: ComputerOs;
  hostname: string;
  user: string;
  home: string;
  readOnly: boolean;
  desktop: boolean;
  agentVersion: string;
}): ComputerHello {
  const mapPaths =
    input.os === 'macos' ? ['/Users', '/var/folders', '/private/var/folders'] : input.os === 'linux' ? [input.home] : [];
  return {
    v: COMPUTER_LINK_VERSION,
    os: input.os,
    hostname: input.hostname.slice(0, 255),
    user: input.user.slice(0, 255),
    home: input.home,
    mapPaths,
    readOnly: input.readOnly,
    clipboard: input.desktop,
    open: input.desktop,
    notify: input.desktop,
    agentVersion: input.agentVersion.slice(0, 64),
  };
}

// ── Seams ───────────────────────────────────────────────────────────────────

export interface LinkSocketLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void): void;
}

export type OpenLinkSocket = (url: string, headers: Record<string, string>) => LinkSocketLike;
/** The HTTP status the URL answers now, or null when it cannot be reached. */
export type ProbeStatus = (url: string, headers: Record<string, string>) => Promise<number | null>;

export interface LinkTimers {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** Bun, Node 22 (undici) and `ws` all take `{ headers }` as the second argument. */
export const openLinkSocket: OpenLinkSocket = (url, headers) => {
  const LinkSocket = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => LinkSocketLike;
  return new LinkSocket(url, { headers });
};

/**
 * Neither runtime's WebSocket exposes the status of a refused upgrade, so a
 * failed dial asks the same URL over plain HTTP, with the same headers. It
 * sets no wake flag, as the dial sets none.
 */
export const probeLinkStatus: ProbeStatus = async (url, headers) => {
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await response.body?.cancel().catch(() => {});
    return response.status;
  } catch {
    return null;
  }
};

const realTimers: LinkTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

// ── The client ──────────────────────────────────────────────────────────────

export type LinkState = 'connecting' | 'linked' | 'waiting' | 'stopped';

export interface LinkLimits {
  pingMs: number;
  deadAfterMs: number;
  idleMs: number;
  maxInFlight: number;
}

export interface ComputerLinkClientOptions {
  target: ComputerLinkOpen;
  token: string;
  tunnelId: string;
  userAgent: string;
  hello: () => ComputerHello;
  answer: (request: ComputerRequest, bytes: Uint8Array, signal: AbortSignal) => Promise<ComputerAnswer>;
  /** Checked before each request. A reason refuses it and stops the link (access turned off, grant revoked). */
  admit?: () => string | null;
  openSocket?: OpenLinkSocket;
  probeStatus?: ProbeStatus;
  timers?: LinkTimers;
  limits?: Partial<LinkLimits>;
  onState?: (state: LinkState, reason: string) => void;
  /** Ports and streams over this link. */
  channel?: LinkChannel;
}

/**
 * What rides on the link besides requests: the sandbox's ports and TCP
 * streams (`ports.ts`, `streams.ts`).
 */
export interface LinkChannel {
  /** The link is up (the hello is sent); `send` works until `down()`. */
  up(send: (kind: ComputerFrameKind, id: number, body?: Uint8Array) => boolean): void;
  /** The socket is gone (it may redial). */
  down(): void;
  /** PORTS and STREAM_* frames. */
  frame(kind: number, id: number, body: Uint8Array): void;
  /** Forwarded ports or open streams: the link is in use and never idle. */
  busy(): boolean;
}

interface Job {
  id: number;
  request: ComputerRequest;
  bytes: Uint8Array;
  controller: AbortController;
  cancelled: boolean;
  socket: LinkSocketLike;
}

export class ComputerLinkClient {
  private target: ComputerLinkOpen;
  private readonly options: ComputerLinkClientOptions;
  private readonly timers: LinkTimers;
  private readonly limits: LinkLimits;
  private socket: LinkSocketLike | null = null;
  private state: LinkState = 'waiting';
  private reason = '';
  private stopped = false;
  private attempt = 0;
  private stoppedSince: number | null = null;
  private stoppedAttempts = 0;
  private redialTimer: unknown = null;
  private ticker: unknown = null;
  private lastTick = 0;
  private lastFrameAt = 0;
  private lastNeedAt: number;
  private pingId = 0;
  private generation = 0;
  private channelIsUp = false;
  private readonly queue: Job[] = [];
  private readonly running = new Map<number, Job>();

  constructor(options: ComputerLinkClientOptions) {
    this.options = options;
    this.target = options.target;
    this.timers = options.timers ?? realTimers;
    this.limits = {
      pingMs: COMPUTER_LINK_PING_MS,
      deadAfterMs: COMPUTER_LINK_DEAD_AFTER_MS,
      idleMs: COMPUTER_LINK_IDLE_MS,
      maxInFlight: MAX_IN_FLIGHT,
      ...options.limits,
    };
    this.lastNeedAt = this.timers.now();
  }

  get current(): { state: LinkState; reason: string; target: ComputerLinkOpen } {
    return { state: this.state, reason: this.reason, target: this.target };
  }

  start(): void {
    this.dial();
  }

  /** A new `computer.link` for this session: its ticket replaces the old one, and the link dials again at once. */
  refresh(target: ComputerLinkOpen): void {
    if (this.stopped) return;
    this.target = target;
    this.lastNeedAt = this.timers.now();
    this.attempt = 0;
    this.stoppedSince = null;
    this.stoppedAttempts = 0;
    this.detach(1000, 'refreshed');
    this.dial();
  }

  /** The computer woke: a sleeping socket may be half-open and a backoff is stale. */
  wake(): void {
    if (this.stopped) return;
    this.attempt = 0;
    this.stoppedSince = null;
    this.stoppedAttempts = 0;
    this.detach(4000, 'wake');
    this.dial();
  }

  stop(reason: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.detach(1000, reason.slice(0, 120));
    this.queue.length = 0;
    this.setState('stopped', reason);
  }

  private setState(state: LinkState, reason = ''): void {
    if (this.state === state && this.reason === reason) return;
    this.state = state;
    this.reason = reason;
    try {
      this.options.onState?.(state, reason);
    } catch {}
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.options.token}`,
      [COMPUTER_LINK_TICKET_HEADER]: this.target.ticket,
      'X-Tunnel-Id': this.options.tunnelId,
      'User-Agent': this.options.userAgent,
    };
  }

  /** Forgets the current socket (its late events are ignored), its requests and every timer. */
  private detach(code: number, reason: string): void {
    this.generation++;
    if (this.redialTimer !== null) this.timers.clearTimeout(this.redialTimer);
    this.redialTimer = null;
    this.stopTicker();
    const socket = this.socket;
    this.socket = null;
    this.channelDown();
    for (const job of this.running.values()) {
      job.cancelled = true;
      job.controller.abort();
    }
    this.running.clear();
    this.queue.length = 0;
    if (socket) {
      try {
        socket.close(code, reason);
      } catch {}
    }
  }

  private dial(): void {
    if (this.stopped) return;
    if (this.idle()) {
      this.stop('idle');
      return;
    }
    this.setState('connecting');
    const url = linkDialUrl(this.target.runtimeUrl);
    const generation = ++this.generation;
    let socket: LinkSocketLike;
    try {
      socket = (this.options.openSocket ?? openLinkSocket)(url, this.headers());
    } catch {
      void this.dialFailed(generation, url);
      return;
    }
    this.socket = socket;
    try {
      socket.binaryType = 'arraybuffer';
    } catch {}
    let opened = false;
    let closed = false;
    const onClose = (event: { code?: number; reason?: string }) => {
      if (closed) return;
      closed = true;
      if (this.socket !== socket || generation !== this.generation) return;
      this.socket = null;
      this.stopTicker();
      this.channelDown();
      for (const job of this.running.values()) {
        job.cancelled = true;
        job.controller.abort();
      }
      this.running.clear();
      this.queue.length = 0;
      if (this.stopped) return;
      const code = event.code ?? 1006;
      if (code === COMPUTER_LINK_CLOSE_SUPERSEDED) return this.stop('a newer link of this session took over');
      if (code === COMPUTER_LINK_CLOSE_REFUSED) return this.stop(`the session refused the link${event.reason ? `: ${event.reason}` : ''}`);
      if (!opened) {
        void this.dialFailed(generation, url);
        return;
      }
      this.scheduleRedial();
    };

    socket.addEventListener('open', () => {
      if (this.socket !== socket || generation !== this.generation) return;
      opened = true;
      this.attempt = 0;
      this.stoppedSince = null;
      this.stoppedAttempts = 0;
      this.lastFrameAt = this.timers.now();
      this.sendFrame(socket, ComputerFrameKind.HELLO, 0, new TextEncoder().encode(JSON.stringify(this.options.hello())));
      this.setState('linked');
      this.startTicker();
      if (this.options.channel) {
        this.channelIsUp = true;
        this.options.channel.up((kind, id, body) => {
          if (this.socket !== socket || generation !== this.generation) return false;
          this.sendFrame(socket, kind, id, body);
          return true;
        });
      }
    });
    socket.addEventListener('message', (event: { data: unknown }) => {
      if (this.socket !== socket) return;
      void this.receive(socket, event.data);
    });
    socket.addEventListener('close', (event: { code?: number; reason?: string }) => onClose(event));
    socket.addEventListener('error', () => {
      this.timers.setTimeout(() => onClose({ code: 1006 }), CLOSE_STAND_IN_MS);
    });
  }

  /** The upgrade never succeeded: the status decides between redial, back off and stop. */
  private async dialFailed(generation: number, wsUrl: string): Promise<void> {
    const httpUrl = wsUrl.replace(/^ws/, 'http');
    const status = await (this.options.probeStatus ?? probeLinkStatus)(httpUrl, this.headers());
    if (this.stopped || generation !== this.generation) return;
    if (status === 401 || status === 403 || status === 404) {
      this.stop(`the session or its ticket is gone (HTTP ${status})`);
      return;
    }
    if (status === 426) {
      this.stop('this Kortix build is too old for the server: update it (HTTP 426)');
      return;
    }
    if (status === 503) {
      const now = this.timers.now();
      this.stoppedSince ??= now;
      if (now - this.stoppedSince >= STOPPED_GIVE_UP_MS) {
        this.stop('the sandbox is stopped');
        return;
      }
      this.wait(stoppedSandboxDelay(++this.stoppedAttempts));
      return;
    }
    this.scheduleRedial();
  }

  private scheduleRedial(): void {
    this.wait(redialDelay(++this.attempt));
  }

  private wait(ms: number): void {
    if (this.stopped) return;
    this.setState('waiting');
    if (this.redialTimer !== null) this.timers.clearTimeout(this.redialTimer);
    this.redialTimer = this.timers.setTimeout(() => {
      this.redialTimer = null;
      this.dial();
    }, ms);
  }

  /**
   * No request for the idle window, and nothing forwarded or streaming: a link
   * with ports or streams is in use, and its idle time starts when they end.
   */
  private idle(): boolean {
    const now = this.timers.now();
    if (this.options.channel?.busy()) {
      this.lastNeedAt = now;
      return false;
    }
    return now - this.lastNeedAt >= this.limits.idleMs;
  }

  private channelDown(): void {
    if (!this.channelIsUp) return;
    this.channelIsUp = false;
    try {
      this.options.channel?.down();
    } catch {}
  }

  private startTicker(): void {
    this.stopTicker();
    this.lastTick = this.timers.now();
    this.ticker = this.timers.setInterval(() => this.tick(), this.limits.pingMs);
  }

  private stopTicker(): void {
    if (this.ticker !== null) this.timers.clearInterval(this.ticker);
    this.ticker = null;
  }

  private tick(): void {
    const now = this.timers.now();
    const slept = now - this.lastTick > this.limits.pingMs + LINK_CLOCK_JUMP_MS;
    this.lastTick = now;
    if (slept) return this.wake();
    if (this.idle()) return this.stop('idle');
    if (now - this.lastFrameAt > this.limits.deadAfterMs) {
      this.detach(4000, 'dead');
      this.scheduleRedial();
      return;
    }
    if (this.socket) this.sendFrame(this.socket, ComputerFrameKind.PING, (this.pingId = (this.pingId + 1) >>> 0));
  }

  private sendFrame(socket: LinkSocketLike, kind: ComputerFrameKind, id: number, body?: Uint8Array): void {
    try {
      socket.send(encodeComputerFrame(kind, id, body));
    } catch {}
  }

  private async receive(socket: LinkSocketLike, data: unknown): Promise<void> {
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (typeof Blob !== 'undefined' && data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
    else return; // Text frames are not part of the link.
    if (this.socket !== socket) return;
    this.lastFrameAt = this.timers.now();
    const frame = decodeComputerFrame(bytes);
    if (!frame) {
      this.detach(1009, 'bad frame');
      this.scheduleRedial();
      return;
    }
    switch (frame.kind) {
      case ComputerFrameKind.PING:
        this.sendFrame(socket, ComputerFrameKind.PONG, frame.id);
        return;
      case ComputerFrameKind.REQUEST:
        this.lastNeedAt = this.timers.now();
        this.enqueue(socket, frame.id, frame.body);
        return;
      case ComputerFrameKind.CANCEL:
        this.cancel(frame.id);
        return;
      case ComputerFrameKind.PONG:
        return; // Liveness only.
      default:
        this.options.channel?.frame(frame.kind, frame.id, frame.body);
        return;
    }
  }

  private enqueue(socket: LinkSocketLike, id: number, body: Uint8Array): void {
    const message = decodeComputerMessage(body);
    const request = message ? parseComputerRequest(message.json) : null;
    if (!message || !request) {
      this.respond(socket, id, { response: { ok: false, error: { code: 'EINVAL', message: 'malformed request' } } });
      return;
    }
    const refusal = this.options.admit?.() ?? null;
    if (refusal) {
      this.respond(socket, id, { response: { ok: false, error: { code: 'EACCES', message: refusal, refused: true } } });
      this.stop(refusal);
      return;
    }
    if (this.running.has(id) || this.queue.some((job) => job.id === id)) return;
    if (this.queue.length >= MAX_QUEUED) {
      this.respond(socket, id, { response: { ok: false, error: { code: 'EBUSY', message: 'too many requests at once' } } });
      return;
    }
    this.queue.push({ id, request, bytes: new Uint8Array(message.bytes), controller: new AbortController(), cancelled: false, socket });
    this.pump();
  }

  private cancel(id: number): void {
    const queued = this.queue.findIndex((job) => job.id === id);
    if (queued !== -1) {
      this.queue.splice(queued, 1);
      return;
    }
    const job = this.running.get(id);
    if (!job) return;
    job.cancelled = true;
    job.controller.abort();
  }

  private pump(): void {
    while (this.running.size < this.limits.maxInFlight && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.running.set(job.id, job);
      void this.options
        .answer(job.request, job.bytes, job.controller.signal)
        .catch((error): ComputerAnswer => ({
          response: { ok: false, error: { code: 'EIO', message: error instanceof Error ? error.message : String(error) } },
        }))
        .then((answer) => {
          if (this.running.get(job.id) === job) this.running.delete(job.id);
          if (!job.cancelled && job.socket === this.socket) this.respond(job.socket, job.id, answer, job.request.op);
          this.pump();
        });
    }
  }

  private respond(socket: LinkSocketLike, id: number, answer: ComputerAnswer, op?: ComputerRequest['op']): void {
    let body = encodeComputerMessage(answer.response, answer.bytes);
    const limit = op === 'clipboard.read' ? MAX_CLIPBOARD_FRAME : COMPUTER_LINK_MAX_FRAME;
    if (5 + body.byteLength > limit) {
      const response: ComputerResponse = {
        ok: false,
        error: { code: 'EFBIG', message: `the answer is ${body.byteLength} bytes; the link carries at most ${limit} in one frame` },
      };
      body = encodeComputerMessage(response);
    }
    this.sendFrame(socket, ComputerFrameKind.RESPONSE, id, body);
  }
}
