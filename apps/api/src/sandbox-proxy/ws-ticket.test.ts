/**
 * The WebSocket ticket (CASA ADA 2.1.1): a browser socket to a sandbox port
 * carries a 60-second, single-use ticket bound to one sandbox and port, in the
 * `Sec-WebSocket-Protocol` header, never the session token and never in the
 * URL. Covers the mint route and the upgrade's credential rules. The token
 * validators are covered by the preview-auth suites.
 */
import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const OWNER_TOKEN = 'owner-jwt';
const OWNED_SANDBOX = 'sbx-owned';

const realPreviewAuth = await import('./preview-auth');
const ownerPrincipal = (token: string | null | undefined, sandboxId: string) =>
  token === OWNER_TOKEN && sandboxId === OWNED_SANDBOX
    ? { userId: 'user-owner', sessionId: null, principalKind: 'user' as const, sandboxAuthored: false, adminMfaVerified: false }
    : null;
mock.module('./preview-auth', () => ({
  ...realPreviewAuth,
  authenticatePreviewPrincipalDetailed: async (token: string | null | undefined, sandboxId: string) =>
    ownerPrincipal(token, sandboxId),
  authenticatePreviewPrincipalResult: async (token: string | null | undefined, sandboxId: string) => {
    const principal = ownerPrincipal(token, sandboxId);
    return principal ? { principal } : { refusal: 'unauthorized' as const };
  },
}));

const realForward = await import('./forward');
mock.module('./forward', () => ({
  ...realForward,
  resolvePreviewWsUpstream: async (input: { remainingPath: string; queryString: string }) => ({
    ok: true as const,
    url: `wss://box.test${input.remainingPath}${input.queryString}`,
    headers: {},
  }),
}));

const { preparePreviewWsUpgrade } = await import('./ws-proxy');
const { previewWsTicket } = await import('./routes/ws-ticket');
const { mintPreviewSession } = await import('./preview-session');
const { sandboxHostLabel } = await import('./preview-hosts');

const app = new Hono().route('/v1/p/ws-ticket', previewWsTicket);

