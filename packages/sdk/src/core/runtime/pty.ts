/**
 * Kortix-native PTY client — the daemon `/kortix/pty` endpoints
 * (routes/pty.ts in kortix-sandbox-agent-server), owned by the SDK.
 * Independent of whatever agent runtime is running in the
 * sandbox — a raw terminal shouldn't go down with the agent.
 *
 * Response shape matches the old OpenCode `Pty` entity 1:1 (id/title/command/
 * args/cwd/status/pid/exitCode), so this is a drop-in swap for callers
 * already built against that contract.
 *
 * Every call takes an explicit `baseUrl` (same convention as `env.ts`/
 * `triggers.ts`) rather than reading the module-global "active runtime" —
 * a caller keyed to a specific sandbox instance must talk to THAT instance.
 */
import { authorizeSandboxWebSocket, type SandboxWebSocketTarget } from '../session/preview-auth';
import { stripTrailingSlashes } from '../../platform/strings';
import { sandboxBaseUrl, sandboxRequest } from './sandbox-request';

export interface KortixPty {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  status: 'running' | 'exited';
  pid: number;
  exitCode?: number;
  /** The terminal's incarnation. Absent from a daemon that does not list `terminal.resume`. */
  epoch?: string;
}

/** List running/exited terminals. Daemon `GET /kortix/pty`. */
export function listKortixPty(baseUrl: string): Promise<KortixPty[]> {
  return sandboxRequest<KortixPty[]>(baseUrl, '/kortix/pty', undefined, {
    errorFallback: 'Failed to list terminals',
  });
}

/** Spawn a new terminal. Daemon `POST /kortix/pty`. */
export function createKortixPty(
  baseUrl: string,
  body?: {
    command?: string;
    args?: string[];
    cwd?: string;
    title?: string;
    env?: Record<string, string>;
    /** `false` starts the terminal with input echo off. */
    echo?: boolean;
  },
): Promise<KortixPty> {
  return sandboxRequest<KortixPty>(
    baseUrl,
    '/kortix/pty',
    { method: 'POST', body: JSON.stringify(body ?? {}) },
    { errorFallback: 'Failed to create terminal' },
  );
}

/** Rename/resize a terminal. Daemon `PATCH /kortix/pty/:id`. */
export function updateKortixPty(
  baseUrl: string,
  ptyId: string,
  body: { title?: string; size?: { rows: number; cols: number } },
): Promise<KortixPty> {
  return sandboxRequest<KortixPty>(
    baseUrl,
    `/kortix/pty/${encodeURIComponent(ptyId)}`,
    { method: 'PATCH', body: JSON.stringify(body) },
    { errorFallback: 'Failed to update terminal' },
  );
}

/** Kill + remove a terminal. Daemon `DELETE /kortix/pty/:id`. */
export function removeKortixPty(baseUrl: string, ptyId: string): Promise<void> {
  return sandboxRequest<void>(
    baseUrl,
    `/kortix/pty/${encodeURIComponent(ptyId)}`,
    { method: 'DELETE' },
    { errorFallback: 'Failed to remove terminal' },
  );
}

/**
 * What to dial for a terminal's live stream: the URL (same http→ws conversion
 * and mixed-content upgrade the OpenCode-backed terminal used, pointed at
 * `/kortix/pty`) and the subprotocols that carry a single-use ticket
 * (`authorizeSandboxWebSocket`). The URL carries no credential (CASA ADA
 * 2.1.1). Dial `new WebSocket(target.url, target.protocols)`, and resolve it
 * once per dial: a ticket opens one socket.
 *
 * `opts.wake` marks the attach as USER-INITIATED (the panel opened, or a person
 * pressed a control). A parked sandbox refuses the upgrade with 503, which the
 * browser can only surface as close code 1006 — so without this marker the
 * terminal reconnects forever against a box that nothing in the loop will ever
 * wake. The API resumes a stopped box only for a marked attach
 * (`shouldWakeStoppedSandboxForWsAttach`). The wake is asynchronous: the row
 * stays `stopped` until the provider confirms the box, so a caller keeps the
 * marker on its retries until the attach opens, and drops it after that. A
 * socket that later drops because the box parked must not resurrect it.
 */
export async function getKortixPtyWebSocket(
  ptyId: string,
  baseUrl: string,
  opts?: { wake?: boolean },
): Promise<SandboxWebSocketTarget> {
  const connectUrl = `${ptySocketBase(baseUrl)}/kortix/pty/${encodeURIComponent(ptyId)}/connect`;
  return authorizeSandboxWebSocket(opts?.wake ? `${connectUrl}?wake=1` : connectUrl);
}

/**
 * @deprecated Use `getKortixPtyWebSocket(ptyId, baseUrl, opts)` and dial
 * `new WebSocket(target.url, target.protocols)`. The API refuses every
 * credential in a WebSocket URL with 426 (CASA ADA 2.1.1), so this name
 * rejects. Kept permanently.
 */
export async function getKortixPtyWebSocketUrl(
  _ptyId: string,
  _baseUrl: string,
  _opts?: { wake?: boolean },
): Promise<string> {
  throw new Error(
    'getKortixPtyWebSocketUrl: the Kortix API refuses a credential in a WebSocket URL. ' +
      'Use getKortixPtyWebSocket(ptyId, baseUrl) and dial new WebSocket(target.url, target.protocols).',
  );
}

