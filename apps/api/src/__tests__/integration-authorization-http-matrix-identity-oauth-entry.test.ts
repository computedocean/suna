import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { __setGoTrueFetch } from '../auth/gotrue';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const start = 'auth.sign_in.oauth';
const exchange = 'auth.oauth.exchange';
const sso = 'auth.sign_in.sso';
const providerUrl = 'https://example.test/authorize';
const redirect = 'http://127.0.0.1:3000/auth/callback';
const domain = 'sso.example.test';
const providerUser = { id: crypto.randomUUID(), email: 'identity@example.test', app_metadata: { provider: 'github' } };
const proof = (value: string) => createHash('sha256').update(value).digest('base64url');
const access = () => `synthetic-access-${crypto.randomUUID()}`;
let authCalls = 0;
let clientNumber = 0;
const headers = () => ({ 'x-real-ip': `192.0.2.${++clientNumber}` });

beforeAll(() => {
  // Use only the existing offline transport seam; no GoTrue or IdP network calls.
  __setGoTrueFetch(async (input, init) => {
    const url = new URL(input);
    expect(url.origin).toBe(new URL(config.SUPABASE_URL).origin);
    expect(new Headers(init.headers).has('authorization')).toBe(false);
    authCalls++;
    if (url.pathname === '/auth/v1/authorize') {
      expect(init.method).toBe('GET');
      expect(url.searchParams.get('provider')).toBe('github');
      expect(url.searchParams.get('redirect_to')).toBe(redirect);
      expect(url.searchParams.get('code_challenge_method')).toBe('s256');
      const page = new URL(providerUrl);
      page.searchParams.set('challenge', url.searchParams.get('code_challenge') ?? '');
      page.searchParams.set('scopes', url.searchParams.get('scopes') ?? '');
      return new Response(null, { status: 302, headers: { location: page.href } });
    }
    const body = JSON.parse(String(init.body));
    expect(init.method).toBe('POST');
    if (url.pathname === '/auth/v1/token') {
      expect(url.searchParams.get('grant_type')).toBe('pkce');
      expect(Object.keys(body).sort()).toEqual(['auth_code', 'code_verifier']);
      if (body.auth_code !== `synthetic-${proof(body.code_verifier)}`) {
        return Response.json({ error: 'invalid_grant', error_description: 'No synthetic provider approval' }, { status: 400 });
      }
      return Response.json({ access_token: access(), refresh_token: access(), expires_in: 3600, token_type: 'bearer', user: providerUser });
    }
    if (url.pathname === '/auth/v1/sso') {
      expect(url.searchParams.get('redirect_to')).toBe(redirect);
      expect(Object.keys(body)).toEqual(['domain']);
      return body.domain === domain
        ? Response.json({ url: 'https://example.test/sso' })
        : Response.json({ error: 'sso_provider_not_found', error_description: 'No configured synthetic provider' }, { status: 404 });
    }
    throw new Error('Unexpected request to offline auth transport');
  });
});
afterAll(() => __setGoTrueFetch(null));

async function invokeStart(cell: AuthorizationMatrixCell) {
  const response = await cell.request(start, { headers: headers(), body: { provider: 'github', redirect_to: redirect, scopes: 'read:user' } });
  expect(response.status).toBe(200);
  const body = await response.json();
  if (typeof body.code_verifier !== 'string') throw new Error('Expected the synthetic PKCE verifier');
  const url = new URL(body.url);
  expect(url.origin + url.pathname).toBe(providerUrl);
  expect(url.searchParams.get('challenge')).toBe(proof(body.code_verifier));
  expect(url.searchParams.get('scopes')).toBe('read:user');
  return body.code_verifier;
}

registerAuthorizationMatrix('identity-oauth-entry', {
  [start]: async cell => {
    const before = authCalls;
    const response = await cell.request(start, { headers: headers(), body: { provider: 'github', redirect_to: 'not-an-absolute-url' } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(authCalls).toBe(before);
    await invokeStart(cell);
  },
  [exchange]: async cell => {
    const verifier = await invokeStart(cell);
    const response = await cell.request(exchange, {
      headers: headers(), body: { code: `synthetic-${proof(verifier)}`, code_verifier: verifier },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.user).toEqual(providerUser);
    expect(body.user.id).not.toBe(cell.userId);
    expect(body.session).toMatchObject({ token_type: 'bearer', expires_in: 3600 });
  },
  [sso]: async cell => {
    const known = await cell.request(sso, { headers: headers(), body: { domain: ` ${domain.toUpperCase()} `, redirect_to: redirect } });
    expect(known.status).toBe(200);
    expect(await known.json()).toEqual({ url: 'https://example.test/sso' });
    const unknown = await cell.request(sso, { headers: headers(), body: { domain: 'other.example.test', redirect_to: redirect } });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: 'sso_provider_not_found' });
  },
});
