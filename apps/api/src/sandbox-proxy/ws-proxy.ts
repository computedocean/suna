// ════════════════════════════════════════════════════════════════════════════
// Preview WebSocket reverse-proxy
//
// The path-based preview proxy (`/v1/p/{sandboxId}/{port}/*`) is an HTTP-only
// reverse proxy (see forward/). Browser WebSocket clients — today the
// xterm PTY terminal — need a real upgrade, which Hono/`fetch()` can't do; the
// upgrade has to happen at the `Bun.serve()` level.
//
// This module:
//   1. authenticates the upgrade. No credential is ever read from the URL
//      (CASA ADA 2.1.1). A browser cannot set an Authorization header on a
//      WebSocket, so it offers its single-use ticket from `POST /v1/p/ws-ticket`
//      (ws-ticket.ts) as a `Sec-WebSocket-Protocol` entry
//      (`@kortix/api-contract/websocket-auth`). A native client (the CLI) sends
//      `Authorization: Bearer`. An upgrade with a credential in its URL is
//      refused with 426 `client_update_required`.
//   2. resolves the upstream WS URL + headers (provider preview link + service
//      key + signed user-context + the daemon's own ticket), and
//   3. pipes bytes both ways once Bun upgrades the client socket.
//
// Every terminal uses the daemon's own PTY, `/kortix/pty/{id}/connect` on 8000.
// ════════════════════════════════════════════════════════════════════════════

import {
  KORTIX_DAEMON_TICKET_HEADER,
  KORTIX_WS_PROTOCOL,
  parseKortixWebSocketProtocols,
  WS_URL_CREDENTIAL_PARAMS,
  webSocketUrlCredentialParams,
} from '@kortix/api-contract/websocket-auth';
import { authenticatePreviewPrincipalDetailed } from './preview-auth';
import { bindPreviewResource, bindPreviewSession, previewActorFields } from './preview-audit';
import { redeemWsTicket } from './ws-ticket';
import { bindAuditPrincipal } from '../shared/audit-scope';
import { bearerToken } from '../shared/bearer-token';
import { resolvePreviewWsUpstream } from './forward';
import { invalidatePreviewLink, resolveSandboxIngress } from './backend';
import { establishPreviewSession, resolvePreviewRequest, sessionFromCookies } from './preview-origin';
import { onSpaceAccessBust } from '../shared/space-access';
import { recheckStreamAccess } from '../shared/stream-access-recheck';
import { isTerminalInputFrame } from './terminal-input';
import { computerCredentialOf, prepareComputerLinkUpgrade } from './computer-link-socket';
import { refusesNonComputerLink } from './computer-link-path';

/**
 * How often the proxy pings BOTH legs of a preview WebSocket.
 *
 * A terminal is idle by nature: a shell sitting at its prompt emits nothing,
 * and a user reading output types nothing. Measured on a real Platinum box, the
 * API→sandbox leg is dropped after exactly 60 s with no bytes on it — the
 * browser can only render that as close code `1006`, which is the
 * "Connection closed (1006)" / "Reconnecting in Ns (code 1006)" ladder users
 * hit on every environment, once a minute, forever.
 *
 * Nothing else on this path can fix it. The daemon does not ping, the browser
 * does not ping, and no data byte may be injected in either direction: an
 * upstream byte is typed into the user's shell and a downstream byte is printed
 * into their terminal. A WebSocket PING is a control frame — it keeps the
 * connection non-idle at every hop and is invisible to xterm and to the PTY.
 *
 * 25 s clears the 60 s provider-edge cut with two pings to spare, and also
 * clears Cloudflare's ~100 s WebSocket idle timeout on the browser leg.
 */
export const PREVIEW_WS_KEEPALIVE_MS = 25_000;

/** The sandbox daemon's port: the only upstream the daemon's own ticket is passed to. */
const DAEMON_PORT = 8000;

