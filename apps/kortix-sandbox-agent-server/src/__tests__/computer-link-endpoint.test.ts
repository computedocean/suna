import { unavailableBackoffMs } from '@/services/computer-link/requester'
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import {
  COMPUTER_LINK_CLOSE_REFUSED,
  COMPUTER_LINK_CLOSE_SUPERSEDED,
  COMPUTER_LINK_MAX_FRAME,
  COMPUTER_LINK_PATH,
  COMPUTER_LINK_TICKET,
  COMPUTER_LINK_TICKET_HEADER,
  COMPUTER_STATUS_PATH,
  COMPUTER_STREAM_WINDOW,
  ComputerFrameKind,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
  parseComputerRequest,
  type ComputerHello,
  type ComputerLinkStatus,
  type ComputerRequest,
  type ComputerStat,
} from '@kortix/api-contract/computer-link'
import { KORTIX_USER_CONTEXT_HEADER } from '@/lib/kortix-api/kortix-user-context'
import { startProxy, type ProxyServer } from '@/app/server'
import { ComputerFsError } from '@/services/computer-link/computer-fs'
import { createComputerLinkService, type ComputerLinkService } from '@/services/computer-link/service'
import { TEST_SANDBOX_TOKEN, fakeHarness, signTestUserContext, testConfig } from './helpers/daemon-test-app'

// The `/computer` mount needs root and FUSE, and mapping paths writes `/Users`
// on the host: the daemon start runs against this stand-in, in the
// production shape (`mount.ts`).
const mountCalls: Array<{ mountPoint: string; uid: number; gid: number }> = []
const mapCalls: Array<{ paths: string[]; mountPoint: string }> = []
let mountAnswer: 'mounted' | 'failed' = 'mounted'
mock.module('@/services/computer-link/mount', () => ({
  mountComputer: async (_fs: unknown, opts: { mountPoint: string; uid: number; gid: number }) => {
    mountCalls.push(opts)
    return mountAnswer === 'mounted' ? { stop: async () => {} } : { failed: 'fuse: /dev/fuse is not available' }
  },
  mapComputerPaths: async (paths: string[], mountPoint: string) => {
    mapCalls.push({ paths, mountPoint })
    return { mapped: paths, skipped: [] }
  },
}))

const HELLO: ComputerHello = {
  v: 1,
  os: 'macos',
  hostname: 'test-mac',
  user: 'ada',
  home: '/Users/ada',
  mapPaths: ['/Users', '/var/folders', '/private/var/folders'],
  readOnly: false,
  clipboard: true,
  open: true,
  notify: true,
  agentVersion: '1.0.0',
}

const STAT: ComputerStat = { type: 'file', size: 5, mode: 0o644, mtimeMs: 1000, atimeMs: 1000, ctimeMs: 1000, ino: 7, nlink: 1 }

const userContext = () =>
  signTestUserContext({ userId: 'user_1', sandboxId: 'sandbox_1', sandboxRole: 'owner' }, TEST_SANDBOX_TOKEN)

type Answer = { ok: true; result: Record<string, unknown>; bytes?: Uint8Array } | { ok: false; error: { code: string; message: string; refused?: boolean } }

/** The person's computer agent: dials the link and answers requests. */
class FakeComputer {
  readonly ws: WebSocket
  readonly requests: Array<{ id: number; request: ComputerRequest; bytes: Uint8Array }> = []
  readonly cancels: number[] = []
  readonly pings: number[] = []
  readonly opened: Promise<void>
  readonly closed: Promise<{ code: number; reason: string }>
  answer: ((request: ComputerRequest, bytes: Uint8Array) => Answer | null) | null = null
  pong = true
  /** PORTS, STREAM_* and FORWARDED frames from the daemon, in order. */
  readonly frames: Array<{ kind: number; id: number; body: Uint8Array }> = []
  /** Per stream: the bytes the daemon sent and the credit this computer granted it. */
  readonly streams = new Map<number, { data: Uint8Array[]; received: number; credit: number; ended: boolean; reset: unknown; grantsFromDaemon: number }>()
  /** Answer a stream the daemon opens (an even id) by sending its bytes back. */
  echoStreams = false

