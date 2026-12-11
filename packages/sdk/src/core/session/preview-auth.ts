/**
 * Preview-proxy cookie exchange (side-effecting).
 *
 * `preview.ts` next door is pure — it only decides endpoints and token rules.
 * This module performs the actual `POST /…/p/auth` that mints the
 * `__preview_session` cookie, so the two concerns stay separable and the pure
 * helpers remain trivially testable.
 *
 * Two callers need this, for different reasons:
 *   - `react/use-authenticated-preview-url` — keeps an iframe's cookie warm on
 *     an interval while a preview is mounted.
 *   - opening a workspace file in a real browser tab — a one-shot mint, because
 *     nothing has necessarily rendered a preview for that sandbox yet, so no
 *     cookie may exist at click time.
 *
 * Without the one-shot case, "open in a new tab" can only hand the browser
 * bytes it already has (a `blob:` URL), which is not an address: it cannot be
 * reloaded, bookmarked, or sent to anyone.
 */

import { backendApi } from '../http/api-client';
import { getAuthToken } from '../http/auth';
import { platformConfig } from '../http/config';
import { buildPreviewAuthEndpoint, isSubdomainPreviewUrl } from './preview';
import { shouldAttachPreviewToken } from './preview-origin-trust';
import { kortixWebSocketProtocols, WS_URL_CREDENTIAL_PARAMS } from './websocket-auth';

/**
 * Mint the `__preview_session` cookie for `previewUrl`'s proxy origin.
 *
 * Resolves `true` when the cookie was (re)issued, `false` when the URL is not a
 * trusted preview-proxy URL, no token is available, or the exchange failed.
 * Never throws — callers treat a false as "proceed and let the proxy answer",
 * matching how the interval refresh in `use-authenticated-preview-url` already
 * tolerates a failed refresh.
 */