/** Per-connection state stashed on the upgraded socket's `data`. */
export interface PreviewWsData {
  type: 'preview-ws';
  url: string;
  headers: Record<string, string>;
  /**
   * The subprotocol the API selects in its 101 answer: `kortix.v1` when the
   * client offered it. A browser fails a socket whose answer names no protocol
   * after it offered some, and the ticket protocols are never echoed.
   */
  protocol?: string;
  /** Cache identity for refreshing a refused upstream handshake. */
  ingress?: { sandboxId: string; port: number };
  // Populated in the `open` handler once the upstream socket exists.
  upstream?: WebSocket;
  ready?: boolean;
  queue?: Array<string | Buffer | ArrayBuffer | Uint8Array>;
  /** Interval that pings both legs — see PREVIEW_WS_KEEPALIVE_MS. */
  keepalive?: ReturnType<typeof setInterval>;
  /** The connect-time session gate, asked again while the socket is open. */
  accessCheck?: () => Promise<boolean>;
  /** Stops the periodic re-check. */
  stopAccessRecheck?: () => void;
  /**
   * Set on a person's terminal socket. Called for each input frame the client
   * sends: it extends the sandbox deadline and never throws.
   */
  onTerminalInput?: () => void;
}

// replica-local: the open preview sockets of this process, so a membership
// change re-checks them at once (`bustSpaceAccess` reaches every replica over
// LISTEN/NOTIFY; without it, another replica re-checks within 60 s).
const openPreviewSockets = new Set<ServerWs>();
const revokePreviewWs = (ws: ServerWs) => {
  stopPreviewWsAccessRecheck(ws.data);
  try { ws.close(4403, 'access revoked'); } catch {}
  try { ws.data.upstream?.close(); } catch {}
};

/**
 * Re-check the socket pair's access every 60 s and close both legs with 4403
 * once it is gone: removal from the session's private channel, a revoked
 * share. Checked at connect only, a terminal outlived the removal.
 */
export function armPreviewWsAccessRecheck(ws: ServerWs): void {
  const check = ws.data.accessCheck;
  if (!check) return;
  stopPreviewWsAccessRecheck(ws.data);
  openPreviewSockets.add(ws);
  // The fail-closed rule lives in the check (`sessionStreamAccessCheck`): a
  // failed read closes a private channel's session only. A check that still
  // throws keeps the socket, as an SSE stream does.
  const stop = recheckStreamAccess(check, () => revokePreviewWs(ws));
  ws.data.stopAccessRecheck = () => {
    stop();
    openPreviewSockets.delete(ws);
  };
}

/** Stop the re-check. Idempotent. */
export function stopPreviewWsAccessRecheck(state: PreviewWsData): void {
  state.stopAccessRecheck?.();
  state.stopAccessRecheck = undefined;
}

/** Ask every open socket of this replica again now; close the ones that lost access. */
export async function recheckOpenPreviewWs(): Promise<void> {
  await Promise.all(
    [...openPreviewSockets].map(async (ws) => {
      // Only a definite "no" closes; see `armPreviewWsAccessRecheck`.
      const allowed = await ws.data.accessCheck?.().catch(() => true);
      if (allowed === false) revokePreviewWs(ws);
    }),
  );
}

onSpaceAccessBust(() => void recheckOpenPreviewWs());

/** Minimal shape of the Bun server WebSocket we touch. */
interface ServerWs {
  data: PreviewWsData;
  send: (data: string | ArrayBufferView | ArrayBuffer) => void;
  close: (code?: number, reason?: string) => void;
  /** Bun's ServerWebSocket sends a PING control frame. */
  ping?: (data?: string | ArrayBufferView | ArrayBuffer) => void;
}

/**
 * Ping both legs once. Exported so the keepalive is unit-tested without a
 * socket pair: it must ping the CLIENT and the UPSTREAM, and a throw on one leg
 * must not stop the other.
 */
export function pingPreviewWsLegs(ws: ServerWs): void {
  try {
    ws.ping?.();
  } catch {
    // A socket that rejects a ping is closing; its own close handler cleans up.
  }
  const upstream = ws.data.upstream as (WebSocket & { ping?: () => void }) | undefined;
  if (!upstream || upstream.readyState !== WebSocket.OPEN) return;
  try {
    upstream.ping?.();
  } catch {
    // Same: the upstream close handler tears the pair down.
  }
}