  constructor(port: number, ticket: string, ctx: string | null = userContext()) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}${COMPUTER_LINK_PATH}`, {
      headers: { [COMPUTER_LINK_TICKET_HEADER]: ticket, ...(ctx ? { [KORTIX_USER_CONTEXT_HEADER]: ctx } : {}) },
    } as unknown as string[])
    this.ws.binaryType = 'arraybuffer'
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve()
      this.ws.onerror = () => reject(new Error('dial failed'))
    })
    this.closed = new Promise((resolve) => {
      this.ws.onclose = (event) => resolve({ code: event.code, reason: event.reason })
    })
    this.ws.onmessage = (event) => {
      const frame = decodeComputerFrame(new Uint8Array(event.data as ArrayBuffer))
      if (!frame) throw new Error('the daemon sent a malformed frame')
      if (frame.kind === ComputerFrameKind.PING) {
        this.pings.push(frame.id)
        if (this.pong) this.ws.send(encodeComputerFrame(ComputerFrameKind.PONG, frame.id))
      } else if (frame.kind === ComputerFrameKind.CANCEL) {
        this.cancels.push(frame.id)
      } else if (frame.kind === ComputerFrameKind.REQUEST) {
        const message = decodeComputerMessage(frame.body)!
        const request = parseComputerRequest(message.json)!
        const bytes = new Uint8Array(message.bytes)
        this.requests.push({ id: frame.id, request, bytes })
        const answer = this.answer?.(request, bytes)
        if (answer) this.respond(frame.id, answer)
      } else {
        const body = new Uint8Array(frame.body)
        this.frames.push({ kind: frame.kind, id: frame.id, body })
        const stream = this.stream(frame.id)
        if (frame.kind === ComputerFrameKind.STREAM_DATA) {
          stream.data.push(body)
          stream.received += body.byteLength
          // The daemon must never send past the credit this computer granted.
          if (stream.received > stream.credit) throw new Error(`stream ${frame.id}: ${stream.received} bytes past a credit of ${stream.credit}`)
          if (this.echoStreams && frame.id % 2 === 0) {
            this.send(ComputerFrameKind.STREAM_DATA, frame.id, body)
            this.send(ComputerFrameKind.STREAM_WINDOW, frame.id, u32(body.byteLength))
          }
        } else if (frame.kind === ComputerFrameKind.STREAM_END) {
          stream.ended = true
          if (this.echoStreams && frame.id % 2 === 0) this.send(ComputerFrameKind.STREAM_END, frame.id)
        } else if (frame.kind === ComputerFrameKind.STREAM_RESET) {
          stream.reset = JSON.parse(new TextDecoder().decode(body))
        } else if (frame.kind === ComputerFrameKind.STREAM_WINDOW) {
          stream.grantsFromDaemon += new DataView(body.buffer, body.byteOffset, 4).getUint32(0, false)
        }
      }
    }
  }

  stream(id: number) {
    let stream = this.streams.get(id)
    if (!stream) {
      stream = { data: [], received: 0, credit: COMPUTER_STREAM_WINDOW, ended: false, reset: null, grantsFromDaemon: 0 }
      this.streams.set(id, stream)
    }
    return stream
  }

  send(kind: number, id: number, body?: Uint8Array): void {
    this.ws.send(encodeComputerFrame(kind as ComputerFrameKind, id, body))
  }

  /** Grant the daemon more credit on a stream. */
  grant(id: number, n: number): void {
    this.stream(id).credit += n
    this.send(ComputerFrameKind.STREAM_WINDOW, id, u32(n))
  }

  /** The last PORTS list. */
  ports(): Array<{ port: number; name?: string; cmd?: string }> {
    const last = this.frames.filter((f) => f.kind === ComputerFrameKind.PORTS).at(-1)
    return last ? (JSON.parse(new TextDecoder().decode(last.body)) as { ports: Array<{ port: number; name?: string; cmd?: string }> }).ports : []
  }

  respond(id: number, answer: Answer): void {
    const json = answer.ok ? { ok: true, result: answer.result } : { ok: false, error: answer.error }
    const bytes = answer.ok ? answer.bytes : undefined
    this.ws.send(encodeComputerFrame(ComputerFrameKind.RESPONSE, id, encodeComputerMessage(json, bytes)))
  }

  hello(over: Partial<ComputerHello> = {}): void {
    this.ws.send(encodeComputerFrame(ComputerFrameKind.HELLO, 0, new TextEncoder().encode(JSON.stringify({ ...HELLO, ...over }))))
  }
}

function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n, false)
  return out
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

async function until(check: () => boolean, ms = 3000, what = 'the condition'): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

/** A TCP echo server in another process (the daemon never offers its own pid's ports), on a dev port. */
async function echoServer(): Promise<{ port: number; stop(): Promise<void> }> {
  const script = `
    const net = require('node:net')
    const port = Number(process.argv.at(-1))
    const server = net.createServer({ allowHalfOpen: true }, (c) => c.pipe(c))
    server.on('error', () => { console.log('busy'); process.exit(1) })
    server.listen(port, '127.0.0.1', () => console.log('ready'))
  `
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = 3000 + Math.floor(Math.random() * 6900)
    const proc = Bun.spawn([process.execPath, '-e', script, String(port)], { stdout: 'pipe', stderr: 'ignore' })
    const reader = proc.stdout.getReader()
    const { value } = await reader.read()
    reader.releaseLock()
    if (new TextDecoder().decode(value).includes('ready')) {
      return {
        port,
        async stop() {
          proc.kill()
          await proc.exited
        },
      }
    }
    await proc.exited
  }
  throw new Error('no free dev port for the echo server')
}

/** The Kortix API's `POST /v1/computer/link`. */
let api: ReturnType<typeof Bun.serve>
let posts: Array<{ ticket: string; authorization: string | null; userAgent: string | null }>
let apiAnswer: (ticket: string) => Response
let daemon: ProxyServer
let service: ComputerLinkService
let started: { stop(): Promise<void>; started: Promise<void> } | null

function startDaemon(opts: Parameters<typeof createComputerLinkService>[1] = {}): void {
  const cfg = testConfig({ servicePort: 0, workspace: '/tmp', apiUrl: `http://127.0.0.1:${api.port}/v1` })
  // Other processes on a test host open ports too: unless a test watches for
  // new listeners, the unlinked watcher reads only once (its baseline).
  service = createComputerLinkService(cfg, { helloTimeoutMs: 400, requestTimeoutMs: 400, portPollUnlinkedMs: 60_000, ...opts })
  daemon = startProxy(cfg, fakeHarness(), Date.now(), { timeline: [] }, undefined, null, service)
}

