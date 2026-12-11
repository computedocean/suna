/**
 * Query parameters whose value is a credential, kept out of every log line
 * and error report. No WebSocket accepts a credential in its URL any more
 * (CASA ADA 2.1.1: the upgrade answers 426), but an old client still sends one
 * (`?token=`, `?ws_ticket=`, `?ticket=`), and its value must not sit in log
 * storage either. The same holds for OAuth-style `access_token` /
 * `refresh_token`, the one-shot `public_share` token, the one-time navigation
 * codes a browser exchanges for a cookie (`preview_ticket`, `__kortix_access`),
 * and the signed user context an API before 2026-12 put in a daemon socket's
 * query (`__kortix_user_context`).
 */
const SECRET_NAMES = [
  'ticket',
  'token',
  'access_token',
  'refresh_token',
  'public_share',
  'preview_ticket',
  'ws_ticket',
  '__kortix_access',
  '__kortix_user_context',
] as const;
/**
 * Request headers whose value is a credential. `Sec-WebSocket-Protocol`
 * carries a browser socket's ticket (`kortix.ws-ticket.<ticket>`), and
 * `X-Kortix-Daemon-Ticket` the daemon's own ticket.
 */
const SECRET_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-kortix-token',
  'x-api-key',
  'sec-websocket-protocol',
  'x-kortix-daemon-ticket',
  'x-kortix-user-context',
]);
const FILTERED = '[Filtered]';
const SECRET_PARAMS = new Set<string>(SECRET_NAMES);
/** Any `name=value` pair of a query: the decoded name decides, not its spelling. */
const QUERY_PAIR = /(^|[?&])([^=&#\s"'?]+)=[^&#\s"']*/g;
const REDACTED = '<redacted>';
const MAX_DEPTH = 8;

/**
 * True when a query parameter name, as the server reads it, is a credential.
 * The name is decoded the way `URLSearchParams` decodes it (`+` is a space,
 * then percent escapes) and case-folded, so `%74icket` and `TICKET` count; a
 * malformed escape is not a credential name.
 */
export function isSecretQueryParam(name: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(name.replace(/\+/g, ' '));
  } catch {
    return false;
  }
  return SECRET_PARAMS.has(decoded.toLowerCase());
}

/**
 * Routes whose next path segment is itself a credential: a setup, share, sign-in
 * or approval link, a signed asset URL, a device code. Its value never reaches a
 * log line or an error report either (`/v1/setup-links/secret/<redacted>`).
 */
const PATH_SECRET =
  /(\/v1\/(?:p\/public-share|p\/share|notifications\/device-token|approval-links|apps\/icons|artifacts\/s|channels\/(?:slack|teams)\/identity\/login|public\/responses|setup-links\/(?:connectors|secret)|tunnel\/device-auth)\/)([^/?#\s"']+)/g;

/**
 * `…?ticket=abc&x=1` → `…?ticket=<redacted>&x=1`, for every spelling of a credential name,
 * and `/v1/setup-links/secret/abc` → `/v1/setup-links/secret/<redacted>`. Any other text is unchanged.
 */
export function redactUrlSecrets(text: string): string {
  return text
    .replace(QUERY_PAIR, (match, lead: string, name: string) => (isSecretQueryParam(name) ? `${lead}${name}=${REDACTED}` : match))
    .replace(PATH_SECRET, (_match, prefix: string) => `${prefix}${REDACTED}`);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function scrub(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactUrlSecrets(value);
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    // A parsed query string as `[name, value]` pairs.
    if (value.length === 2 && typeof value[0] === 'string' && isSecretQueryParam(value[0])) return [value[0], REDACTED];
    return value.map((item) => scrub(item, depth + 1));
  }
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSecretQueryParam(key) && typeof item === 'string' ? REDACTED : scrub(item, depth + 1);
  }
  return out;
}

/**
 * A Sentry event or transaction with every ticket value replaced: the request
 * URL, its `query_string` (a string, an object or pairs), the transaction name,
 * span attributes and breadcrumbs.
 */
export function redactSentryRequestSecrets<T>(event: T): T {
  return scrub(event, 0) as T;
}

/** A Sentry event or transaction with every credential request header replaced, matched in any case. */
export function redactSentryRequestHeaders<T>(event: T): T {
  const headers = (event as { request?: { headers?: unknown } } | null)?.request?.headers;
  if (!headers || typeof headers !== 'object') return event;
  const record = headers as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (SECRET_HEADERS.has(key.toLowerCase()) && record[key]) record[key] = FILTERED;
  }
  return event;
}
