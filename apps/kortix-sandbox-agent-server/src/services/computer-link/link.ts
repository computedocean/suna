/**
 * The link to the person's computer, sandbox side: the socket the computer
 * agent dials (`/kortix/link` with the ticket in `X-Kortix-Daemon-Ticket`,
 * through the API's sandbox proxy; never in the URL, CASA ADA 2.1.1) and
 * the `ComputerFs` the `/computer` mount and `kortixd local` call through it.
 *
 * - The dial needs the signed user context and the daemon's current ticket
 *   (the newest or the one before it, `requester.ts`). Anything else is
 *   refused before the upgrade.
 * - One link per daemon. A new valid dial replaces the old one, which closes
 *   with `COMPUTER_LINK_CLOSE_SUPERSEDED`.
 * - The first frame is HELLO, within `helloTimeoutMs`. Frames are binary
 *   (`@kortix/api-contract/computer-link`); a text or malformed frame closes
 *   the link with `COMPUTER_LINK_CLOSE_REFUSED`.
 * - Requests carry increasing u32 ids, at most `MAX_IN_FLIGHT` at once (the
 *   rest queue). A request that times out is cancelled (CANCEL) and fails with
 *   `ETIMEDOUT`. A link with no frame for `deadAfterMs` is closed, and every
 *   request on it fails with `EIO`.
 */
import type { ServerWebSocket } from 'bun'
import {
  COMPUTER_LINK_CLOSE_REFUSED,
  COMPUTER_LINK_CLOSE_SUPERSEDED,
  COMPUTER_LINK_DEAD_AFTER_MS,
  COMPUTER_LINK_MAX_CLIPBOARD_IMAGE,
  COMPUTER_LINK_MAX_FRAME,
  COMPUTER_LINK_MAX_IO,
  COMPUTER_LINK_PING_MS,
  COMPUTER_LINK_TICKET_HEADER,
  COMPUTER_LINK_UNAVAILABLE,
  ComputerFrameKind,
  computerRequestTimeoutMs,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
  parseComputerHello,
  parseComputerResponse,
  type ComputerDirEntry,
  type ComputerFileType,
  type ComputerFrame,
  type ComputerHello,
  type ComputerLinkUnavailable,
  type ComputerOp,
  type ComputerRequest,
  type ComputerResults,
  type ComputerStat,
} from '@kortix/api-contract/computer-link'
import { KORTIX_USER_CONTEXT_HEADER, verifyKortixUserContext } from '@/lib/kortix-api/kortix-user-context'
import { logger } from '@/lib/log/logger'
import { ComputerFsError, type ComputerFs } from './computer-fs'
import {
  createComputerLinkRequester,
  type ComputerLinkRequester,
  type RequesterConfig,
  type Unavailable,
} from './requester'

/** The most requests on the link at once. More wait in a queue. */
export const MAX_IN_FLIGHT = 64
/** The computer sends HELLO within this long after the dial, or the link closes. */
export const HELLO_TIMEOUT_MS = 10_000
/** The largest frame the daemon accepts: a clipboard image response. */
export const MAX_LINK_PAYLOAD = COMPUTER_LINK_MAX_CLIPBOARD_IMAGE + (COMPUTER_LINK_MAX_FRAME - COMPUTER_LINK_MAX_IO)

const FRAME_HEADER = 5
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export interface ComputerLinkWsData {
  computerLink: true
}

export function isComputerLinkWsData(data: unknown): data is ComputerLinkWsData {
  return typeof data === 'object' && data !== null && (data as ComputerLinkWsData).computerLink === true
}

export interface ComputerLinkOptions {
  /** How often the daemon pings the computer. */
  pingMs?: number
  /** A link with no frame for this long is dead. */
  deadAfterMs?: number
  /** How long the daemon waits for the HELLO frame. */
  helloTimeoutMs?: number
  /** One wait for every request, in place of `computerRequestTimeoutMs` per op. */
  requestTimeoutMs?: number
}

