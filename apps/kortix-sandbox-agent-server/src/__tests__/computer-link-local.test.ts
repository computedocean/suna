import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMPUTER_STATUS_PATH,
  ComputerFrameKind,
  decodeComputerFrame,
  decodeComputerMessage,
  encodeComputerFrame,
  encodeComputerMessage,
  parseComputerRequest,
  type ComputerHello,
  type ComputerRequest,
} from '@kortix/api-contract/computer-link'
import { KORTIX_USER_CONTEXT_HEADER } from '@/lib/kortix-api/kortix-user-context'
import { startProxy, type ProxyServer } from '@/app/server'
import { localSocketPath, serveLocalSocket } from '@/services/computer-link/local-socket'
import { createComputerLinkService, type ComputerLinkService } from '@/services/computer-link/service'
import { TEST_SANDBOX_TOKEN, fakeHarness, signTestUserContext, testConfig } from './helpers/daemon-test-app'

// `kortixd local …` as a real child process (`bun src/main.ts local …`, the
// daemon binary's own entry) against a daemon in this process and a fake
// computer on the real link socket.

const PACKAGE_DIR = join(import.meta.dir, '..', '..')
const ENTRY = join(PACKAGE_DIR, 'src', 'main.ts')

const HELLO: ComputerHello = {
  v: 1,
  os: 'macos',
  hostname: 'test-mac',
  user: 'ada',
  home: '/Users/ada',
  mapPaths: ['/Users'],
  readOnly: false,
  clipboard: true,
  open: true,
  notify: true,
  agentVersion: '1.0.0',
}

/** Eight bytes of PNG signature and a body with every byte value, so a text decode would show. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 256 }, (_, i) => i)])

type Answer = { ok: true; result: Record<string, unknown>; bytes?: Uint8Array } | { ok: false; error: { code: string; message: string; refused?: boolean } }

/** The person's computer: a clipboard, a browser and a notification center. */
class FakeComputer {
  readonly ws: WebSocket
  readonly requests: ComputerRequest[] = []
  readonly opened: Promise<void>
  clipboard: { text: string; image: Uint8Array | null; refuseText?: boolean } = { text: 'hello from the mac', image: PNG }

  constructor(port: number, ticket: string) {
    const ctx = signTestUserContext({ userId: 'user_1', sandboxId: 'sandbox_1', sandboxRole: 'owner' }, TEST_SANDBOX_TOKEN)
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/kortix/link`, {
      headers: { [KORTIX_USER_CONTEXT_HEADER]: ctx, 'X-Kortix-Daemon-Ticket': ticket },
    } as unknown as string[])
    this.ws.binaryType = 'arraybuffer'
    this.opened = new Promise((resolve) => {
      this.ws.onopen = () => resolve()
    })
    this.ws.onmessage = (event) => {
      const frame = decodeComputerFrame(new Uint8Array(event.data as ArrayBuffer))!
      if (frame.kind === ComputerFrameKind.PING) return this.ws.send(encodeComputerFrame(ComputerFrameKind.PONG, frame.id))
      if (frame.kind !== ComputerFrameKind.REQUEST) return
      const request = parseComputerRequest(decodeComputerMessage(frame.body)!.json)!
      this.requests.push(request)
      const answer = this.answer(request)
      const json = answer.ok ? { ok: true, result: answer.result } : { ok: false, error: answer.error }
      this.ws.send(encodeComputerFrame(ComputerFrameKind.RESPONSE, frame.id, encodeComputerMessage(json, answer.ok ? answer.bytes : undefined)))
    }
  }

  private answer(request: ComputerRequest): Answer {
    switch (request.op) {
      case 'clipboard.targets':
        return { ok: true, result: { targets: this.clipboard.image ? ['image/png', 'text/plain'] : ['text/plain'] } }
      case 'clipboard.read':
        if (request.type === 'image/png') {
          return this.clipboard.image
            ? { ok: true, result: {}, bytes: this.clipboard.image }
            : { ok: false, error: { code: 'ENOENT', message: 'no image is copied' } }
        }
        if (this.clipboard.refuseText) return { ok: false, error: { code: 'EACCES', message: 'paste is off for sessions', refused: true } }
        return { ok: true, result: { text: this.clipboard.text } }
      case 'clipboard.write':
        this.clipboard.text = request.text
        return { ok: true, result: {} }
      case 'open':
      case 'notify':
        return { ok: true, result: {} }
      default:
        return { ok: false, error: { code: 'ENOTSUP', message: 'not in this test' } }
    }
  }

  hello(over: Partial<ComputerHello> = {}): void {
    this.ws.send(encodeComputerFrame(ComputerFrameKind.HELLO, 0, new TextEncoder().encode(JSON.stringify({ ...HELLO, ...over }))))
  }
}

let stateDir: string
let api: ReturnType<typeof Bun.serve>
let apiAnswer: (ticket: string) => Response
let daemon: ProxyServer
let service: ComputerLinkService
let socket: Server
let computer: FakeComputer | null

const savedStateDir = process.env.KORTIX_RUNTIME_STATE_DIR

beforeEach(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'kortixd-local-'))
  // The daemon in this process keeps its reverse ports here too.
  process.env.KORTIX_RUNTIME_STATE_DIR = stateDir
  computer = null
  apiAnswer = () => Response.json({ status: 'unavailable', reason: 'computer_offline', message: 'Your computer is offline.' })
  api = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      // Only the link request; anything else on this port (a port probe on the host) is not the daemon's.
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/v1/computer/link') return new Response('not found', { status: 404 })
      const body = (await req.json()) as { ticket: string }
      return apiAnswer(body.ticket)
    },
  })
  const cfg = testConfig({ servicePort: 0, workspace: '/tmp', apiUrl: `http://127.0.0.1:${api.port}/v1` })
  service = createComputerLinkService(cfg, { portPollUnlinkedMs: 60_000 })
  daemon = startProxy(cfg, fakeHarness(), Date.now(), { timeline: [] }, undefined, null, service)
  socket = await serveLocalSocket(service, localSocketPath({ KORTIX_RUNTIME_STATE_DIR: stateDir }))
})

