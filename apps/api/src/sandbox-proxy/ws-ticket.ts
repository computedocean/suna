/**
 * The credential a browser WebSocket to a sandbox port carries, in a header.
 *
 * A browser cannot put an `Authorization` header on a WebSocket, so the PTY
 * terminal, the voice call and the Chrome bridge used to send the session
 * token as `?token=`, then this ticket as `?ws_ticket=`. A URL reaches proxy
 * logs, history and error reports (CASA ADA 2.1.1). Each of them now trades its
 * bearer for a ticket first (`POST /v1/p/ws-ticket`, `routes/ws-ticket.ts`) and
 * offers it as the `kortix.ws-ticket.<ticket>` subprotocol, in the
 * `Sec-WebSocket-Protocol` request header
 * (`@kortix/api-contract/websocket-auth`). The API refuses either in a URL.
 *
 * A ticket is a signed preview session (`preview-session.ts`) with its own
 * signing purpose, so it can never be used as a preview cookie or a preview
 * navigation ticket, and they can never be used as one. It names one sandbox,
 * one port and one caller, lives 60 seconds, and opens one socket.
 */
import { randomUUID } from 'crypto';
import type { PreviewPrincipal } from './preview-auth';
import { sandboxHostLabel } from './preview-hosts';
import { mintPreviewSession, verifyPreviewSession, type PreviewSession } from './preview-session';

export const WS_TICKET_TTL_SECONDS = 60;

export type WsTicketSession = Extract<PreviewSession, { kind: 'principal' }>;

/** A ticket for `principal` to open one WebSocket to `sandboxId`:`port`. */
export function mintWsTicket(principal: PreviewPrincipal, sandboxId: string, port: number): string {
  return mintPreviewSession(
    {
      kind: 'principal',
      sandboxLabel: sandboxHostLabel(sandboxId),
      sandboxId,
      port,
      userId: principal.userId,
      principalKind: principal.principalKind,
      // A non-null session id means the credential is the sandbox's own token.
      callerSessionId: principal.sessionId,
      sandboxAuthored: principal.sessionId !== null,
      ...(principal.adminMfaVerified ? { adminMfaVerified: true } : {}),
      jti: randomUUID(),
    },
    WS_TICKET_TTL_SECONDS,
    'ws-ticket',
  );
}

// replica-local: the ticket ids this process has redeemed, each until its
// expiry. A ticket is single-use per API process. A replay on another API
// task inside the same 60 seconds is not detected: it would need a store
// shared by every task, and the ticket is already short-lived, bound to one
// sandbox and port, and redacted from every log line.
const redeemed = new Map<string, number>();

/** Drop expired ids from the oldest end. Redemption order is close to expiry order, so a stale id outlives its ticket by at most one TTL. */
function pruneRedeemed(nowSeconds: number): void {
  for (const [jti, exp] of redeemed) {
    if (exp > nowSeconds) break;
    redeemed.delete(jti);
  }
}

/**
 * The session a ticket grants on `sandboxId`:`port`, or null when the ticket
 * is forged, expired, for another sandbox or port, or already used.
 */
export function redeemWsTicket(value: string, sandboxId: string, port: number): WsTicketSession | null {
  const session = verifyPreviewSession(value, { sandboxLabel: sandboxHostLabel(sandboxId), port }, 'ws-ticket');
  // The label is lower-cased; the id the ticket was minted for must match exactly.
  if (!session || session.kind !== 'principal' || session.sandboxId !== sandboxId || !session.jti) return null;
  pruneRedeemed(Math.floor(Date.now() / 1000));
  if (redeemed.has(session.jti)) return null;
  redeemed.set(session.jti, session.exp);
  return session;
}