/** Stop the keepalive. Idempotent — both close paths call it. */
export function stopPreviewWsKeepalive(state: PreviewWsData): void {
  if (!state.keepalive) return;
  clearInterval(state.keepalive);
  state.keepalive = undefined;
}

/** True when the path is a path-based preview route eligible for WS proxying. */
export function matchPreviewWsPath(
  pathname: string,
): { sandboxId: string; port: number; remainingPath: string } | null {
  const m = pathname.match(/^\/v1\/p\/([^/]+)\/(\d+)(\/.*)?$/);
  if (!m) return null;
  const sandboxId = m[1];
  if (sandboxId === 'auth' || sandboxId === 'share') return null;
  const port = parseInt(m[2], 10);
  if (Number.isNaN(port) || port < 1 || port > 65535) return null;
  return { sandboxId, port, remainingPath: m[3] || '/' };
}

/** Why an upgrade was refused: the HTTP status, a message, and a machine-readable code when there is one. */
export type PreviewWsRefusal = { ok: false; status: number; message: string; code?: string };

/**
 * The answer to an upgrade that carries a credential in its URL. Only a client
 * built before the credentials moved to headers sends one: desktop, CLI and
 * Chrome extension builds from before this change. 426 and the code tell a
 * current client what happened; an old browser client sees only a failed
 * socket, so the CLI and the extension are also told at their next REST call or
 * control-socket sign-in (`cli-min-version.ts`, `chrome/ws.ts`).
 */
export function credentialInUrlRefusal(params: readonly string[]): PreviewWsRefusal {
  return {
    ok: false,
    status: 426,
    code: 'client_update_required',
    message:
      `This Kortix app sent a credential in the WebSocket URL (${params.join(', ')}). ` +
      'This server accepts credentials only in headers. Update the app: kortix update for the CLI, ' +
      'chrome://extensions → Update for Kortix in Chrome, Kortix → Check for Updates for the desktop app.',
  };
}

/**
 * Authenticate + resolve everything needed to upgrade a preview WS.
 * On success returns the `data` payload to hand to `server.upgrade`.
 * On failure returns an HTTP status + message for the caller to respond with.
 *
 * No credential is read from the URL. An upgrade whose query carries any of
 * `WS_URL_CREDENTIAL_PARAMS` (`token`, `ws_ticket`, `ticket`, …) is refused
 * with 426 before anything else is read, so a URL credential can never open a
 * socket, even next to a valid header credential.
 *
 * Credentials, first match wins:
 *   1. A computer's machine credential (`Authorization: Bearer kortix_tnl_…`):
 *      the daemon's link path only.
 *   2. `Sec-WebSocket-Protocol: kortix.v1, kortix.ws-ticket.<ticket>` — a browser
 *      socket (PTY, voice, Chrome bridge). Single-use, 60 s, bound to this
 *      sandbox and port. A ticket that fails refuses the upgrade; it never
 *      falls through to another credential.
 *   3. `Authorization: Bearer` — a native client (the CLI port proxy and shell).
 *
 * The daemon's own ticket (Chrome bridge, computer link) arrives as
 * `kortix.daemon-ticket.<ticket>` or `X-Kortix-Daemon-Ticket`, and goes to the
 * daemon in `X-Kortix-Daemon-Ticket`.
 */
