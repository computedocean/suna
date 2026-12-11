import { describe, expect, test } from 'bun:test';
import { redactSentryRequestHeaders, redactSentryRequestSecrets, redactUrlSecrets } from './redact-url-secrets';

const TICKET = 'Zm9vYmFyYmF6cXV4c2VjcmV0dGlja2V0dmFsdWU';
const LIVE = `/v1/projects/p/artifacts/a/live?ticket=${TICKET}`;

describe('URL secret redaction', () => {
  test('the preview ticket, the WebSocket ticket and the App access link are credentials too', () => {
    expect(redactUrlSecrets('GET /x?preview_ticket=abc&y=1')).toBe('GET /x?preview_ticket=<redacted>&y=1');
    expect(redactUrlSecrets('GET /v1/p/sbx/8000/kortix/pty/1/connect?ws_ticket=abc.def&wake=1'))
      .toBe('GET /v1/p/sbx/8000/kortix/pty/1/connect?ws_ticket=<redacted>&wake=1');
    expect(redactUrlSecrets('GET /x?__kortix_access=abc')).toBe('GET /x?__kortix_access=<redacted>');
  });

  test('a credential in a path segment is redacted: setup, share, sign-in and approval links, signed assets, device codes', () => {
    const cases: Array<[string, string]> = [
      ['GET /v1/setup-links/secret/ksl_abc123 200', 'GET /v1/setup-links/secret/<redacted> 200'],
      ['POST /v1/setup-links/connectors/ksl_x/finalize', 'POST /v1/setup-links/connectors/<redacted>/finalize'],
      ['GET /v1/public/responses/tok_1', 'GET /v1/public/responses/<redacted>'],
      ['GET /v1/artifacts/s/abc/index.html', 'GET /v1/artifacts/s/<redacted>/index.html'],
      ['GET /v1/p/public-share/abc/8080/app.js', 'GET /v1/p/public-share/<redacted>/8080/app.js'],
      ['DELETE /v1/p/share/abc', 'DELETE /v1/p/share/<redacted>'],
      ['GET /v1/channels/slack/identity/login/abc', 'GET /v1/channels/slack/identity/login/<redacted>'],
      ['GET /v1/channels/teams/identity/login/abc', 'GET /v1/channels/teams/identity/login/<redacted>'],
      ['GET /v1/approval-links/abc', 'GET /v1/approval-links/<redacted>'],
      ['GET /v1/apps/icons/abc.def', 'GET /v1/apps/icons/<redacted>'],
      ['POST /v1/tunnel/device-auth/ABCD-1234/approve', 'POST /v1/tunnel/device-auth/<redacted>/approve'],
      ['DELETE /v1/notifications/device-token/abc', 'DELETE /v1/notifications/device-token/<redacted>'],
    ];
    for (const [input, expected] of cases) expect(redactUrlSecrets(input)).toBe(expected);
    // An id is not a credential: token ids and other paths stay readable.
    expect(redactUrlSecrets('DELETE /v1/me/tokens/0b1c 204')).toBe('DELETE /v1/me/tokens/0b1c 204');
    expect(redactUrlSecrets('GET /v1/projects/p1/sessions 200')).toBe('GET /v1/projects/p1/sessions 200');
  });

  test('a ticket query value becomes <redacted>; the rest of the URL stays', () => {
    expect(redactUrlSecrets(`https://api.example.test${LIVE}&view=page`))
      .toBe('https://api.example.test/v1/projects/p/artifacts/a/live?ticket=<redacted>&view=page');
    expect(redactUrlSecrets(LIVE)).toBe('/v1/projects/p/artifacts/a/live?ticket=<redacted>');
    expect(redactUrlSecrets('/v1/projects/p/artifacts?status=open')).toBe('/v1/projects/p/artifacts?status=open');
  });

  test('other credential query values are redacted too: preview ?token=, access_token, refresh_token, public_share', () => {
    expect(redactUrlSecrets('/v1/p/sbx/8000/pty/ws?token=kortix_pat_secret&cols=80'))
      .toBe('/v1/p/sbx/8000/pty/ws?token=<redacted>&cols=80');
    expect(redactUrlSecrets('/x?a=1&access_token=eyJsecret&refresh_token=r1&public_share=s1'))
      .toBe('/x?a=1&access_token=<redacted>&refresh_token=<redacted>&public_share=<redacted>');
    // A parameter that only contains the word stays: `tokens=3` is not a credential.
    expect(redactUrlSecrets('/x?tokens=3&max_token_count=9')).toBe('/x?tokens=3&max_token_count=9');
    expect(JSON.stringify(redactSentryRequestSecrets({ request: { query_string: { token: 'kortix_pat_secret' } } }))).not.toContain('kortix_pat_secret');
  });

  test('a percent-encoded, mixed-case or plus-spelled name is matched by its decoded name (Strix: %74icket bypass)', () => {
    for (const name of ['%74icket', 'tick%65t', '%54ICKET', 'Ticket', '%74%69%63%6B%65%74']) {
      expect(redactUrlSecrets(`/live?${name}=${TICKET}&view=page`)).toBe(`/live?${name}=<redacted>&view=page`);
    }
    for (const name of ['%74oken', 'access%5Ftoken', 'refresh_%74oken', 'public%5fshare']) {
      expect(redactUrlSecrets(`/x?a=1&${name}=secret-value`)).toBe(`/x?a=1&${name}=<redacted>`);
    }
    // `+` decodes to a space, as URLSearchParams reads it: `tic+ket` is not `ticket`.
    expect(redactUrlSecrets('/x?tic+ket=1&page=2')).toBe('/x?tic+ket=1&page=2');
    // A malformed escape is not a credential name and stays as written.
    expect(redactUrlSecrets('/x?%zz=1&ticket=abc')).toBe('/x?%zz=1&ticket=<redacted>');
    // The parsed forms agree: an encoded key in an object or a pair.
    expect(JSON.stringify(redactSentryRequestSecrets({ query_string: { '%74icket': TICKET } }))).not.toContain(TICKET);
    expect(JSON.stringify(redactSentryRequestSecrets({ query_string: [['tick%65t', TICKET]] }))).not.toContain(TICKET);
  });

  test('a Sentry event of a /live?ticket= request carries no ticket value', () => {
    const event = {
      transaction: `GET ${LIVE}`,
      request: { url: `https://api.example.test${LIVE}`, query_string: `ticket=${TICKET}` },
    };
    expect(JSON.stringify(redactSentryRequestSecrets(event))).not.toContain(TICKET);
    for (const query_string of [{ ticket: TICKET }, [['ticket', TICKET]]]) {
      expect(JSON.stringify(redactSentryRequestSecrets({ request: { url: LIVE, query_string } }))).not.toContain(TICKET);
    }
  });
});