async function mint(body: unknown, token: string | null = OWNER_TOKEN): Promise<Response> {
  return app.request('/v1/p/ws-ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

async function ticketFor(sandboxId = OWNED_SANDBOX, port = 8000): Promise<string> {
  const res = await mint({ sandbox_id: sandboxId, port });
  expect(res.status).toBe(200);
  const { ticket } = (await res.json()) as { ticket: string };
  return ticket;
}

const ptyUrl = (query: string, sandboxId = OWNED_SANDBOX, port = 8000) =>
  new URL(`http://api.test/v1/p/${sandboxId}/${port}/kortix/pty/kpty_1/connect${query}`);

/** The headers a browser sends: `new WebSocket(url, ['kortix.v1', 'kortix.ws-ticket.<ticket>'])`. */
const offering = (ticket: string, extra: Record<string, string> = {}) =>
  new Headers({ 'Sec-WebSocket-Protocol': `kortix.v1, kortix.ws-ticket.${ticket}`, ...extra });

describe('POST /v1/p/ws-ticket', () => {
  test('refuses a caller without a bearer credential', async () => {
    const res = await mint({ sandbox_id: OWNED_SANDBOX, port: 8000 }, null);
    expect(res.status).toBe(401);
  });

  test('refuses a caller without access to the sandbox', async () => {
    expect((await mint({ sandbox_id: 'sbx-someone-else', port: 8000 })).status).toBe(401);
    expect((await mint({ sandbox_id: OWNED_SANDBOX, port: 8000 }, 'not-a-token')).status).toBe(401);
  });

  test('refuses a body without a sandbox and a valid port', async () => {
    expect((await mint({ port: 8000 })).status).toBe(400);
    expect((await mint({ sandbox_id: OWNED_SANDBOX, port: 0 })).status).toBe(400);
    expect((await mint({ sandbox_id: OWNED_SANDBOX, port: 65536 })).status).toBe(400);
    expect((await mint({ sandbox_id: `${OWNED_SANDBOX}/8000`, port: 8000 })).status).toBe(400);
  });

  test('mints a 60-second ticket that no cache keeps', async () => {
    const res = await mint({ sandbox_id: OWNED_SANDBOX, port: 8000 });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { ticket: string; expires_in: number };
    expect(body.expires_in).toBe(60);
    expect(body.ticket).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(body.ticket).not.toContain(OWNER_TOKEN);
  });
});

describe('the path-form WebSocket upgrade', () => {
  test('opens with a ticket in Sec-WebSocket-Protocol, selects kortix.v1, and the ticket never reaches the upstream', async () => {
    const ticket = await ticketFor();
    const res = await preparePreviewWsUpgrade(ptyUrl('?cursor=5'), offering(ticket));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.protocol).toBe('kortix.v1');
    const upstream = new URL(res.data.url);
    expect(upstream.searchParams.get('cursor')).toBe('5');
    expect(res.data.url).not.toContain(ticket);
    expect(JSON.stringify(res.data.headers)).not.toContain(ticket);
  });

  test('a ticket opens one socket only', async () => {
    const ticket = await ticketFor();
    expect((await preparePreviewWsUpgrade(ptyUrl(''), offering(ticket))).ok).toBe(true);
    expect(await preparePreviewWsUpgrade(ptyUrl(''), offering(ticket))).toMatchObject({ ok: false, status: 401 });
  });

  test('two tickets minted at once for the same port are two tickets', async () => {
    const [a, b] = await Promise.all([ticketFor(), ticketFor()]);
    expect(a).not.toBe(b);
    expect((await preparePreviewWsUpgrade(ptyUrl(''), offering(a))).ok).toBe(true);
    expect((await preparePreviewWsUpgrade(ptyUrl(''), offering(b))).ok).toBe(true);
  });

  test('a ticket for another port or another sandbox is refused', async () => {
    const forVoice = await ticketFor(OWNED_SANDBOX, 6902);
    expect(await preparePreviewWsUpgrade(ptyUrl(''), offering(forVoice))).toMatchObject({ ok: false, status: 401 });
    const forPty = await ticketFor();
    expect(await preparePreviewWsUpgrade(ptyUrl('', 'sbx-other'), offering(forPty))).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  test('a preview navigation ticket, an expired ticket and a forged one are refused', async () => {
    const payload = {
      kind: 'principal' as const,
      sandboxLabel: sandboxHostLabel(OWNED_SANDBOX),
      sandboxId: OWNED_SANDBOX,
      port: 8000,
      userId: 'user-owner',
      callerSessionId: null,
      sandboxAuthored: false,
      jti: 'fixed-jti',
    };
    const navigation = mintPreviewSession(payload, 60, 'ticket');
    expect(await preparePreviewWsUpgrade(ptyUrl(''), offering(navigation))).toMatchObject({ ok: false, status: 401 });
    const expired = mintPreviewSession({ ...payload, jti: 'expired-jti' }, -1, 'ws-ticket');
    expect(await preparePreviewWsUpgrade(ptyUrl(''), offering(expired))).toMatchObject({ ok: false, status: 401 });
    expect(await preparePreviewWsUpgrade(ptyUrl(''), offering('abc.def'))).toMatchObject({ ok: false, status: 401 });
  });

  test('a refused ticket does not fall back to another credential on the same upgrade', async () => {
    const res = await preparePreviewWsUpgrade(ptyUrl(''), offering('abc.def', { Authorization: `Bearer ${OWNER_TOKEN}` }));
    expect(res).toMatchObject({ ok: false, status: 401 });
  });

  test('a ticket without the kortix.v1 protocol is refused with the reason, and not spent', async () => {
    const ticket = await ticketFor();
    const bare = new Headers({ 'Sec-WebSocket-Protocol': `kortix.ws-ticket.${ticket}` });
    expect(await preparePreviewWsUpgrade(ptyUrl(''), bare)).toMatchObject({ ok: false, status: 400 });
    expect((await preparePreviewWsUpgrade(ptyUrl(''), offering(ticket))).ok).toBe(true);
  });

  test('opens with an Authorization header (the CLI), with nothing in the URL and no protocol selected', async () => {
    const res = await preparePreviewWsUpgrade(ptyUrl(''), new Headers({ Authorization: `Bearer ${OWNER_TOKEN}` }));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.protocol).toBeUndefined();
    expect(
      await preparePreviewWsUpgrade(ptyUrl(''), new Headers({ Authorization: 'Bearer not-a-token' })),
    ).toMatchObject({ ok: false, status: 401 });
  });

  // An installed client built before the credentials moved to headers: the
  // desktop's terminal, CLI and Chrome extension builds. Nothing in a URL opens
  // a socket, even next to a valid header credential, and the refusal says what
  // to do.
  test.each([
    ['the session token', `?token=${OWNER_TOKEN}&cursor=5`],
    ['a WebSocket ticket', '?ws_ticket=abc.def'],
    ["the daemon's ticket", '?ticket=T1'],
    ['an OAuth-style access token', `?access_token=${OWNER_TOKEN}`],
    ['a preview navigation ticket', '?preview_ticket=abc.def'],
  ])('refuses %s in the URL with 426 client_update_required', async (_label, query) => {
    for (const headers of [undefined, new Headers({ Authorization: `Bearer ${OWNER_TOKEN}` })]) {
      const res = await preparePreviewWsUpgrade(ptyUrl(query), headers);
      expect(res).toMatchObject({ ok: false, status: 426, code: 'client_update_required' });
      if (res.ok) return;
      expect(res.message).toContain('kortix update');
      expect(res.message).not.toContain(OWNER_TOKEN);
    }
  });

  test('a URL credential is refused before a valid ticket is spent', async () => {
    const ticket = await ticketFor();
    expect(await preparePreviewWsUpgrade(ptyUrl(`?ws_ticket=${ticket}`), offering(ticket))).toMatchObject({ status: 426 });
    expect((await preparePreviewWsUpgrade(ptyUrl(''), offering(ticket))).ok).toBe(true);
  });

  test("the daemon's own ticket rides a header to the daemon port only", async () => {
    const bridge = new URL(`http://api.test/v1/p/${OWNED_SANDBOX}/8000/kortix/chrome/bridge`);
    const ticket = await ticketFor();
    const res = await preparePreviewWsUpgrade(
      bridge,
      new Headers({ 'Sec-WebSocket-Protocol': `kortix.v1, kortix.ws-ticket.${ticket}, kortix.daemon-ticket.T1` }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.headers['X-Kortix-Daemon-Ticket']).toBe('T1');
    expect(res.data.url).not.toContain('T1');

    const app = await preparePreviewWsUpgrade(
      new URL(`http://api.test/v1/p/${OWNED_SANDBOX}/3000/socket`),
      new Headers({ Authorization: `Bearer ${OWNER_TOKEN}`, 'X-Kortix-Daemon-Ticket': 'T1' }),
    );
    expect(app.ok).toBe(true);
    if (app.ok) expect(app.data.headers['X-Kortix-Daemon-Ticket']).toBeUndefined();
  });

  test('refuses an upgrade with no credential', async () => {
    expect(await preparePreviewWsUpgrade(ptyUrl(''))).toMatchObject({ ok: false, status: 401 });
  });
});