export async function preparePreviewWsUpgrade(
  url: URL,
  /** The upgrade's headers: `Sec-WebSocket-Protocol` for a browser, `Authorization` for a native client or a computer. */
  headers?: Headers,
): Promise<{ ok: true; data: PreviewWsData } | PreviewWsRefusal> {
  const match = matchPreviewWsPath(url.pathname);
  if (!match) return { ok: false, status: 404, message: 'not a preview route' };

  const { sandboxId, port, remainingPath } = match;
  // The PTY terminal: a shell into the sandbox. The validator names the
  // caller; this names the sandbox, so the owner sees who opened it.
  bindPreviewResource(sandboxId, port);

  const inUrl = webSocketUrlCredentialParams(url.searchParams);
  if (inUrl.length > 0) return credentialInUrlRefusal(inUrl);

  const offered = parseKortixWebSocketProtocols(headers?.get('sec-websocket-protocol'));
  const daemonTicket = offered.daemonTicket ?? (headers?.get(KORTIX_DAEMON_TICKET_HEADER)?.trim() || null);
  // Selected only when offered: a native client that offers nothing gets no protocol back.
  const protocol = offered.offered ? KORTIX_WS_PROTOCOL : undefined;

  // A computer's machine credential (`computer-link-socket.ts`): the daemon's
  // link path on 8000 only, refused as an invalid token anywhere else.
  const computer = computerCredentialOf(headers);
  if (computer) {
    const prepared = await prepareComputerLinkUpgrade({
      sandboxId,
      port,
      remainingPath,
      search: url.search,
      credential: computer,
      daemonTicket,
    });
    return prepared.ok && protocol ? { ok: true, data: { ...prepared.data, protocol } } : prepared;
  }

  if (offered.wsTicket !== null) {
    // A browser that sends a ticket and does not offer the protocol the API
    // selects would fail its own handshake; say why instead.
    if (!protocol) return { ok: false, status: 400, message: `offer the ${KORTIX_WS_PROTOCOL} subprotocol with the ticket` };
    const session = redeemWsTicket(offered.wsTicket, sandboxId, port);
    if (!session) return { ok: false, status: 401, message: 'unauthorized' };
    bindAuditPrincipal(
      previewActorFields({
        kind: session.principalKind,
        principalId: session.userId,
        sandboxAuthored: session.sandboxAuthored,
        method: 'ws_ticket',
        callerSessionId: session.callerSessionId,
      }),
    );
    return resolveUpgradeForPrincipal({
      sandboxId,
      port,
      remainingPath,
      search: url.search,
      userId: session.userId,
      callerSessionId: session.callerSessionId,
      sandboxAuthored: session.sandboxAuthored,
      adminMfaVerified: session.adminMfaVerified === true,
      daemonTicket,
      protocol,
    });
  }

  const principal = await authenticatePreviewPrincipalDetailed(bearerToken(headers?.get('Authorization')), sandboxId);
  if (!principal) return { ok: false, status: 401, message: 'unauthorized' };

  return resolveUpgradeForPrincipal({
    sandboxId,
    port,
    remainingPath,
    search: url.search,
    userId: principal.userId,
    callerSessionId: principal.sessionId,
    sandboxAuthored: principal.sandboxAuthored,
    adminMfaVerified: principal.adminMfaVerified,
    daemonTicket,
    protocol,
  });
}

/**
 * Upgrade a WebSocket that arrived on a preview ORIGIN.
 *
 * The path form authenticates with a ticket in `Sec-WebSocket-Protocol`
 * because a browser has nowhere else to put a credential. An app on its own
 * origin does not have that option at all: it
 * writes `new WebSocket('/hmr')`, and neither a header nor a query parameter is
 * reachable from that call — which is exactly why the origin proxy issues a
 * cookie. WebSocket handshakes are ordinary HTTP requests and carry it.
 *
 * Sandbox and port come from the Host header, so the whole path belongs to the
 * app; `/v1/p/...` means nothing here.
 */