/** One request's answer: the result and the bytes after the JSON. */
export interface ComputerAnswer<O extends ComputerOp> {
  result: ComputerResults[O]
  bytes: Uint8Array
}

export interface ComputerLink extends ComputerFs {
  /** A computer is linked now (its HELLO arrived). */
  linked(): boolean
  /** When the current link opened, or null. */
  since(): Date | null
  /** Any request, for the clipboard, `open` and `notify`. */
  call<O extends ComputerOp>(request: Extract<ComputerRequest, { op: O }>, bytes?: Uint8Array): Promise<ComputerAnswer<O>>
  /** Why there is no computer: the last answer that was not a link. */
  unavailable(): Unavailable | null
  /** The computer as the API last named it (the name the person gave it), or null. */
  namedComputer(): { name: string; os: string } | null
  /** The newest config: the API URL and the sandbox token (a warm restore replaces both). */
  setConfig(config: RequesterConfig): void
  /** Check a dial before the WebSocket upgrade: the signed user context and the ticket. */
  prepareUpgrade(req: Request): { ok: true } | { ok: false; response: Response }
  socket: {
    open(ws: ServerWebSocket<ComputerLinkWsData>): void
    message(ws: ServerWebSocket<ComputerLinkWsData>, message: string | Buffer): void
    close(ws: ServerWebSocket<ComputerLinkWsData>, code: number, reason: string): void
  }
  /** Send a frame on the current link. False when no computer is linked. */
  send(kind: ComputerFrameKind, id: number, body?: Uint8Array): boolean
  /** Bytes queued on the link's socket and not yet sent. */
  buffered(): number
  /** Stream frames (STREAM_*) and FORWARDED from the computer. */
  onFrame(listener: (frame: ComputerFrame) => void): () => void
  /** The link closed, for any reason. */
  onDown(listener: () => void): () => void
  /** Close the link and stop asking for one. */
  stop(): void
}

interface Pending {
  op: ComputerOp
  resolve: (answer: { result: Record<string, unknown>; bytes: Uint8Array }) => void
  reject: (err: ComputerFsError) => void
  timer: ReturnType<typeof setTimeout> | null
}

interface Queued extends Pending {
  json: ComputerRequest
  bytes: Uint8Array
}

interface Connection {
  ws: ServerWebSocket<ComputerLinkWsData>
  hello: ComputerHello | null
  since: number
  lastFrameAt: number
  pingN: number
  pinger: ReturnType<typeof setInterval> | null
  helloTimer: ReturnType<typeof setTimeout> | null
  ended: boolean
}

function json(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status })
}

function malformed(op: string): ComputerFsError {
  return new ComputerFsError('EIO', `the computer answered ${op} with a malformed result`)
}

const FILE_TYPES: readonly ComputerFileType[] = ['file', 'dir', 'symlink', 'other']
const STAT_NUMBERS = ['size', 'mode', 'mtimeMs', 'atimeMs', 'ctimeMs', 'ino', 'nlink'] as const

function asStat(value: unknown, op: string): ComputerStat {
  const r = value as Record<string, unknown> | null
  if (!r || typeof r !== 'object' || !FILE_TYPES.includes(r.type as ComputerFileType)) throw malformed(op)
  for (const key of STAT_NUMBERS) if (typeof r[key] !== 'number') throw malformed(op)
  return {
    type: r.type as ComputerFileType,
    size: r.size as number,
    mode: r.mode as number,
    mtimeMs: r.mtimeMs as number,
    atimeMs: r.atimeMs as number,
    ctimeMs: r.ctimeMs as number,
    ino: r.ino as number,
    nlink: r.nlink as number,
  }
}

