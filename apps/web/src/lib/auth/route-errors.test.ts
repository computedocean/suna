import { beforeEach, expect, mock, test } from 'bun:test';
import { createTranslator } from 'next-intl';
import { NextRequest } from 'next/server';
import en from '../../../translations/en.json';
import de from '../../../translations/de.json';

let locale: 'en' | 'de' = 'en';
const readSession = mock(async (_options: { minTtlSeconds: number; forceRefresh: boolean }) =>
  ({ status: 'ok', session: null, refreshed: false }));
const endSession = mock(async (_scope: string) => null);
const markCookies = mock(async () => {});
const verifyOtp = mock(async () => ({ data: { session: null }, error: { message: 'Expired code', code: 'otp_expired' } }));
const verifyMfa = mock(async () => ({ error: null }));
const createClient = mock(async () => ({ auth: {
  verifyOtp,
  mfa: { verify: verifyMfa, challengeAndVerify: verifyMfa },
  getSession: async () => ({ data: { session: null } }),
} }));

// Keep the handlers, translation wrapper, catalogs and origin guard real.
// Only the request-scoped next-intl adapter and upstream session service are replaced.
mock.module('next-intl/server', () => ({
  getTranslations: async (namespace: 'auth.routeErrors') => createTranslator({
    locale, messages: locale === 'de' ? de : en, namespace,
  }),
}));
mock.module('@/lib/auth/server-session', () => ({
  readServerSession: readSession,
  endServerSession: endSession,
  markSessionCookiesHttpOnly: markCookies,
  upgradeLegacySessionCookies: mock(async () => {}),
  toPublicSession: mock(() => null),
}));
mock.module('@/lib/supabase/server', () => ({ createClient }));

const session = await import('@/app/(system)/api/auth/session/route');
const otp = await import('@/app/(system)/api/auth/verify-otp/route');
const mfa = await import('@/app/(system)/api/auth/mfa-verify/route');

beforeEach(() => {
  mock.clearAllMocks();
});

function request(path: string, method: string, body?: string, origin = 'https://auth.example.test') {
  return new NextRequest(`https://auth.example.test/api/auth/${path}`, {
    method,
    headers: { host: 'auth.example.test', origin, 'content-type': 'application/json' },
    body,
  });
}

for (const language of ['en', 'de'] as const) {
  const messages = language === 'de' ? {
    crossSite: 'Websiteübergreifende Anfrage abgelehnt',
    invalidRequest: 'Ungültige Anfrage',
    missingSession: 'Keine Sitzung nach der Verifizierung',
  } : {
    crossSite: 'Cross-site request refused',
    invalidRequest: 'Invalid request',
    missingSession: 'No session after verification',
  };

  test(`${language}: session GET refuses cross-site refresh without reading cookies`, async () => {
    locale = language;
    const req = request('session?refresh=1', 'GET');
    req.headers.set('sec-fetch-site', 'cross-site');
    const response = await session.GET(req);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ message: messages.crossSite });
    expect(response.headers.get('cache-control')).toBe('no-store, private');
    expect(readSession).not.toHaveBeenCalled();
  });

  test(`${language}: session DELETE refuses a foreign origin without revoking`, async () => {
    locale = language;
    const response = await session.DELETE(request('session', 'DELETE', undefined, 'https://foreign.example.test'));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ message: messages.crossSite });
    expect(endSession).not.toHaveBeenCalled();
  });

  for (const [name, handler] of [['verify-otp', otp.POST], ['mfa-verify', mfa.POST]] as const) {
    test(`${language}: ${name} refuses foreign origin before contacting upstream`, async () => {
      locale = language;
      const response = await handler(request(name, 'POST', '{}', 'https://foreign.example.test'));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: { message: messages.crossSite } });
      expect(createClient).not.toHaveBeenCalled();
      expect(markCookies).not.toHaveBeenCalled();
    });

    for (const body of ['{', '{}']) {
      test(`${language}: ${name} rejects ${body === '{' ? 'malformed' : 'missing fields'} input`, async () => {
        locale = language;
        const response = await handler(request(name, 'POST', body));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: { message: messages.invalidRequest } });
        expect(response.headers.get('cache-control')).toBe('no-store, private');
        expect(verifyOtp).not.toHaveBeenCalled();
        expect(verifyMfa).not.toHaveBeenCalled();
        expect(markCookies).not.toHaveBeenCalled();
      });
    }
  }

  test(`${language}: MFA verification without a session stays unauthorized`, async () => {
    locale = language;
    const response = await mfa.POST(request('mfa-verify', 'POST', JSON.stringify({ factorId: 'factor-test', code: '123456' })));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { message: messages.missingSession } });
    expect(verifyMfa).toHaveBeenCalledWith({ factorId: 'factor-test', code: '123456' });
    expect(markCookies).not.toHaveBeenCalled();
  });
}

test('same-origin session caller clamps TTL while preserving explicit refresh', async () => {
  await session.GET(request('session?min_ttl=900&refresh=1', 'GET'));
  expect(readSession).toHaveBeenLastCalledWith({ minTtlSeconds: 600, forceRefresh: true });
  await session.GET(request('session?min_ttl=-1', 'GET'));
  expect(readSession).toHaveBeenLastCalledWith({ minTtlSeconds: 0, forceRefresh: false });
});

test('a token hash refusal preserves the upstream error code without writing session cookies', async () => {
  const tokenHash = 'c'.repeat(56);
  const response = await otp.POST(request('verify-otp', 'POST', JSON.stringify({ token_hash: tokenHash, type: 'magiclink' })));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: { message: 'Expired code', code: 'otp_expired' } });
  expect(verifyOtp).toHaveBeenCalledWith({ token_hash: tokenHash, type: 'magiclink' });
  expect(markCookies).not.toHaveBeenCalled();
});

test('the emailed numeric code is refused with 400 before GoTrue, also beside a token hash', async () => {
  locale = 'en';
  for (const body of [
    { email: 'agent@example.test', token: '123456', type: 'email' },
    { email: 'agent@example.test', token: '123456', type: 'magiclink' },
    { email: 'agent@example.test', token: '123456', token_hash: 'c'.repeat(56), type: 'magiclink' },
    { token_hash: 'not-a-token-hash', type: 'magiclink' },
  ]) {
    const response = await otp.POST(request('verify-otp', 'POST', JSON.stringify(body)));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { message: en.auth.routeErrors.invalidRequest } });
  }
  expect(verifyOtp).not.toHaveBeenCalled();
  expect(markCookies).not.toHaveBeenCalled();
});
