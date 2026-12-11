/**
 * The link request: the daemon asks the API to have the session owner's
 * computer dial in (`POST /v1/computer/link`, the sandbox's own token, a fresh
 * ticket). The computer agent then dials `/kortix/link` with the ticket in the
 * `X-Kortix-Daemon-Ticket` header.
 *
 * One request at a time. Each answer sets when the next one may go:
 *
 * | Answer | Next request |
 * | --- | --- |
 * | `linking` | after the dial lands, or `DIAL_WAIT_MS` without one |
 * | `unavailable` | 30 s later, 5 s for an offline computer (the reason and message are kept for status) |
 * | HTTP 404 (an API without the route) | 10 min later |
 * | network error, any other status, a malformed body | 5 s, doubling to 1 min |
 *
 * Link traffic never keeps the sandbox awake: nothing here touches the
 * session deadline.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  COMPUTER_LINK_API_PATH,
  COMPUTER_LINK_UNAVAILABLE,
  type ComputerLinkAnswer,
  type ComputerLinkRequestBody,
  type ComputerLinkUnavailable,
} from '@kortix/api-contract/computer-link'
import { kortixApiFetch } from '@/lib/kortix-api/workspace-routes'
import { logger } from '@/lib/log/logger'

/** How long a `linking` answer holds the next request back while the computer dials. */
export const DIAL_WAIT_MS = 30_000
export const UNAVAILABLE_BACKOFF_MS = 30_000
/** An offline computer is most often one reconnecting right now: it is asked again sooner. */
export const OFFLINE_BACKOFF_MS = 5_000

/** How long an unavailable answer stands before the next request. */
export function unavailableBackoffMs(reason: string): number {
  return reason === 'computer_offline' ? OFFLINE_BACKOFF_MS : UNAVAILABLE_BACKOFF_MS
}
export const UNSUPPORTED_BACKOFF_MS = 10 * 60_000
export const ERROR_BACKOFF_MS = 5_000
export const ERROR_BACKOFF_MAX_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000

/** Why the daemon has no computer, as status and `kortixd local` show it. */
export type UnavailableReason =
  | ComputerLinkUnavailable
  /** The API has no `/v1/computer/link` route (HTTP 404). */
  | 'api_unsupported'
  /** The daemon has no `KORTIX_API_URL` or `KORTIX_TOKEN`. */
  | 'no_control_plane'
  /** The request failed: network, timeout, an unexpected status or body. */
  | 'request_failed'
  /** The API said `linking`, and no computer dialed in time. */
  | 'dial_timeout'

export interface Unavailable {
  reason: UnavailableReason
  message: string
  at: number
}

export interface RequesterConfig {
  apiUrl: string | undefined
  sandboxToken: string | undefined
}

export interface ComputerLinkRequester {
  /** Start a request unless one is in flight or the backoff holds. */
  request(): void
  /** A request is out, or its `linking` answer waits for the dial. */
  inFlight(): boolean
  /** The reason the next request waits, while it waits. */
  blocked(): Unavailable | null
  /** The last answer that was not a link, kept until a link opens. */
  lastUnavailable(): Unavailable | null
  /** The computer the API named in its last `linking` answer. */
  lastComputer(): { name: string; os: string } | null
  /** The presented ticket is the newest or the one before it. */
  acceptsTicket(presented: string): boolean
  /** A link opened: the request is done, the backoff resets. */
  linked(): void
  /** Each request that ends without a link. */
  onUnavailable(listener: (value: Unavailable) => void): () => void
  stop(): void
}

const FIXES: Record<UnavailableReason, string> = {
  not_private: 'Only your own private sessions reach your computer.',
  no_computer: 'Connect your computer to Kortix with the computer agent, then try again.',
  computer_offline: 'Start the Kortix computer agent on your computer, then try again.',
  agent_outdated: 'Update the Kortix computer agent on your computer, then try again.',
  access_off: "Turn on access for this session in the computer agent's settings.",
  no_file_access: "Turn on file access in the computer agent's settings.",
  api_unsupported: 'This Kortix server does not support computer links yet.',
  no_control_plane: 'This sandbox has no Kortix control plane, so it cannot reach a computer.',
  request_failed: 'Kortix did not answer. Try again in a moment.',
  dial_timeout: 'Your computer was asked to connect and did not. Check that the computer agent is running.',
}

/** The fix for a reason, for the line `kortixd local` prints. */
export function unavailableFix(reason: UnavailableReason): string {
  return FIXES[reason]
}