/** Checks the result fields each op promises, so a bad computer cannot hand the mount garbage. */
function checkResult(op: ComputerOp, result: Record<string, unknown>): void {
  switch (op) {
    case 'fs.lstat':
    case 'fs.create':
    case 'fs.truncate':
    case 'fs.utimes':
    case 'fs.mkdir':
      asStat(result, op)
      return
    case 'fs.readdir':
      if (!Array.isArray(result.entries)) throw malformed(op)
      for (const entry of result.entries) {
        asStat(entry, op)
        if (typeof (entry as { name?: unknown }).name !== 'string') throw malformed(op)
      }
      return
    case 'fs.readlink':
      if (typeof result.target !== 'string') throw malformed(op)
      return
    case 'fs.pread':
      if (typeof result.size !== 'number' || typeof result.mtimeMs !== 'number') throw malformed(op)
      return
    case 'fs.pwrite':
      if (typeof result.written !== 'number') throw malformed(op)
      return
    case 'clipboard.targets':
      if (!Array.isArray(result.targets) || !result.targets.every((t) => typeof t === 'string')) throw malformed(op)
      return
    case 'clipboard.read':
      if (result.text !== undefined && typeof result.text !== 'string') throw malformed(op)
      return
    default:
      return
  }
}

export function createComputerLink(initial: RequesterConfig, opts: ComputerLinkOptions = {}): ComputerLink {
  const pingMs = opts.pingMs ?? COMPUTER_LINK_PING_MS
  const deadAfterMs = opts.deadAfterMs ?? COMPUTER_LINK_DEAD_AFTER_MS
  const helloTimeoutMs = opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS
  const timeoutFor = (op: ComputerOp) => opts.requestTimeoutMs ?? computerRequestTimeoutMs(op)

  let config: RequesterConfig = { apiUrl: initial.apiUrl, sandboxToken: initial.sandboxToken }
  const requester: ComputerLinkRequester = createComputerLinkRequester(() => config)

  let current: Connection | null = null
  let lastHello: ComputerHello | null = null
  let nextId = 1
  const inFlight = new Map<number, Pending>()
  const queue: Queued[] = []
  const helloListeners = new Set<(hello: ComputerHello) => void>()
  const frameListeners = new Set<(frame: ComputerFrame) => void>()
  const downListeners = new Set<() => void>()
  const readyWaiters = new Set<(ok: boolean) => void>()

  const isLinked = () => current !== null && current.hello !== null && !current.ended

  function takeId(): number {
    for (;;) {
      const id = nextId
      nextId = nextId >= 0xffffffff ? 1 : nextId + 1
      if (!inFlight.has(id)) return id
    }
  }

  function send(conn: Connection, kind: ComputerFrameKind, id: number, body?: Uint8Array): void {
    try {
      conn.ws.sendBinary(encodeComputerFrame(kind, id, body))
    } catch {}
  }

  function pump(): void {
    const conn = current
    if (!conn || !conn.hello) return
    while (inFlight.size < MAX_IN_FLIGHT && queue.length > 0) {
      const item = queue.shift()!
      const id = takeId()
      const pending: Pending = { op: item.op, resolve: item.resolve, reject: item.reject, timer: null }
      pending.timer = setTimeout(() => {
        if (inFlight.get(id) !== pending) return
        inFlight.delete(id)
        if (current === conn) send(conn, ComputerFrameKind.CANCEL, id)
        pending.reject(new ComputerFsError('ETIMEDOUT', `the computer did not answer ${item.op} in ${timeoutFor(item.op) / 1000} s`))
        pump()
      }, timeoutFor(item.op))
      inFlight.set(id, pending)
      send(conn, ComputerFrameKind.REQUEST, id, encodeComputerMessage(item.json, item.bytes))
    }
  }

  function failAll(message: string): void {
    const err = new ComputerFsError('EIO', message)
    for (const pending of inFlight.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(err)
    }
    inFlight.clear()
    for (const item of queue.splice(0)) item.reject(err)
  }

  function settleWaiters(ok: boolean): void {
    for (const settle of [...readyWaiters]) settle(ok)
  }

  /** The connection is over: once, whichever of close, death, refusal or replacement comes first. */
  function end(conn: Connection, reason: string): void {
    if (conn.ended) return
    conn.ended = true
    if (conn.pinger) clearInterval(conn.pinger)
    if (conn.helloTimer) clearTimeout(conn.helloTimer)
    conn.pinger = null
    conn.helloTimer = null
    if (current === conn) {
      current = null
      failAll(`the link to the computer closed: ${reason}`)
    }
    if (conn.hello) {
      for (const listener of [...downListeners]) {
        try {
          listener()
        } catch (err) {
          logger.warn('[computer-link] link-down listener failed', { err: (err as Error).message })
        }
      }
    }
    if (conn.hello) {
      logger.info('[computer-link] link closed', { computer: conn.hello.hostname, reason, openMs: Date.now() - conn.since })
    } else {
      logger.info('[computer-link] dial ended before hello', { reason })
    }
  }

  function refuse(conn: Connection, reason: string): void {
    try {
      conn.ws.close(COMPUTER_LINK_CLOSE_REFUSED, reason)
    } catch {}
    end(conn, `refused: ${reason}`)
  }

  function decodeFrame(data: Uint8Array): ComputerFrame | null {
    if (data.byteLength <= COMPUTER_LINK_MAX_FRAME) return decodeComputerFrame(data)
    // A clipboard image is larger than a file frame: it is accepted only as
    // the answer to a clipboard read that is waiting for it.
    if (data.byteLength > MAX_LINK_PAYLOAD || data[0] !== ComputerFrameKind.RESPONSE) return null
    const id = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1, false)
    if (inFlight.get(id)?.op !== 'clipboard.read') return null
    return { kind: ComputerFrameKind.RESPONSE, id, body: data.subarray(FRAME_HEADER) }
  }

  function onHelloFrame(conn: Connection, body: Uint8Array): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(textDecoder.decode(body))
    } catch {
      return refuse(conn, 'malformed hello')
    }
    const hello = parseComputerHello(parsed)
    if (!hello) return refuse(conn, 'unsupported hello')
    const first = conn.hello === null
    conn.hello = hello
    lastHello = hello
    if (first) {
      if (conn.helloTimer) clearTimeout(conn.helloTimer)
      conn.helloTimer = null
      conn.since = Date.now()
      requester.linked()
      logger.info('[computer-link] link opened', {
        computer: hello.hostname,
        os: hello.os,
        agentVersion: hello.agentVersion,
        readOnly: hello.readOnly,
      })
      settleWaiters(true)
      pump()
    }
    for (const listener of [...helloListeners]) {
      try {
        listener(hello)
      } catch (err) {
        logger.warn('[computer-link] hello listener failed', { err: (err as Error).message })
      }
    }
  }

  function onResponse(conn: Connection, id: number, body: Uint8Array): void {
    const pending = inFlight.get(id)
    // A response after its timeout (cancelled) or for an unknown id: nothing waits for it.
    if (!pending) return
    const message = decodeComputerMessage(body)
    const response = message ? parseComputerResponse(message.json) : null
    if (!message || !response) return refuse(conn, 'malformed response')
    inFlight.delete(id)
    if (pending.timer) clearTimeout(pending.timer)
    if (response.ok) {
      try {
        checkResult(pending.op, response.result)
        // The bytes view a buffer Bun reuses for the next message: copy them.
        pending.resolve({ result: response.result, bytes: new Uint8Array(message.bytes) })
      } catch (err) {
        pending.reject(err as ComputerFsError)
      }
    } else {
      pending.reject(new ComputerFsError(response.error.code, response.error.message, response.error.refused === true))
    }
    pump()
  }

  function call<O extends ComputerOp>(request: Extract<ComputerRequest, { op: O }>, bytes: Uint8Array = new Uint8Array(0)): Promise<ComputerAnswer<O>> {
    if (!isLinked()) return Promise.reject(new ComputerFsError('EIO', 'no computer is linked'))
    return new Promise((resolve, reject) => {
      queue.push({
        op: request.op,
        json: request,
        bytes,
        resolve: (answer) => resolve(answer as unknown as ComputerAnswer<O>),
        reject,
        timer: null,
      })
      pump()
    })
  }

  async function ready(waitMs: number): Promise<boolean> {
    if (isLinked()) return true
    if (requester.blocked()) return false
    requester.request()
    if (isLinked()) return true
    if (!requester.inFlight()) return false
    if (waitMs <= 0) return false
    return new Promise<boolean>((resolve) => {
      const settle = (ok: boolean) => {
        clearTimeout(timer)
        readyWaiters.delete(settle)
        unsubscribe()
        resolve(ok)
      }
      const timer = setTimeout(() => settle(isLinked()), waitMs)
      const unsubscribe = requester.onUnavailable(() => settle(false))
      readyWaiters.add(settle)
    })
  }

  const link: ComputerLink = {
    ready,
    hello: () => lastHello,
    linked: isLinked,
    since: () => (isLinked() && current ? new Date(current.since) : null),
    call,
    unavailable: () => (isLinked() ? null : requester.lastUnavailable()),
    namedComputer: () => requester.lastComputer(),
    setConfig(next) {
      config = { apiUrl: next.apiUrl, sandboxToken: next.sandboxToken }
    },

    async lstat(path) {
      return asStat((await call({ op: 'fs.lstat', path })).result, 'fs.lstat')
    },
    async readdir(path) {
      return (await call({ op: 'fs.readdir', path })).result.entries as ComputerDirEntry[]
    },
    async readlink(path) {
      return (await call({ op: 'fs.readlink', path })).result.target
    },
    async pread(path, offset, length) {
      if (length > COMPUTER_LINK_MAX_IO) throw new ComputerFsError('EINVAL', `a read is at most ${COMPUTER_LINK_MAX_IO} bytes`)
      const { result, bytes } = await call({ op: 'fs.pread', path, offset, length })
      return { bytes, size: result.size, mtimeMs: result.mtimeMs }
    },
    async pwrite(path, offset, bytes) {
      if (bytes.byteLength > COMPUTER_LINK_MAX_IO) throw new ComputerFsError('EINVAL', `a write is at most ${COMPUTER_LINK_MAX_IO} bytes`)
      return (await call({ op: 'fs.pwrite', path, offset }, bytes)).result.written
    },
    async create(path, mode, exclusive) {
      return asStat((await call({ op: 'fs.create', path, mode, exclusive })).result, 'fs.create')
    },
    async truncate(path, size) {
      return asStat((await call({ op: 'fs.truncate', path, size })).result, 'fs.truncate')
    },
    async utimes(path, atimeMs, mtimeMs) {
      return asStat((await call({ op: 'fs.utimes', path, atimeMs, mtimeMs })).result, 'fs.utimes')
    },
    async mkdir(path, mode) {
      return asStat((await call({ op: 'fs.mkdir', path, mode })).result, 'fs.mkdir')
    },
    async unlink(path) {
      await call({ op: 'fs.unlink', path })
    },
    async rmdir(path) {
      await call({ op: 'fs.rmdir', path })
    },
    async rename(from, to) {
      await call({ op: 'fs.rename', from, to })
    },
    send(kind, id, body) {
      const conn = current
      if (!conn || !conn.hello || conn.ended) return false
      send(conn, kind, id, body)
      return true
    },
    buffered() {
      const conn = current
      return conn && !conn.ended ? conn.ws.getBufferedAmount() : 0
    },
    onFrame(listener) {
      frameListeners.add(listener)
      return () => {
        frameListeners.delete(listener)
      }
    },
    onDown(listener) {
      downListeners.add(listener)
      return () => {
        downListeners.delete(listener)
      }
    },
    onHello(listener) {
      helloListeners.add(listener)
      return () => {
        helloListeners.delete(listener)
      }
    },

    prepareUpgrade(req) {
      if (!config.sandboxToken) return { ok: false, response: json(503, { error: 'daemon not configured', detail: 'KORTIX_TOKEN unset' }) }
      // Both credentials ride headers only, never the URL (CASA ADA 2.1.1).
      const auth = verifyKortixUserContext(req.headers.get(KORTIX_USER_CONTEXT_HEADER), config.sandboxToken)
      if (!auth.ok) return { ok: false, response: json(401, { error: 'unauthorized', reason: auth.reason }) }
      const ticket = req.headers.get(COMPUTER_LINK_TICKET_HEADER) ?? ''
      if (!ticket || !requester.acceptsTicket(ticket)) {
        return { ok: false, response: json(403, { error: 'invalid or expired computer ticket', code: 'computer_bad_ticket' }) }
      }
      return { ok: true }
    },

    socket: {
      open(ws) {
        const now = Date.now()
        const conn: Connection = { ws, hello: null, since: now, lastFrameAt: now, pingN: 0, pinger: null, helloTimer: null, ended: false }
        const old = current
        current = conn
        if (old) {
          try {
            old.ws.close(COMPUTER_LINK_CLOSE_SUPERSEDED, 'superseded')
          } catch {}
          // The old link's requests fail now; the new one has not said hello.
          failAll('the link to the computer closed: superseded')
          end(old, 'superseded')
        }
        conn.helloTimer = setTimeout(() => refuse(conn, 'no hello'), helloTimeoutMs)
        conn.pinger = setInterval(() => {
          if (conn.ended) return
          if (Date.now() - conn.lastFrameAt > deadAfterMs) {
            try {
              conn.ws.close(1001, 'dead link')
            } catch {}
            end(conn, 'dead: no frame')
            return
          }
          conn.pingN = conn.pingN >= 0xffffffff ? 0 : conn.pingN + 1
          send(conn, ComputerFrameKind.PING, conn.pingN)
        }, pingMs)
      },
      message(ws, message) {
        const conn = current
        if (!conn || conn.ws !== ws || conn.ended) return
        if (typeof message === 'string') return refuse(conn, 'text frame')
        conn.lastFrameAt = Date.now()
        const frame = decodeFrame(message)
        if (!frame) return refuse(conn, 'invalid frame')
        if (frame.kind === ComputerFrameKind.HELLO) return onHelloFrame(conn, frame.body)
        if (!conn.hello) return refuse(conn, 'first frame is not hello')
        switch (frame.kind) {
          case ComputerFrameKind.RESPONSE:
            return onResponse(conn, frame.id, frame.body)
          case ComputerFrameKind.PING:
            return send(conn, ComputerFrameKind.PONG, frame.id)
          case ComputerFrameKind.PONG:
            return
          case ComputerFrameKind.STREAM_OPEN:
          case ComputerFrameKind.STREAM_DATA:
          case ComputerFrameKind.STREAM_END:
          case ComputerFrameKind.STREAM_RESET:
          case ComputerFrameKind.STREAM_WINDOW:
          case ComputerFrameKind.FORWARDED:
            // The body views a buffer Bun reuses for the next message.
            for (const listener of [...frameListeners]) listener({ kind: frame.kind, id: frame.id, body: new Uint8Array(frame.body) })
            return
          default:
            return refuse(conn, 'unexpected frame kind')
        }
      },
      close(ws, code, reason) {
        const conn = current
        if (!conn || conn.ws !== ws) return
        end(conn, reason ? `${code} ${reason}` : String(code))
      },
    },

    stop() {
      requester.stop()
      const conn = current
      if (conn) {
        try {
          conn.ws.close(1001, 'daemon stopping')
        } catch {}
        end(conn, 'daemon stopping')
      }
      settleWaiters(false)
    },
  }
  return link
}

/** The API's reasons, the only ones `ComputerLinkStatus.unavailable` carries. */
export function isApiReason(reason: string): reason is ComputerLinkUnavailable {
  return (COMPUTER_LINK_UNAVAILABLE as readonly string[]).includes(reason)
}