const savedStateDir = process.env.KORTIX_RUNTIME_STATE_DIR
let stateDir: string

beforeEach(() => {
  // The daemon start writes the shims and the `kortixd local` socket here.
  stateDir = mkdtempSync(join(tmpdir(), 'kortixd-link-'))
  process.env.KORTIX_RUNTIME_STATE_DIR = stateDir
  posts = []
  started = null
  mountCalls.length = 0
  mapCalls.length = 0
  mountAnswer = 'mounted'
  apiAnswer = () => Response.json({ status: 'unavailable', reason: 'computer_offline', message: 'Your computer is offline.' })
  api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      if (req.method !== 'POST' || url.pathname !== '/v1/computer/link') return new Response('not found', { status: 404 })
      const body = (await req.json()) as { ticket: string }
      posts.push({ ticket: body.ticket, authorization: req.headers.get('authorization'), userAgent: req.headers.get('user-agent') })
      return apiAnswer(body.ticket)
    },
  })
})

afterEach(async () => {
  await started?.stop()
  service.stop()
  await daemon.stop()
  api.stop(true)
  if (savedStateDir === undefined) delete process.env.KORTIX_RUNTIME_STATE_DIR
  else process.env.KORTIX_RUNTIME_STATE_DIR = savedStateDir
  rmSync(stateDir, { recursive: true, force: true })
})

/** The real flow: the API is asked, it tells the computer, the computer dials with the ticket and says hello. */
async function linkComputer(over: Partial<ComputerHello> = {}, name = 'test-mac'): Promise<FakeComputer> {
  let dialed: FakeComputer | null = null
  apiAnswer = (ticket) => {
    dialed = new FakeComputer(daemon.port, ticket)
    void dialed.opened.then(() => dialed!.hello(over))
    return Response.json({ status: 'linking', computer: { name, os: 'macos' } })
  }
  expect(await service.link.ready(3000)).toBe(true)
  return dialed!
}