export async function ensurePreviewSessionCookie(
  previewUrl: string,
  options: { serverUrl?: string } = {},
): Promise<boolean> {
  // The configured backend is the trusted origin when the caller names none.
  const authEndpoint = buildPreviewAuthEndpoint(
    previewUrl,
    options.serverUrl || platformConfig().backendUrl || undefined,
  );
  if (!authEndpoint) return false;

  const token = await getAuthToken();
  if (!token) return false;

  try {
    const response = await fetch(authEndpoint, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * The URL a caller should actually open for `previewUrl`, having given it a
 * credential the destination will accept.
 *
 * The two preview forms take credentials in different ways, and using the wrong
 * one fails silently — which is exactly what happened before this existed:
 * `ensurePreviewSessionCookie` returns false for an ORIGIN URL (there is no
 * `/v1/p/` path to derive an auth endpoint from), so "open in a new tab" opened
 * the origin with no cookie and no token, and the person landed on the sign-in
 * gate instead of their file.
 *
 *   - Preview ORIGIN (`{env}-p{port}-{sandbox}.{domain}`, or the localhost
 *     form): the API's `__preview_session` cookie is host-scoped and can never
 *     reach it, so the credential is exchanged for a short-lived `?preview_ticket`. The
 *     proxy exchanges it for a host cookie and strips it from the address bar.
 *   - Path proxy (`/v1/p/{sandbox}/{port}/…`): same origin as the API, so the
 *     cookie works; mint it and return the URL untouched.
 *
 * Ticket exchange failures reject without exposing the bearer. With no token, for a URL that is not a preview at all, or for
 * a preview-shaped host this deployment does not serve, the input is returned
 * unchanged — the destination then answers for itself, which
 * is more honest than fabricating a URL that cannot work.
 */
export async function authorizePreviewUrl(
  previewUrl: string,
  options: { serverUrl?: string } = {},
): Promise<string> {
  if (isSubdomainPreviewUrl(previewUrl)) {
    // The shape alone proves nothing: only an origin this deployment serves
    // may receive the credential. Anything else opens bare.
    if (!(await shouldAttachPreviewToken(previewUrl, options))) return previewUrl;
    const token = await getAuthToken();
    if (!token) return previewUrl;
    const response = await backendApi.post<{ ticket: string }>('/p/ticket', { preview_url: previewUrl });
    const result = response.data;
    if (!response.success || !result || typeof result.ticket !== 'string' || !result.ticket) {
      throw new Error('Preview authorization failed');
    }
    const authorized = new URL(previewUrl);
    authorized.searchParams.delete('token');
    authorized.searchParams.set('preview_ticket', result.ticket);
    return authorized.toString();
  }
  await ensurePreviewSessionCookie(previewUrl, options);
  return previewUrl;
}

/** `/p/{sandboxId}/{port}` in a path-form sandbox port URL, or null. */
function sandboxPortOf(pathname: string): { sandboxId: string; port: number } | null {
  const match = pathname.match(/\/p\/([^/]+)\/(\d+)(?:\/|$)/);
  if (!match) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    return { sandboxId: decodeURIComponent(match[1]!), port };
  } catch {
    return null;
  }
}

/**
 * What a WebSocket to a sandbox port dials: `new WebSocket(target.url, target.protocols)`.
 * The URL carries no credential; the subprotocols carry it.
 */
export interface SandboxWebSocketTarget {
  /** The socket URL, with no credential in it. */
  url: string;
  /** The subprotocols to offer: `kortix.v1` and the single-use ticket. Empty without a credential. */
  protocols: string[];
}

/**
 * The URL and subprotocols a WebSocket to a sandbox port
 * (`…/p/{sandbox}/{port}/…`, `ws:` or `wss:`) dials, with a credential the API
 * accepts on the upgrade.
 *
 * A browser cannot put an `Authorization` header on a WebSocket, and a
 * credential in a URL reaches proxy logs and history (CASA ADA 2.1.1). So the
 * bearer goes to the configured backend in a `POST /p/ws-ticket` header, and
 * the socket offers the answer as a subprotocol (`kortix.ws-ticket.<ticket>`,
 * valid 60 seconds, for this sandbox and port, ONE socket). The API selects
 * `kortix.v1` and refuses any credential in the URL with 426. Call this once
 * per dial, never cache the result.
 *
 * - `options.daemonTicket`: the sandbox daemon's own ticket for a path that
 *   needs one (the Kortix in Chrome bridge), offered as a subprotocol too.
 * - No token: the URL with no protocols; the API answers 401.
 * - A URL that names no sandbox port is returned as it is, with no protocols.
 * - A refused mint, or an API without the ticket route, rejects. A credential
 *   never goes in the URL.
 */
export async function authorizeSandboxWebSocket(
  socketUrl: string,
  options: { daemonTicket?: string } = {},
): Promise<SandboxWebSocketTarget> {
  let url: URL;
  try {
    url = new URL(socketUrl);
  } catch {
    return { url: socketUrl, protocols: [] };
  }
  const target = sandboxPortOf(url.pathname);
  if (!target) return { url: socketUrl, protocols: [] };

  for (const name of WS_URL_CREDENTIAL_PARAMS) url.searchParams.delete(name);
  const token = await getAuthToken();
  if (!token) return { url: url.toString(), protocols: [] };

  const response = await backendApi.post<{ ticket: string }>(
    '/p/ws-ticket',
    { sandbox_id: target.sandboxId, port: target.port },
    { showErrors: false },
  );
  const ticket = response.data?.ticket;
  if (!response.success || typeof ticket !== 'string' || !ticket) {
    throw response.error ?? new Error('WebSocket authorization failed');
  }
  return {
    url: url.toString(),
    protocols: kortixWebSocketProtocols({ wsTicket: ticket, daemonTicket: options.daemonTicket }),
  };
}

/**
 * @deprecated Use `authorizeSandboxWebSocket(url)` and dial
 * `new WebSocket(target.url, target.protocols)`. The API refuses every
 * credential in a WebSocket URL with 426 (CASA ADA 2.1.1), so this name
 * rejects and mints nothing. Kept permanently.
 */
export async function authorizeSandboxWebSocketUrl(_socketUrl: string): Promise<string> {
  throw new Error(
    'authorizeSandboxWebSocketUrl: the Kortix API refuses a credential in a WebSocket URL. ' +
      'Use authorizeSandboxWebSocket(url) and dial new WebSocket(target.url, target.protocols).',
  );
}