afterEach(async () => {
  socket.close()
  service.stop()
  await daemon.stop()
  api.stop(true)
  if (savedStateDir === undefined) delete process.env.KORTIX_RUNTIME_STATE_DIR
  else process.env.KORTIX_RUNTIME_STATE_DIR = savedStateDir
  rmSync(stateDir, { recursive: true, force: true })
})

/** The API asks the computer, which dials with the ticket and says hello. */
async function linkComputer(over: Partial<ComputerHello> = {}): Promise<FakeComputer> {
  apiAnswer = (ticket) => {
    computer = new FakeComputer(daemon.port, ticket)
    void computer.opened.then(() => computer!.hello(over))
    return Response.json({ status: 'linking', computer: { name: 'test-mac', os: 'macos' } })
  }
  expect(await service.link.ready(3000)).toBe(true)
  return computer!
}

async function local(args: string[], stdin?: string): Promise<{ code: number; stdout: Uint8Array; text: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, ENTRY, 'local', ...args], {
    cwd: PACKAGE_DIR,
    env: { ...process.env, KORTIX_RUNTIME_STATE_DIR: stateDir },
    stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer().then((b) => new Uint8Array(b)),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, text: new TextDecoder().decode(stdout), stderr }
}

describe('kortixd local without a computer', () => {
  test('every command exits 69 with one line naming the reason and its fix', async () => {
    const paste = await local(['paste'])
    expect(paste.code).toBe(69)
    expect(paste.text).toBe('')
    expect(paste.stderr).toBe(
      'No computer (computer_offline): Your computer is offline. Start the Kortix computer agent on your computer, then try again.\n',
    )
    // The API said unavailable: the next 30 s answer at once, from the same reason.
    const results = await Promise.all([
      local(['xclip', '--', '-selection', 'clipboard', '-t', 'TARGETS', '-o']),
      local(['xclip', '--', '-selection', 'clipboard', '-t', 'image/png', '-o']),
      local(['wl-paste', '--', '--list-types']),
      local(['wl-copy', '--', 'hi']),
      local(['copy'], 'stdin text'),
      local(['open', 'https://kortix.com']),
      local(['notify', 'done']),
      local(['notify-send', '--', 'Build', 'done']),
      local(['pbpaste', '--']),
    ])
    for (const result of results) {
      expect(result.code).toBe(69)
      expect(result.stdout.byteLength).toBe(0)
      expect(result.stderr.split('\n').filter(Boolean)).toHaveLength(1)
      expect(result.stderr).toContain('computer_offline')
    }
  })

  test('no daemon on the socket exits 69', async () => {
    socket.close()
    rmSync(localSocketPath({ KORTIX_RUNTIME_STATE_DIR: stateDir }), { force: true })
    const result = await local(['paste'])
    expect(result.code).toBe(69)
    expect(result.stderr).toContain('not answering')
  })

  test('the socket is the owner only (0600)', () => {
    expect(statSync(localSocketPath({ KORTIX_RUNTIME_STATE_DIR: stateDir })).mode & 0o777).toBe(0o600)
  })

  test('status reports not linked and the reason, exit 0', async () => {
    const status = await local(['status'])
    expect(status.code).toBe(0)
    expect(status.text).toContain('Computer: not linked')
    expect(status.text).toContain('Why: computer_offline: Your computer is offline.')
  })
})