export async function preparePreviewHostWsUpgrade(
  req: Request,
  url: URL,
): Promise<{ ok: true; data: PreviewWsData } | PreviewWsRefusal> {
  const resolved = resolvePreviewRequest(req, url);
  if (!resolved) return { ok: false, status: 404, message: 'not a preview host' };
  if (!resolved.verified) return { ok: false, status: 403, message: 'unsigned preview host' };
  const { target } = resolved;

  // A WebSocket handshake is a cross-site-capable, cookie-bearing request that
  // no CORS policy governs: evil.com can open one and the browser attaches the
  // `SameSite=None` preview cookie. Require the browser's own same-site answer.
  const wsSite = req.headers.get('sec-fetch-site');
  if (wsSite && wsSite !== 'same-origin' && wsSite !== 'none') {
    return { ok: false, status: 403, message: 'cross-site websocket to a preview' };
  }

  let session = await sessionFromCookies(req, target);
  if (!session) {
    // No cookie yet — accept the same one-shot credential the HTTP handshake
    // takes, so a client that opens a socket before any page load still works.
    const established = await establishPreviewSession(req, url, target);
    if ('refusal' in established) {
      return { ok: false, status: established.refusal.status, message: established.refusal.message };
    }
    session = established.session;
  }
  bindPreviewSession(session);
  bindPreviewResource(session.sandboxId, target.port);
  if (session.kind !== 'principal') {
    // A public share is a read-only view of an artifact, not a socket.
    return { ok: false, status: 403, message: 'websocket not available on a shared preview' };
  }

  return resolveUpgradeForPrincipal({
    sandboxId: session.sandboxId,
    port: target.port,
    remainingPath: url.pathname || '/',
    search: url.search,
    userId: session.userId,
    callerSessionId: session.callerSessionId,
    sandboxAuthored: session.sandboxAuthored,
    adminMfaVerified: session.adminMfaVerified === true,
  });
}

/** Shared tail of both upgrade paths: pick the upstream port and resolve it. */
async function resolveUpgradeForPrincipal(input: {
  sandboxId: string;
  port: number;
  remainingPath: string;
  search: string;
  userId: string;
  callerSessionId: string | null;
  sandboxAuthored: boolean;
  /** A browser session at aal2 (the ticket's or cookie's claim): the admin override. */
  adminMfaVerified: boolean;
  /** The daemon's own ticket (Chrome bridge): passed to the daemon port in `X-Kortix-Daemon-Ticket`. */
  daemonTicket?: string | null;
  /** The subprotocol to select in the 101 answer. */
  protocol?: string;
}): Promise<{ ok: true; data: PreviewWsData } | PreviewWsRefusal> {
  const { sandboxId, port, remainingPath, userId, callerSessionId } = input;

  // The daemon's link socket belongs to a person's computer alone.
  if (refusesNonComputerLink(port, remainingPath)) {
    return { ok: false, status: 403, message: 'only a computer may link' };
  }

  // Every upgrade, the daemon's own `/kortix/pty` included, is proxied against
  // the port the client addressed.
  const upstreamPort = port;

  // The daemon authenticates the upstream leg through the provider ingress
  // headers. A credential never reaches this point in the query (refused
  // above); the names are dropped anyway, so none can ever be forwarded.
  const upstreamQuery = new URLSearchParams(input.search);
  // `wake=1` is OUR resume signal (see shouldWakeStoppedSandboxForWsAttach) and
  // means nothing to the daemon — strip it with the credentials.
  const wakeRequested = upstreamQuery.get('wake') === '1';
  for (const own of [...WS_URL_CREDENTIAL_PARAMS, 'public_share', 'wake']) upstreamQuery.delete(own);
  const queryString = upstreamQuery.toString() ? `?${upstreamQuery.toString()}` : '';

  try {
    const upstream = await resolvePreviewWsUpstream({
      sandboxId,
      upstreamPort,
      userId,
      remainingPath,
      queryString,
      callerSessionId,
      // A PreviewPrincipal's sessionId is the SANDBOX's own token binding, never
      // a Supabase login id — so it is also the correct agent binding.
      boundCredentialSessionId: callerSessionId,
      wakeRequested,
      sandboxAuthored: input.sandboxAuthored,
      adminMfaVerified: input.adminMfaVerified,
    });
    if (!upstream.ok) {
      return { ok: false, status: upstream.status, message: upstream.message };
    }
    // The daemon reads its own ticket from a header, never from the URL. Only
    // the daemon port gets it: an app on another port never sees it.
    const upstreamHeaders = input.daemonTicket && upstreamPort === DAEMON_PORT
      ? { ...upstream.headers, [KORTIX_DAEMON_TICKET_HEADER]: input.daemonTicket }
      : upstream.headers;
    return {
      ok: true,
      data: {
        type: 'preview-ws', url: upstream.url, headers: upstreamHeaders,
        ...(input.protocol ? { protocol: input.protocol } : {}),
        ingress: { sandboxId, port: upstreamPort },
        accessCheck: upstream.accessCheck,
        onTerminalInput: upstream.onTerminalInput,
      },
    };
  } catch (err) {
    console.warn('[PREVIEW-WS] upstream resolve failed:', (err as Error)?.message || err);
    return { ok: false, status: 502, message: 'failed to resolve sandbox upstream' };
  }
}