async function getStatus(query = ''): Promise<ComputerLinkStatus> {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_STATUS_PATH}${query}`, {
    headers: { [KORTIX_USER_CONTEXT_HEADER]: userContext() },
  })
  expect(res.status).toBe(200)
  return (await res.json()) as ComputerLinkStatus
}

describe('the link endpoint', () => {
  test('a dial needs the signed user context and the current ticket', async () => {
    startDaemon()
    // No ticket was minted yet: every ticket is wrong.
    const before = await fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_LINK_PATH}`, {
      headers: { upgrade: 'websocket', connection: 'Upgrade', [KORTIX_USER_CONTEXT_HEADER]: userContext(), [COMPUTER_LINK_TICKET_HEADER]: 'a'.repeat(43) },
    })
    expect(before.status).toBe(403)

    expect(await service.link.ready(0)).toBe(false)
    await Bun.sleep(50)
    const ticket = posts[0]!.ticket
    expect(ticket).toMatch(COMPUTER_LINK_TICKET)
    expect(posts[0]!.authorization).toBe(`Bearer ${TEST_SANDBOX_TOKEN}`)
    expect(posts[0]!.userAgent).toBeTruthy()

    const upgrade = (presented: string | null, ctx: string | null, query = '') =>
      fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_LINK_PATH}${query}`, {
        headers: {
          upgrade: 'websocket',
          connection: 'Upgrade',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
          ...(presented ? { [COMPUTER_LINK_TICKET_HEADER]: presented } : {}),
          ...(ctx ? { [KORTIX_USER_CONTEXT_HEADER]: ctx } : {}),
        },
      })
    expect((await upgrade(ticket, null)).status).toBe(401)
    expect((await upgrade(ticket, signTestUserContext({ userId: 'u', sandboxId: 's', sandboxRole: 'owner' }, 'another-token'))).status).toBe(401)
    expect((await upgrade('b'.repeat(43), userContext())).status).toBe(403)
    expect((await upgrade(null, userContext())).status).toBe(403)
    // CASA ADA 2.1.1: a ticket or a user context in the URL is never read.
    expect((await upgrade(null, userContext(), `?ticket=${ticket}`)).status).toBe(403)
    expect((await upgrade(ticket, null, `?__kortix_user_context=${encodeURIComponent(userContext())}`)).status).toBe(401)

    const computer = new FakeComputer(daemon.port, ticket)
    await computer.opened
    computer.hello()
    await Bun.sleep(50)
    expect(service.link.linked()).toBe(true)
    expect(service.link.hello()?.hostname).toBe('test-mac')
  })

  test('the newest ticket and the one before it are accepted, an older one is not', async () => {
    startDaemon()
    const status = (ticket: string) =>
      fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_LINK_PATH}`, {
        headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', [KORTIX_USER_CONTEXT_HEADER]: userContext(), [COMPUTER_LINK_TICKET_HEADER]: ticket },
      }).then((res) => res.status)
    // Each link that closes leaves the next need to ask again, with a fresh ticket.
    for (let i = 0; i < 3; i++) {
      const computer = await linkComputer()
      computer.ws.close(1000, 'idle')
      await computer.closed
      await Bun.sleep(30)
    }
    const [first, second, third] = posts.map((p) => p.ticket)
    expect(new Set([first, second, third]).size).toBe(3)
    expect(await status(first!)).toBe(403)
    expect(await status(second!)).toBe(101)
    expect(await status(third!)).toBe(101)
  })

  test('the first frame must be HELLO, within the hello timeout; text and malformed frames close the link', async () => {
    startDaemon()
    service.link.ready(0)
    await Bun.sleep(30)
    const ticket = posts[0]!.ticket

    const ping = new FakeComputer(daemon.port, ticket)
    await ping.opened
    ping.ws.send(encodeComputerFrame(ComputerFrameKind.PING, 1))
    expect((await ping.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)

    const silent = new FakeComputer(daemon.port, ticket)
    await silent.opened
    const t0 = Date.now()
    expect((await silent.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350)

    const text = new FakeComputer(daemon.port, ticket)
    await text.opened
    text.hello()
    text.ws.send('{"hello":1}')
    expect((await text.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)

    const bad = new FakeComputer(daemon.port, ticket)
    await bad.opened
    bad.hello()
    bad.ws.send(new Uint8Array([99, 0, 0, 0, 1]))
    expect((await bad.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)

    const wrongVersion = new FakeComputer(daemon.port, ticket)
    await wrongVersion.opened
    wrongVersion.ws.send(encodeComputerFrame(ComputerFrameKind.HELLO, 0, new TextEncoder().encode(JSON.stringify({ ...HELLO, v: 2 }))))
    expect((await wrongVersion.closed).code).toBe(COMPUTER_LINK_CLOSE_REFUSED)
    expect(service.link.linked()).toBe(false)
  })

  test('a newer link replaces the old one; requests in flight on the old one fail with EIO', async () => {
    startDaemon()
    const first = await linkComputer()
    const pending = service.link.lstat('/Users/ada/a.png').catch((e: unknown) => e)
    await Bun.sleep(30)
    expect(first.requests.length).toBe(1)

    const second = new FakeComputer(daemon.port, posts.at(-1)!.ticket)
    await second.opened
    expect((await first.closed).code).toBe(COMPUTER_LINK_CLOSE_SUPERSEDED)
    const err = await pending
    expect(err).toBeInstanceOf(ComputerFsError)
    expect((err as ComputerFsError).code).toBe('EIO')

    second.hello({ hostname: 'second-mac' })
    second.answer = () => ({ ok: true, result: { ...STAT } })
    await Bun.sleep(30)
    expect(service.link.hello()?.hostname).toBe('second-mac')
    expect(await service.link.lstat('/Users/ada/a.png')).toEqual(STAT)
    expect(second.requests.map((r) => r.request.op)).toEqual(['fs.lstat'])
  })
})

describe('the link as ComputerFs', () => {
  test('every method round-trips, file bytes included', async () => {
    startDaemon()
    const computer = await linkComputer()
    const file = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251)
    const written: Array<{ offset: number; bytes: number[] }> = []
    computer.answer = (request, bytes) => {
      switch (request.op) {
        case 'fs.lstat':
          return request.path === '/Users/ada/missing'
            ? { ok: false, error: { code: 'ENOENT', message: 'no such file' } }
            : { ok: true, result: { ...STAT } }
        case 'fs.readdir':
          return { ok: true, result: { entries: [{ ...STAT, name: 'a.png' }, { ...STAT, type: 'dir', name: 'Desktop' }] } }
        case 'fs.readlink':
          return { ok: true, result: { target: '/Users/ada/real' } }
        case 'fs.pread':
          return { ok: true, result: { size: file.byteLength, mtimeMs: 1000 }, bytes: file.subarray(request.offset, request.offset + request.length) }
        case 'fs.pwrite':
          written.push({ offset: request.offset, bytes: [...bytes] })
          return { ok: true, result: { written: bytes.byteLength } }
        case 'fs.create':
        case 'fs.truncate':
        case 'fs.utimes':
        case 'fs.mkdir':
          return { ok: true, result: { ...STAT, size: request.op === 'fs.truncate' ? request.size : STAT.size } }
        case 'fs.unlink':
          return { ok: false, error: { code: 'EACCES', message: 'the computer keeps ~/.ssh private', refused: true } }
        case 'fs.rmdir':
        case 'fs.rename':
          return { ok: true, result: {} }
        default:
          return null
      }
    }
    const fs = service.link
    expect(await fs.lstat('/Users/ada/a.png')).toEqual(STAT)
    const missing = await fs.lstat('/Users/ada/missing').catch((e: unknown) => e)
    expect(missing).toMatchObject({ code: 'ENOENT', refused: false })
    expect((await fs.readdir('/Users/ada')).map((e) => [e.name, e.type])).toEqual([['a.png', 'file'], ['Desktop', 'dir']])
    expect(await fs.readlink('/Users/ada/link')).toBe('/Users/ada/real')

    const read = await fs.pread('/Users/ada/a.png', 1024 * 1024, 1024 * 1024)
    expect(read.size).toBe(file.byteLength)
    expect(read.bytes.byteLength).toBe(1024 * 1024)
    expect(Buffer.from(read.bytes).equals(Buffer.from(file.subarray(1024 * 1024, 2 * 1024 * 1024)))).toBe(true)
    await expect(fs.pread('/Users/ada/a.png', 0, 1024 * 1024 + 1)).rejects.toMatchObject({ code: 'EINVAL' })

    expect(await fs.pwrite('/Users/ada/b.txt', 7, new Uint8Array([1, 2, 3, 255]))).toBe(4)
    expect(written).toEqual([{ offset: 7, bytes: [1, 2, 3, 255] }])

    expect(await fs.create('/Users/ada/c.txt', 0o644, true)).toEqual(STAT)
    expect((await fs.truncate('/Users/ada/c.txt', 0)).size).toBe(0)
    expect(await fs.utimes('/Users/ada/c.txt', 1, 2)).toEqual(STAT)
    expect(await fs.mkdir('/Users/ada/d', 0o755)).toEqual(STAT)
    const refused = await fs.unlink('/Users/ada/.ssh/id_ed25519').catch((e: unknown) => e)
    expect(refused).toMatchObject({ code: 'EACCES', refused: true })
    await fs.rmdir('/Users/ada/d')
    await fs.rename('/Users/ada/c.txt', '/Users/ada/e.txt')

    expect(computer.requests.map((r) => r.request)).toEqual([
      { op: 'fs.lstat', path: '/Users/ada/a.png' },
      { op: 'fs.lstat', path: '/Users/ada/missing' },
      { op: 'fs.readdir', path: '/Users/ada' },
      { op: 'fs.readlink', path: '/Users/ada/link' },
      { op: 'fs.pread', path: '/Users/ada/a.png', offset: 1024 * 1024, length: 1024 * 1024 },
      { op: 'fs.pwrite', path: '/Users/ada/b.txt', offset: 7 },
      { op: 'fs.create', path: '/Users/ada/c.txt', mode: 0o644, exclusive: true },
      { op: 'fs.truncate', path: '/Users/ada/c.txt', size: 0 },
      { op: 'fs.utimes', path: '/Users/ada/c.txt', atimeMs: 1, mtimeMs: 2 },
      { op: 'fs.mkdir', path: '/Users/ada/d', mode: 0o755 },
      { op: 'fs.unlink', path: '/Users/ada/.ssh/id_ed25519' },
      { op: 'fs.rmdir', path: '/Users/ada/d' },
      { op: 'fs.rename', from: '/Users/ada/c.txt', to: '/Users/ada/e.txt' },
    ])
    const ids = computer.requests.map((r) => r.id)
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(new Set(ids).size).toBe(ids.length)
  })

  test('a malformed result fails the request with EIO instead of reaching the mount', async () => {
    startDaemon()
    const computer = await linkComputer()
    computer.answer = () => ({ ok: true, result: { type: 'file', size: 'big' } })
    await expect(service.link.lstat('/Users/ada/a.png')).rejects.toMatchObject({ code: 'EIO' })
  })

  test('a clipboard image larger than a file frame arrives whole', async () => {
    startDaemon()
    const computer = await linkComputer()
    const png = new Uint8Array(COMPUTER_LINK_MAX_FRAME + 512 * 1024).map((_, i) => (i * 7) % 256)
    computer.answer = (request) => (request.op === 'clipboard.read' ? { ok: true, result: {}, bytes: png } : null)
    const { bytes } = await service.link.call({ op: 'clipboard.read', type: 'image/png' })
    expect(bytes.byteLength).toBe(png.byteLength)
    expect(Buffer.from(bytes).equals(Buffer.from(png))).toBe(true)
    expect(service.link.linked()).toBe(true)
  })

  test('at most 64 requests are in flight; the rest wait in order', async () => {
    startDaemon({ requestTimeoutMs: 5000 })
    const computer = await linkComputer()
    const all = Array.from({ length: 70 }, (_, i) => service.link.readlink(`/Users/ada/l${i}`))
    await Bun.sleep(50)
    expect(computer.requests.length).toBe(64)
    for (const { id, request } of [...computer.requests]) {
      computer.respond(id, { ok: true, result: { target: (request as { path: string }).path } })
    }
    await Bun.sleep(50)
    expect(computer.requests.length).toBe(70)
    for (const { id, request } of computer.requests.slice(64)) {
      computer.respond(id, { ok: true, result: { target: (request as { path: string }).path } })
    }
    expect(await Promise.all(all)).toEqual(Array.from({ length: 70 }, (_, i) => `/Users/ada/l${i}`))
  })

  test('a request the computer does not answer times out with ETIMEDOUT and is cancelled', async () => {
    startDaemon({ requestTimeoutMs: 200 })
    const computer = await linkComputer()
    const t0 = Date.now()
    await expect(service.link.lstat('/Users/ada/slow')).rejects.toMatchObject({ code: 'ETIMEDOUT' })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190)
    await Bun.sleep(30)
    expect(computer.cancels).toEqual([computer.requests[0]!.id])
    // A late answer is dropped: the link stays up.
    computer.respond(computer.requests[0]!.id, { ok: true, result: { ...STAT } })
    await Bun.sleep(30)
    expect(service.link.linked()).toBe(true)
  })

  test('the daemon pings; a link silent past the dead limit closes and fails its requests with EIO', async () => {
    startDaemon({ pingMs: 40, deadAfterMs: 250, requestTimeoutMs: 5000 })
    const computer = await linkComputer()
    await Bun.sleep(150)
    expect(computer.pings.length).toBeGreaterThanOrEqual(2)
    expect(service.link.linked()).toBe(true)

    computer.pong = false
    const pending = service.link.lstat('/Users/ada/a.png')
    await expect(pending).rejects.toMatchObject({ code: 'EIO' })
    expect(service.link.linked()).toBe(false)
    await computer.closed
  })
})