describe('kortixd local port and ports', () => {
  test('a reverse port: bound at its own number, listed, kept in the state dir, stopped', async () => {
    const port = 20000 + Math.floor(Math.random() * 10000)
    const add = await local(['port', String(port)])
    expect(add).toMatchObject({ code: 0, text: `localhost:${port}\n`, stderr: '' })
    expect(JSON.parse(readFileSync(join(stateDir, 'computer-ports.json'), 'utf8'))).toEqual({ ports: [port] })
    const list = await local(['ports', '--json'])
    expect(list.code).toBe(0)
    expect(JSON.parse(list.text).reverse).toEqual([{ port, bound: port }])
    expect((await local(['ports'])).text).toContain(`localhost:${port} in this sandbox -> localhost:${port} on your computer`)
    expect(await local(['port', String(port), '--stop'])).toMatchObject({ code: 0 })
    expect(JSON.parse((await local(['ports', '--json'])).text).reverse).toEqual([])
    expect((await local(['port', String(port), '--stop'])).code).toBe(1)
    expect((await local(['port'])).code).toBe(1)
  })

  test('a port that is taken in the sandbox binds another; a port below 1024 binds a free one', async () => {
    const taken = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    try {
      const moved = await local(['port', String(taken.port)])
      expect(moved.code).toBe(0)
      expect(moved.text).toMatch(/^localhost:\d+\n$/)
      expect(moved.text).not.toBe(`localhost:${taken.port}\n`)
      const low = await local(['port', '80'])
      expect(low.text).not.toBe('localhost:80\n')
    } finally {
      taken.stop(true)
    }
  })
})