// Preserve meaningful standard close codes, but never emit reserved wire-only
// values (1005/1006) or an arbitrary invalid number.
export function sanitizePreviewWsCloseCode(code: number | undefined): number {
  // 1004/1005/1006/1015 are reserved and cannot be emitted on the wire. Keep
  // every other standard close code intact so clients can distinguish a clean
  // shell exit from an upstream restart/server failure. Unknown values use a
  // stable application code instead of being disguised as a normal 1000 close.
  if (
    typeof code === 'number' &&
    ((code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
      (code >= 3000 && code <= 4999))
  ) {
    return code;
  }
  return 4500;
}

// ── Byte-piping handlers, wired into Bun.serve's `websocket` config ──────────

export const previewWsHandlers = {
  open(ws: ServerWs) {
    const state = ws.data;
    state.queue = [];
    state.ready = false;
    const invalidateFailedHandshake = () => {
      if (!state.ready && state.ingress) {
        invalidatePreviewLink(state.ingress.sandboxId, state.ingress.port);
      }
    };

    let upstream: WebSocket;
    try {
      // Bun extends the WebSocket constructor with a `headers` option so we can
      // forward the provider preview token / service key / signed user-context.
      upstream = new WebSocket(state.url, { headers: state.headers } as any);
    } catch (err) {
      invalidateFailedHandshake();
      console.warn('[PREVIEW-WS] upstream connect threw:', (err as Error)?.message || err);
      try { ws.close(1011, 'upstream connect failed'); } catch {}
      return;
    }

    upstream.binaryType = 'arraybuffer';
    state.upstream = upstream;
    armPreviewWsAccessRecheck(ws);

    upstream.onopen = () => {
      state.ready = true;
      const queued = state.queue ?? [];
      state.queue = [];
      for (const msg of queued) {
        try { upstream.send(msg as any); } catch {}
      }
      // Armed only once the pair is actually established — a ping before the
      // upstream opens has nothing to keep alive.
      stopPreviewWsKeepalive(state);
      state.keepalive = setInterval(() => pingPreviewWsLegs(ws), PREVIEW_WS_KEEPALIVE_MS);
    };

    upstream.onmessage = (ev: MessageEvent) => {
      try { ws.send(ev.data as any); } catch {}
    };

    upstream.onclose = (ev: CloseEvent) => {
      invalidateFailedHandshake();
      stopPreviewWsKeepalive(state);
      stopPreviewWsAccessRecheck(state);
      try { ws.close(sanitizePreviewWsCloseCode(ev.code), (ev.reason || '').slice(0, 120)); } catch {}
    };

    upstream.onerror = () => {
      invalidateFailedHandshake();
      stopPreviewWsKeepalive(state);
      stopPreviewWsAccessRecheck(state);
      try { ws.close(4502, 'upstream error'); } catch {}
    };
  },

  message(ws: ServerWs, message: string | Buffer) {
    const state = ws.data;
    const upstream = state.upstream;
    if (state.ready && upstream && upstream.readyState === WebSocket.OPEN) {
      try { upstream.send(message as any); } catch {}
    } else {
      (state.queue ??= []).push(message);
    }
    // After the frame is forwarded or queued: the observation never delays it.
    // Only client frames reach this handler, so terminal output extends nothing.
    if (state.onTerminalInput && isTerminalInputFrame(message)) state.onTerminalInput();
  },

  close(ws: ServerWs) {
    // The interval holds a reference to the socket pair. Leaving it armed after
    // a close leaks one timer per terminal the box has ever opened.
    stopPreviewWsKeepalive(ws.data);
    stopPreviewWsAccessRecheck(ws.data);
    try { ws.data.upstream?.close(); } catch {}
  },
};