describe('ready() and the link request', () => {
  test('linking: ready waits for the dial and resolves true; a linked computer answers true at once', async () => {
    startDaemon()
    await linkComputer()
    expect(posts.length).toBe(1)
    expect(await service.link.ready(0)).toBe(true)
    expect(posts.length).toBe(1)
  })

  test('unavailable: false, the reason is kept, and no new request for 30 s', async () => {
    startDaemon()
    expect(await service.link.ready(2000)).toBe(false)
    expect(posts.length).toBe(1)
    expect(service.reason()).toMatchObject({ reason: 'computer_offline', message: 'Your computer is offline.' })
    const t0 = Date.now()
    expect(await service.link.ready(2000)).toBe(false)
    expect(Date.now() - t0).toBeLessThan(50)
    expect(posts.length).toBe(1)
  })

  test('an offline computer is asked again after 5 s; every other reason after 30 s', () => {
    // Offline is most often a computer that is reconnecting right now.
    expect(unavailableBackoffMs('computer_offline')).toBe(5_000)
    for (const reason of ['not_private', 'no_computer', 'agent_outdated', 'access_off', 'no_file_access'] as const) {
      expect(unavailableBackoffMs(reason)).toBe(30_000)
    }
  })

  test('an API without the route (404): false, no new request for 10 min', async () => {
    startDaemon()
    apiAnswer = () => new Response('not found', { status: 404 })
    expect(await service.link.ready(2000)).toBe(false)
    expect(service.reason()?.reason).toBe('api_unsupported')
    expect(await service.link.ready(2000)).toBe(false)
    expect(posts.length).toBe(1)
  })

  test('a network failure backs off for 5 s', async () => {
    startDaemon()
    apiAnswer = () => new Response('bad gateway', { status: 502 })
    expect(await service.link.ready(2000)).toBe(false)
    expect(service.reason()?.reason).toBe('request_failed')
    expect(await service.link.ready(2000)).toBe(false)
    expect(posts.length).toBe(1)
  })

  test('a request in flight is not repeated: concurrent readies share it', async () => {
    startDaemon()
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    apiAnswer = (ticket) => {
      void gate.then(async () => {
        const computer = new FakeComputer(daemon.port, ticket)
        await computer.opened
        computer.hello()
      })
      return Response.json({ status: 'linking', computer: { name: 'test-mac', os: 'macos' } })
    }
    const a = service.link.ready(3000)
    const b = service.link.ready(3000)
    await Bun.sleep(50)
    expect(posts.length).toBe(1)
    release()
    expect(await Promise.all([a, b])).toEqual([true, true])
  })
})

