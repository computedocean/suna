/**
 * How a WebSocket to a sandbox port (`/v1/p/{sandbox_id}/{port}/…`) carries its
 * credentials: never in the URL (CASA ADA 2.1.1).
 *
 * A URL reaches proxy and load-balancer access logs, browser history and error
 * reports. A browser cannot set `Authorization` on a WebSocket, but it can set
 * `Sec-WebSocket-Protocol`: `new WebSocket(url, protocols)`. So a browser
 * offers the subprotocol list below, and the API reads the credentials from
 * that header, selects `KORTIX_WS_PROTOCOL` in its answer, and never forwards
 * the list upstream.
 *
 *   new WebSocket(url, [
 *     'kortix.v1',                       // selected by the API
 *     'kortix.ws-ticket.<ticket>',       // POST /v1/p/ws-ticket: 60 s, one socket
 *     'kortix.daemon-ticket.<ticket>',   // the sandbox daemon's own ticket, when the path needs one
 *   ])
 *
 * A native client (the CLI, the computer agent) sends `Authorization: Bearer`
 * and `X-Kortix-Daemon-Ticket` instead. The API passes the daemon ticket to the
 * sandbox in `X-Kortix-Daemon-Ticket`.
 *
 * Every ticket is base64url (with `.` between the payload and the signature),
 * so it is a valid RFC 6455 subprotocol token as it is.
 *
 * The API, `@kortix/sdk` and the Chrome extension hold byte-identical copies of
 * this file (`packages/sdk/src/core/session/websocket-auth.ts`,
 * `apps/chrome-extension/src/background/websocket-auth.ts`), kept equal by a
 * test next to each copy. So it imports nothing.
 */

/** The subprotocol the API selects. A client that sends a ticket protocol offers it too. */
export const KORTIX_WS_PROTOCOL = 'kortix.v1';
/** Prefix of the subprotocol that carries a WebSocket ticket from `POST /v1/p/ws-ticket`. */
export const KORTIX_WS_TICKET_PROTOCOL_PREFIX = 'kortix.ws-ticket.';
/** Prefix of the subprotocol that carries the sandbox daemon's own ticket (Chrome bridge, computer link). */
export const KORTIX_DAEMON_TICKET_PROTOCOL_PREFIX = 'kortix.daemon-ticket.';
/** The header a native client, and the API's leg to the sandbox, carry the daemon ticket in. */
export const KORTIX_DAEMON_TICKET_HEADER = 'X-Kortix-Daemon-Ticket';

/**
 * Query parameters that once carried a credential on a WebSocket to a sandbox
 * port. The API refuses an upgrade that carries any of them with HTTP 426
 * `client_update_required`, so no credential is ever accepted from a URL.
 */
export const WS_URL_CREDENTIAL_PARAMS = ['token', 'ws_ticket', 'ticket', 'access_token', 'preview_ticket'] as const;

/** An RFC 6455 subprotocol is an RFC 7230 token. */
const PROTOCOL_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** The credentials a client offered, read from its `Sec-WebSocket-Protocol` header. */
export interface KortixWebSocketProtocols {
  /** The client offered `KORTIX_WS_PROTOCOL`, so the API may select it. */
  offered: boolean;
  wsTicket: string | null;
  daemonTicket: string | null;
}

/** The subprotocol list a browser passes to `new WebSocket(url, protocols)`. */
export function kortixWebSocketProtocols(input: { wsTicket?: string | null; daemonTicket?: string | null }): string[] {
  const protocols = [KORTIX_WS_PROTOCOL];
  if (input.wsTicket) protocols.push(`${KORTIX_WS_TICKET_PROTOCOL_PREFIX}${input.wsTicket}`);
  if (input.daemonTicket) protocols.push(`${KORTIX_DAEMON_TICKET_PROTOCOL_PREFIX}${input.daemonTicket}`);
  for (const protocol of protocols) {
    if (!PROTOCOL_TOKEN.test(protocol)) throw new Error('A WebSocket ticket must be a subprotocol token (base64url)');
  }
  return protocols;
}

/** Read the Kortix credentials from a `Sec-WebSocket-Protocol` header. A second ticket of one kind is ignored. */
export function parseKortixWebSocketProtocols(header: string | null | undefined): KortixWebSocketProtocols {
  const result: KortixWebSocketProtocols = { offered: false, wsTicket: null, daemonTicket: null };
  for (const raw of (header ?? '').split(',')) {
    const protocol = raw.trim();
    if (protocol === KORTIX_WS_PROTOCOL) result.offered = true;
    else if (protocol.startsWith(KORTIX_WS_TICKET_PROTOCOL_PREFIX)) {
      result.wsTicket ??= protocol.slice(KORTIX_WS_TICKET_PROTOCOL_PREFIX.length) || null;
    } else if (protocol.startsWith(KORTIX_DAEMON_TICKET_PROTOCOL_PREFIX)) {
      result.daemonTicket ??= protocol.slice(KORTIX_DAEMON_TICKET_PROTOCOL_PREFIX.length) || null;
    }
  }
  return result;
}

/** The credential query parameters a URL carries, by name. Never their values. */
export function webSocketUrlCredentialParams(search: URLSearchParams): string[] {
  return WS_URL_CREDENTIAL_PARAMS.filter((name) => search.has(name));
}