function sameTicket(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** `https://api/v1` or `https://api` → `https://api/v1/computer/link`. */
function linkUrl(apiUrl: string): string {
  const origin = apiUrl.trim().replace(/\/+$/, '').replace(/\/v1$/, '')
  return `${origin}${COMPUTER_LINK_API_PATH}`
}

function parseAnswer(json: unknown): ComputerLinkAnswer | null {
  if (typeof json !== 'object' || json === null) return null
  const body = json as Record<string, unknown>
  if (body.status === 'linking') {
    const computer = body.computer as Record<string, unknown> | undefined
    return {
      status: 'linking',
      computer: {
        name: typeof computer?.name === 'string' ? computer.name : '',
        os: typeof computer?.os === 'string' ? computer.os : '',
      },
    }
  }
  if (body.status === 'unavailable' && (COMPUTER_LINK_UNAVAILABLE as readonly unknown[]).includes(body.reason)) {
    return {
      status: 'unavailable',
      reason: body.reason as ComputerLinkUnavailable,
      message: typeof body.message === 'string' ? body.message : '',
    }
  }
  return null
}

export function createComputerLinkRequester(config: () => RequesterConfig): ComputerLinkRequester {
  let tickets: string[] = []
  let pending = false
  let dialTimer: ReturnType<typeof setTimeout> | null = null
  let retryAt = 0
  let failures = 0
  let last: Unavailable | null = null
  let computer: { name: string; os: string } | null = null
  let stopped = false
  const listeners = new Set<(value: Unavailable) => void>()

  function settle(reason: UnavailableReason, message: string, backoffMs: number): void {
    pending = false
    if (dialTimer) clearTimeout(dialTimer)
    dialTimer = null
    last = { reason, message: message || FIXES[reason], at: Date.now() }
    retryAt = Date.now() + backoffMs
    for (const listener of [...listeners]) listener(last)
  }

  function failed(message: string): void {
    failures += 1
    const backoff = Math.min(ERROR_BACKOFF_MS * 2 ** (failures - 1), ERROR_BACKOFF_MAX_MS)
    logger.warn('[computer-link] link request failed', { message, retryInMs: backoff })
    settle('request_failed', '', backoff)
  }

  async function send(ticket: string, url: string, token: string): Promise<void> {
    let res: Response
    try {
      res = await kortixApiFetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket } satisfies ComputerLinkRequestBody),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (err) {
      return failed((err as Error).message)
    }
    if (stopped) return
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {})
      logger.warn('[computer-link] the API has no computer link route', { status: 404 })
      return settle('api_unsupported', '', UNSUPPORTED_BACKOFF_MS)
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return failed(`HTTP ${res.status}`)
    }
    const answer = parseAnswer(await res.json().catch(() => null))
    if (!answer) return failed('malformed answer')
    failures = 0
    if (answer.status === 'unavailable') return settle(answer.reason, answer.message, unavailableBackoffMs(answer.reason))
    computer = answer.computer
    // The dial may already have landed (the computer dials as soon as it is asked).
    if (!pending) return
    dialTimer = setTimeout(() => settle('dial_timeout', '', 0), DIAL_WAIT_MS)
  }

  return {
    request() {
      if (stopped || pending || Date.now() < retryAt) return
      const { apiUrl, sandboxToken } = config()
      if (!apiUrl?.trim() || !sandboxToken?.trim()) {
        settle('no_control_plane', '', UNSUPPORTED_BACKOFF_MS)
        return
      }
      const ticket = randomBytes(32).toString('base64url')
      // The newest ticket and the one before it: a dial already on its way still lands.
      tickets = [ticket, ...tickets].slice(0, 2)
      pending = true
      void send(ticket, linkUrl(apiUrl), sandboxToken.trim())
    },
    inFlight: () => pending,
    blocked: () => (!pending && Date.now() < retryAt ? last : null),
    lastUnavailable: () => last,
    lastComputer: () => computer,
    acceptsTicket(presented) {
      return tickets.some((ticket) => sameTicket(presented, ticket))
    },
    linked() {
      pending = false
      if (dialTimer) clearTimeout(dialTimer)
      dialTimer = null
      failures = 0
      retryAt = 0
      last = null
    },
    onUnavailable(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    stop() {
      stopped = true
      if (dialTimer) clearTimeout(dialTimer)
      dialTimer = null
      listeners.clear()
    },
  }
}