describe('GET /kortix/computer', () => {
  test('unlinked: the status, and a plain GET never asks for a link', async () => {
    startDaemon()
    expect(await getStatus()).toEqual({
      linked: false,
      computer: null,
      allows: { files: false, write: false, clipboard: false, open: false, notify: false },
      mount: { state: 'none' },
      mapped: [],
      unavailable: null,
      since: null,
      ports: [],
    })
    await Bun.sleep(50)
    expect(posts.length).toBe(0)

    const unauth = await fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_STATUS_PATH}`)
    expect(unauth.status).toBe(401)
  })

  test('?link=1 asks for a link and answers at once; the unavailable reason shows next', async () => {
    startDaemon()
    expect((await getStatus('?link=1')).linked).toBe(false)
    await Bun.sleep(100)
    expect(posts.length).toBe(1)
    expect((await getStatus()).unavailable).toEqual({ reason: 'computer_offline', message: 'Your computer is offline.' })
  })

  test('linked with hello: the computer, what it allows, the mount and the mapped paths', async () => {
    const { startComputerLink } = await import('@/services/computer-link')
    startDaemon()
    started = startComputerLink(service)
    await started.started
    expect(mountCalls).toEqual([{ mountPoint: '/computer', uid: process.getuid!(), gid: process.getgid!() }])
    expect(mapCalls).toEqual([{ paths: ['/Users', '/var/folders', '/private/var/folders'], mountPoint: '/computer' }])
    // The daemon start also wrote the terminal shims and serves `kortixd local`.
    expect(existsSync(join(stateDir, 'local-bin', 'xclip'))).toBe(true)
    expect(existsSync(join(stateDir, 'computer-local.sock'))).toBe(true)

    await linkComputer({ readOnly: true, notify: false, mapPaths: ['/home/ada'], os: 'linux', home: '/home/ada' })
    await Bun.sleep(30)
    // The mount is not repeated; the computer's own paths are mapped on its hello.
    expect(mountCalls.length).toBe(1)
    expect(mapCalls.at(-1)).toEqual({ paths: ['/home/ada'], mountPoint: '/computer' })

    const status = await getStatus()
    expect(status).toMatchObject({
      linked: true,
      computer: { name: 'test-mac', os: 'linux', user: 'ada', home: '/home/ada' },
      allows: { files: true, write: false, clipboard: true, open: true, notify: false },
      mount: { state: 'mounted' },
      mapped: ['/Users', '/var/folders', '/private/var/folders', '/home/ada'],
      unavailable: null,
    })
    expect(Date.parse(status.since!)).toBeGreaterThan(Date.now() - 10_000)
  })

  test('a failed mount says why', async () => {
    const { startComputerLink } = await import('@/services/computer-link')
    mountAnswer = 'failed'
    startDaemon()
    started = startComputerLink(service)
    await started.started
    const status = await getStatus()
    expect(status.mount).toEqual({ state: 'failed', detail: 'fuse: /dev/fuse is not available' })
    expect(status.mapped).toEqual([])
    expect(mapCalls).toEqual([])
  })
})

describe('ports and streams', () => {
  let echo: { port: number; stop(): Promise<void> } | null = null
  afterEach(async () => {
    await echo?.stop()
    echo = null
  })

  test('PORTS names the listener right after HELLO; the daemon never offers its own ports', async () => {
    echo = await echoServer()
    startDaemon()
    const computer = await linkComputer()
    await until(() => computer.ports().some((p) => p.port === echo!.port), 3000, 'the echo port in PORTS')
    const offered = computer.ports().find((p) => p.port === echo!.port)!
    expect(offered.name).toBe('bun')
    expect(offered.cmd).toContain('bun -e')
    expect(computer.ports().map((p) => p.port)).not.toContain(daemon.port)
    // A port that stops listening is dropped after its 2 s grace.
    await echo.stop()
    echo = null
    await until(() => !computer.ports().some((p) => p.port === offered.port), 4000, 'the port dropped')
  })

  test('a stream to an offered port: 3 MiB round-trip byte for byte, the window honored, END half-closes', async () => {
    echo = await echoServer()
    startDaemon()
    const computer = await linkComputer()
    await until(() => service.ports.isOffered(echo!.port))
    const data = new Uint8Array(3 * 1024 * 1024)
    for (let i = 0; i < data.byteLength; i += 65536) data.set(crypto.getRandomValues(new Uint8Array(Math.min(65536, data.byteLength - i))), i)
    const id = 1
    const mine = computer.stream(id)
    computer.send(ComputerFrameKind.STREAM_OPEN, id, json({ port: echo.port }))
    // This computer sends only what the daemon grants: 1 MiB, then its STREAM_WINDOW steps.
    let sent = 0
    const sendWithinCredit = () => {
      while (sent < data.byteLength && sent < COMPUTER_STREAM_WINDOW + mine.grantsFromDaemon) {
        const n = Math.min(64 * 1024, data.byteLength - sent, COMPUTER_STREAM_WINDOW + mine.grantsFromDaemon - sent)
        computer.send(ComputerFrameKind.STREAM_DATA, id, data.subarray(sent, sent + n))
        sent += n
      }
    }
    sendWithinCredit()
    // No grant from this computer yet: the daemon stops at exactly 1 MiB of echo.
    await until(() => mine.received === COMPUTER_STREAM_WINDOW, 5000, '1 MiB of echo')
    await Bun.sleep(200)
    sendWithinCredit()
    expect(mine.received).toBe(COMPUTER_STREAM_WINDOW)
    expect(mine.grantsFromDaemon).toBeGreaterThan(0)
    expect(mine.grantsFromDaemon % (256 * 1024)).toBe(0)

    computer.grant(id, 8 * 1024 * 1024)
    while (sent < data.byteLength) {
      sendWithinCredit()
      await Bun.sleep(2)
    }
    computer.send(ComputerFrameKind.STREAM_END, id)
    await until(() => mine.ended, 5000, "the daemon's END")
    const back = Buffer.concat(mine.data)
    expect(back.byteLength).toBe(data.byteLength)
    expect(back.equals(Buffer.from(data))).toBe(true)
    expect(mine.reset).toBeNull()
    await until(() => service.streams.count() === 0, 2000, 'the stream to close')
  })

  test('a port not offered is refused (not_offered); a port that stopped answering is reset (connect_failed); a RESET closes the connection', async () => {
    echo = await echoServer()
    startDaemon()
    const computer = await linkComputer()
    await until(() => service.ports.isOffered(echo!.port))

    computer.send(ComputerFrameKind.STREAM_OPEN, 3, json({ port: 1 }))
    computer.send(ComputerFrameKind.STREAM_OPEN, 4, json({ port: echo.port }))
    await until(() => computer.stream(3).reset !== null && computer.stream(4).reset !== null)
    expect(computer.stream(3).reset).toMatchObject({ code: 'not_offered' })
    expect(computer.stream(4).reset).toMatchObject({ code: 'bad_stream' })

    computer.send(ComputerFrameKind.STREAM_OPEN, 5, json({ port: echo.port }))
    computer.send(ComputerFrameKind.STREAM_DATA, 5, new TextEncoder().encode('ping'))
    await until(() => computer.stream(5).received === 4)
    computer.send(ComputerFrameKind.STREAM_RESET, 5, json({ code: 'closed', message: 'the browser tab closed' }))
    await until(() => service.streams.count() === 0)

    const port = echo.port
    await echo.stop()
    echo = null
    // Still offered for its 2 s grace, but nothing answers now.
    expect(service.ports.isOffered(port)).toBe(true)
    computer.send(ComputerFrameKind.STREAM_OPEN, 7, json({ port }))
    await until(() => computer.stream(7).reset !== null)
    expect(computer.stream(7).reset).toMatchObject({ code: 'connect_failed' })
  })

  test('a new listener while no computer is linked asks for a link', async () => {
    startDaemon({ portPollUnlinkedMs: 50 })
    await Bun.sleep(150)
    const before = posts.length
    echo = await echoServer()
    await until(() => posts.length > before, 3000, 'a link request')
  })

  test('a reverse port carries a sandbox connection to the computer; while unlinked it refuses at once', async () => {
    startDaemon()
    const reversePort = 20000 + Math.floor(Math.random() * 10000)
    const { bound } = await service.reverse.add(reversePort)
    expect(bound).toBeGreaterThan(0)
    let dialed: FakeComputer | null = null
    apiAnswer = (ticket) => {
      dialed = new FakeComputer(daemon.port, ticket)
      void dialed.opened.then(() => dialed!.hello())
      return Response.json({ status: 'linking', computer: { name: 'test-mac', os: 'macos' } })
    }
    // Unlinked: the connection closes at once, with no byte, and asks for a link.
    const refused = await new Promise<string>((resolve) => {
      const socket = createConnection({ port: bound, host: '127.0.0.1' })
      let got = ''
      socket.on('data', (d) => (got += d.toString()))
      socket.on('close', () => resolve(got))
      socket.on('error', () => {})
    })
    expect(refused).toBe('')

    await until(() => service.link.linked(), 3000, 'the link the refused connection asked for')
    const computer = dialed!
    computer.echoStreams = true
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ port: bound, host: '127.0.0.1', allowHalfOpen: true })
      let got = ''
      socket.on('connect', () => socket.end('hello computer'))
      socket.on('data', (d) => (got += d.toString()))
      socket.on('end', () => resolve(got))
      socket.on('error', reject)
    })
    expect(reply).toBe('hello computer')
    const open = computer.frames.find((f) => f.kind === ComputerFrameKind.STREAM_OPEN)!
    expect(open.id % 2).toBe(0)
    expect(JSON.parse(new TextDecoder().decode(open.body))).toEqual({ port: reversePort })
    expect(service.reverse.list()).toEqual([{ port: reversePort, bound }])
    // The daemon's own listener is never offered back to the computer.
    await Bun.sleep(300)
    expect(service.ports.isOffered(bound)).toBe(false)
  })

  test('FORWARDED shows in the status ports; the name the person gave the computer wins over its hostname', async () => {
    echo = await echoServer()
    startDaemon()
    const computer = await linkComputer({}, 'Work laptop')
    await until(() => service.ports.isOffered(echo!.port))
    computer.send(ComputerFrameKind.FORWARDED, 0, json({ forwarded: [{ port: echo.port, local: echo.port + 1 }] }))
    await Bun.sleep(50)
    const status = await getStatus()
    expect(status.computer?.name).toBe('Work laptop')
    expect(status.ports).toEqual([{ port: echo.port, local: echo.port + 1, name: 'bun' }])
  })

  test('the hostname names the computer when the API named none', async () => {
    startDaemon()
    await linkComputer({ hostname: 'adas-mbp' }, '')
    expect((await getStatus()).computer?.name).toBe('adas-mbp')
  })
})
