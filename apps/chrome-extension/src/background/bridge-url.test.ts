// The bridge socket carries every credential in Sec-WebSocket-Protocol, never in its URL (CASA ADA 2.1.1).
import { afterEach, expect, test } from 'bun:test';
import { authorizedBridge } from './bridge-url';

const API = 'http://localhost:8008';
const BRIDGE = '/v1/p/sbx-1/8000/kortix/chrome/bridge';
const DAEMON_TICKET = 'Y2hyb21lLXRpY2tldA';
const TOKEN = 'kortix_oat_never_in_a_url';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return calls;
}

test('mints a ticket for the bridge sandbox and port; both tickets ride subprotocols, the URL carries none', async () => {
  const calls = stubFetch(200, { ticket: 'ws-ticket-1', expires_in: 60 });
  const dial = await authorizedBridge(API, BRIDGE, DAEMON_TICKET, TOKEN);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe(`${API}/v1/p/ws-ticket`);
  expect(calls[0]!.init.method).toBe('POST');
  expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  expect(calls[0]!.init.credentials).toBe('omit');
  expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ sandbox_id: 'sbx-1', port: 8000 });
  expect(dial).toEqual({
    url: 'ws://localhost:8008/v1/p/sbx-1/8000/kortix/chrome/bridge',
    protocols: ['kortix.v1', 'kortix.ws-ticket.ws-ticket-1', `kortix.daemon-ticket.${DAEMON_TICKET}`],
  });
  expect(JSON.stringify(dial)).not.toContain(TOKEN);
});

// An attachment saved by an older build (or sent by an older API) holds the
// daemon's ticket in its bridge path. It moves into the subprotocol.
test('a daemon ticket in an old bridge path moves to the subprotocol and leaves the URL', async () => {
  stubFetch(200, { ticket: 'ws-ticket-1' });
  const dial = await authorizedBridge(API, `${BRIDGE}?ticket=${DAEMON_TICKET}`, undefined, TOKEN);
  expect(dial.url).toBe('ws://localhost:8008/v1/p/sbx-1/8000/kortix/chrome/bridge');
  expect(dial.protocols).toContain(`kortix.daemon-ticket.${DAEMON_TICKET}`);
});

test('a refused mint rejects and never falls back to the token', async () => {
  stubFetch(401, { error: 'Unauthorized' });
  await expect(authorizedBridge(API, BRIDGE, DAEMON_TICKET, TOKEN)).rejects.toThrow('401');
});

test('an API without the ticket route (404) rejects; the token never goes in the URL', async () => {
  stubFetch(404, { error: 'Not found' });
  await expect(authorizedBridge(API, BRIDGE, DAEMON_TICKET, TOKEN)).rejects.toThrow('404');
});

test('a path that names no sandbox port is dialed as it is, with no credential', async () => {
  const calls = stubFetch(200, { ticket: 'unused' });
  expect(await authorizedBridge(API, '/v1/chrome/bridge?x=1', DAEMON_TICKET, TOKEN)).toEqual({
    url: 'ws://localhost:8008/v1/chrome/bridge?x=1',
    protocols: [],
  });
  expect(calls).toHaveLength(0);
});