describe('kortixd local with a linked computer', () => {
  test('status: the human form, and --json is exactly what GET /kortix/computer answers', async () => {
    await linkComputer()
    const human = await local(['status'])
    expect(human.code).toBe(0)
    expect(human.text).toContain('Computer: linked to test-mac (macos, user ada)')
    expect(human.text).toContain('Allows: files (read and write), clipboard, open, notify')
    const json = await local(['status', '--json'])
    expect(json.code).toBe(0)
    const res = await fetch(`http://127.0.0.1:${daemon.port}${COMPUTER_STATUS_PATH}`, {
      headers: { [KORTIX_USER_CONTEXT_HEADER]: signTestUserContext({ userId: 'u', sandboxId: 's', sandboxRole: 'owner' }, TEST_SANDBOX_TOKEN) },
    })
    expect(JSON.parse(json.text)).toEqual(await res.json())
  })

  test('xclip: the TARGETS list, the PNG byte for byte, text with and without its last newline, copy from stdin', async () => {
    const mac = await linkComputer()
    mac.clipboard.text = 'line one\nline two\n'
    const [targets, png, text, trimmed, other] = await Promise.all([
      local(['xclip', '--', '-selection', 'clipboard', '-t', 'TARGETS', '-o']),
      local(['xclip', '--', '-selection', 'clipboard', '-t', 'image/png', '-o']),
      local(['xclip', '--', '-sel', 'c', '-o']),
      local(['xclip', '--', '-se', 'c', '-o', '-rmlastnl']),
      local(['xclip', '--', '-selection', 'clipboard', '-t', 'image/jpeg', '-o']),
    ])
    expect(targets).toMatchObject({ code: 0, text: 'TARGETS\nimage/png\ntext/plain\n', stderr: '' })
    expect(png.code).toBe(0)
    expect(Buffer.from(png.stdout).equals(Buffer.from(PNG))).toBe(true)
    expect(text).toMatchObject({ code: 0, text: 'line one\nline two\n' })
    expect(trimmed).toMatchObject({ code: 0, text: 'line one\nline two' })
    expect(other).toMatchObject({ code: 1, text: '', stderr: 'Error: target image/jpeg not available\n' })

    mac.clipboard.image = null
    const noImage = await local(['xclip', '--', '-selection', 'clipboard', '-t', 'image/png', '-o'])
    expect(noImage).toMatchObject({ code: 1, text: '', stderr: 'Error: target image/png not available\n' })
    const textOnly = await local(['xclip', '--', '-selection', 'clipboard', '-t', 'TARGETS', '-o'])
    expect(textOnly.text).toBe('TARGETS\ntext/plain\n')

    const copy = await local(['xclip', '--', '-selection', 'clipboard'], 'copied from the sandbox')
    expect(copy).toMatchObject({ code: 0, text: '', stderr: '' })
    expect(mac.clipboard.text).toBe('copied from the sandbox')
    expect((await local(['xclip', '--', '-bogus'])).code).toBe(1)
  })

  test('wl-paste: list, image, text with a trailing newline unless -n, --watch unsupported; wl-copy', async () => {
    const mac = await linkComputer()
    mac.clipboard.text = 'no newline'
    const [list, png, text, raw, watch] = await Promise.all([
      local(['wl-paste', '--', '-l']),
      local(['wl-paste', '--', '--type', 'image/png']),
      local(['wl-paste', '--']),
      local(['wl-paste', '--', '-n']),
      local(['wl-paste', '--', '--watch', 'cat']),
    ])
    expect(list).toMatchObject({ code: 0, text: 'image/png\ntext/plain\n' })
    expect(Buffer.from(png.stdout).equals(Buffer.from(PNG))).toBe(true)
    expect(text).toMatchObject({ code: 0, text: 'no newline\n' })
    expect(raw).toMatchObject({ code: 0, text: 'no newline' })
    expect(watch.code).toBe(1)
    expect(watch.stderr).toContain('--watch')

    expect((await local(['wl-paste', '--', '-t', 'image/png', '-n'])).stdout.byteLength).toBe(PNG.byteLength)
    expect(await local(['wl-copy', '--', 'two', 'words'])).toMatchObject({ code: 0 })
    expect(mac.clipboard.text).toBe('two words')
    expect(await local(['wl-copy', '--'], 'from stdin')).toMatchObject({ code: 0 })
    expect(mac.clipboard.text).toBe('from stdin')
  })

  test('pbcopy, pbpaste, copy and paste move text exactly', async () => {
    const mac = await linkComputer()
    expect(await local(['pbcopy', '--'], 'tab\tand newline\n')).toMatchObject({ code: 0 })
    expect(mac.clipboard.text).toBe('tab\tand newline\n')
    expect(await local(['pbpaste', '--'])).toMatchObject({ code: 0, text: 'tab\tand newline\n' })
    expect(await local(['copy'], 'x')).toMatchObject({ code: 0 })
    expect(await local(['paste'])).toMatchObject({ code: 0, text: 'x' })

    mac.clipboard.refuseText = true
    const refused = await local(['paste'])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toBe('Your computer refused: paste is off for sessions\n')
  })

  test('open, notify and notify-send reach the computer', async () => {
    const mac = await linkComputer()
    expect(await local(['open', 'https://kortix.com/a?b=c'])).toMatchObject({ code: 0, stderr: '' })
    expect(await local(['xdg-open', '--', 'https://kortix.com/x'])).toMatchObject({ code: 0 })
    const notLink = await local(['open', '/workspace/report.pdf'])
    expect(notLink.code).toBe(1)
    expect(await local(['notify', 'Build', 'done', '--title', 'CI'])).toMatchObject({ code: 0 })
    expect(await local(['notify-send', '--', '-u', 'critical', 'Tests', 'all green'])).toMatchObject({ code: 0 })
    expect(await local(['notify-send', '--', 'Only a summary'])).toMatchObject({ code: 0 })
    expect(mac.requests).toEqual([
      { op: 'open', url: 'https://kortix.com/a?b=c' },
      { op: 'open', url: 'https://kortix.com/x' },
      { op: 'notify', title: 'CI', body: 'Build done' },
      { op: 'notify', title: 'Tests', body: 'all green' },
      { op: 'notify', title: 'Kortix', body: 'Only a summary' },
    ])
  })

  test('a computer that does not share its clipboard exits 69, so the shim falls back', async () => {
    await linkComputer({ clipboard: false, open: false })
    const paste = await local(['xclip', '--', '-selection', 'clipboard', '-t', 'TARGETS', '-o'])
    expect(paste.code).toBe(69)
    expect(paste.stderr).toContain('does not allow its clipboard')
    expect((await local(['open', 'https://kortix.com'])).code).toBe(69)
    // stdin is not read when there is nothing to copy to: the shim's fallback still has it.
    expect((await local(['pbcopy'], 'kept')).code).toBe(69)
  })
})