describe('Sentry request header redaction', () => {
  // CASA ADA 2.1.1: a WebSocket's credentials ride headers. The headers are
  // the credential now, so an error report must not carry them either.
  test('every credential header is filtered, in any case; other headers stay', () => {
    const event = {
      request: {
        headers: {
          Authorization: 'Bearer kortix_pat_x',
          cookie: 'a=b',
          'Sec-WebSocket-Protocol': `kortix.v1, kortix.ws-ticket.${TICKET}`,
          'x-kortix-daemon-ticket': TICKET,
          'X-Kortix-User-Context': 'signed',
          'x-kortix-token': 't',
          'X-API-Key': 'k',
          'user-agent': 'kortix-cli/0.18.7',
        },
      },
    };
    const out = redactSentryRequestHeaders(event);
    expect(out.request.headers).toEqual({
      Authorization: '[Filtered]',
      cookie: '[Filtered]',
      'Sec-WebSocket-Protocol': '[Filtered]',
      'x-kortix-daemon-ticket': '[Filtered]',
      'X-Kortix-User-Context': '[Filtered]',
      'x-kortix-token': '[Filtered]',
      'X-API-Key': '[Filtered]',
      'user-agent': 'kortix-cli/0.18.7',
    });
    expect(JSON.stringify(out)).not.toContain(TICKET);
  });

  test('an event without request headers passes unchanged', () => {
    expect(redactSentryRequestHeaders({ message: 'x' })).toEqual({ message: 'x' });
    expect(redactSentryRequestHeaders(null)).toBeNull();
  });
});