/** The `ws:`/`wss:` base of a runtime URL; `wss:` on an https page, which blocks `ws:` as mixed content. */
function ptySocketBase(baseUrl: string): string {
  const base = sandboxBaseUrl(baseUrl);
  try {
    const parsed = new URL(base);
    if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
    else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
    if (typeof window !== 'undefined' && window.location.protocol === 'https:' && parsed.protocol === 'ws:') {
      parsed.protocol = 'wss:';
    }
    return stripTrailingSlashes(parsed.toString());
  } catch {
    return base.replace('https://', 'wss://').replace('http://', 'ws://');
  }
}

// ── Attach-side rules, shared by every host that owns a PTY socket ─────────
//
// Both of these ran on raw bytes and raw close frames in three places at once —
// `packages/ui/src/terminal/pty-connection.ts`,
// `apps/cli/src/commands/sessions-shell.ts`, and
// `apps/tui/src/features/terminal/pty-session.ts` — because the SDK owned the
// REST half of the terminal and none of the socket half. Three copies of a
// close classifier is three chances to reconnect forever against a PTY id the
// daemon has forgotten.

/**
 * What a PTY socket close means for the owner of the attach.
 *
 * - `ended` — the shell exited. Show it and stop.
 * - `reconnect` — transport loss. The same PTY id is still valid; dial again.
 * - `replace` — the daemon no longer owns this PTY id. Reconnecting can never
 *   succeed; mint a new terminal.
 */
export type PtyCloseAction = 'ended' | 'reconnect' | 'replace';

/**
 * Classify a PTY socket close.
 *
 * The close CODE alone cannot answer this. An intermediary normalizes the code
 * to 1000 on a failed upstream — the historical behaviour behind the
 * user-visible "terminal died and never came back" — so the reason string and
 * the "did an error event fire" flag carry the truth, and a code that is not
 * 1000 only ever adds to it.
 *
 * Order matters: a forgotten PTY id outranks everything, because no amount of
 * reconnecting brings it back.
 */
export function classifyPtyClose(input: {
  code: number;
  reason: string;
  hadError: boolean;
}): PtyCloseAction {
  const reason = input.reason.trim().toLowerCase();

  // The daemon registry is intentionally process-local. A runtime restart, an
  // old persisted tab, or a create/attach race can leave a client holding an
  // id that can never succeed by reconnecting. The owner must mint a new PTY.
  if (reason.includes('pty not found')) return 'replace';

  // A clean shell exit is terminal. Everything that indicates transport loss
  // stays reconnectable even when the code has been normalized to 1000.
  if (reason.includes('pty exited')) return 'ended';
  if (
    input.hadError ||
    reason.includes('idle timeout') ||
    reason.includes('upstream error') ||
    input.code !== 1000
  ) {
    return 'reconnect';
  }

  return 'ended';
}

const ESC = '\x1b';
const BEL = '\x07';
const NUL = '\x00';
/** String Terminator: BEL, or ESC followed by a backslash. */
const ST = `(?:${BEL}|${ESC}\\\\)`;

/**
 * Shell-integration noise that no VT emulator is meant to render literally.
 *
 * The sandbox daemon's shell hooks emit OSC 697 plus a BARE `{"cursor":N}` JSON
 * payload — and the bare payload is not an escape sequence, so an emulator
 * prints it. The rest are capability-query REPLIES (DA, DECRQM, OSC colour)
 * echoed back at an idle prompt.
 *
 * Built with `new RegExp` rather than literals so the control bytes stay named
 * constants — a literal ESC inside a regex is unreadable.
 */
const PTY_NOISE: readonly RegExp[] = [
  new RegExp(`${ESC}\\]697;[^${BEL}${ESC}]*${ST}`, 'g'),
  new RegExp(`${NUL}?\\{"cursor":\\d+\\}`, 'g'),
  new RegExp(`${ESC}\\][0-9]+;rgb:[0-9a-fA-F/]+${ST}`, 'g'),
  new RegExp(`${ESC}\\]4;[0-9]+;rgb:[0-9a-fA-F/]+${ST}`, 'g'),
  new RegExp(`${ESC}\\[\\??[0-9;]*\\$y`, 'g'),
  new RegExp(`${ESC}\\[\\d+;\\d+R`, 'g'),
  new RegExp(`${ESC}\\[\\?[0-9;]*c`, 'g'),
];

/**
 * Strip shell-integration noise from one chunk of PTY output.
 *
 * Deliberately narrow: it runs on every byte of the user's live shell, so
 * over-stripping is worse than the noise it removes. Colour, cursor motion,
 * and clear-screen sequences pass through untouched.
 */
export function sanitizePtyChunk(chunk: string): string {
  let text = chunk;
  for (const pattern of PTY_NOISE) text = text.replace(pattern, '');
  return text;
}

/** Grouped namespace for ergonomic use (also available as named exports). */
export const kortixPty = {
  list: listKortixPty,
  create: createKortixPty,
  update: updateKortixPty,
  remove: removeKortixPty,
  webSocketUrl: getKortixPtyWebSocketUrl,
};
