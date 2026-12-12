import { expect } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { oauthAuthorizationCodes, oauthAuthorizationRequests, oauthClients, oauthConsents } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const redirectUri = 'http://localhost:4321/callback';
async function pending(cell: AuthorizationMatrixCell) {
  const [client] = await db.insert(oauthClients).values({ accountId: cell.accountId, name: 'Synthetic PKCE app', clientType: 'public', clientSecretHash: '',
    redirectUris: [redirectUri], scopes: ['profile'] }).returning({ id: oauthClients.clientId });
  if (!client) throw new Error('Missing synthetic OAuth client');
  const requestId = randomBytes(32).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const codeChallenge = createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url');
  const [request] = await db.insert(oauthAuthorizationRequests).values({ requestIdHash: createHash('sha256').update(requestId).digest('hex'),
    clientId: client.id, redirectUri, scopes: ['profile'], state, codeChallenge, codeChallengeMethod: 'S256',
    expiresAt: new Date(Date.now() + 600_000) }).returning({ id: oauthAuthorizationRequests.id });
  if (!request) throw new Error('Missing synthetic OAuth request');
  return { clientId: client.id, requestId, rowId: request.id, state, codeChallenge };
}

registerAuthorizationMatrix('identity-oauth-consent', {
  'oauth.authorize.start': async (cell: AuthorizationMatrixCell) => {
    const fixture = await pending(cell);
    const response = await cell.request('oauth.authorize.start', { query: { client_id: fixture.clientId, redirect_uri: redirectUri,
      response_type: 'code', scope: 'profile', state: fixture.state, code_challenge: fixture.codeChallenge, code_challenge_method: 'S256' } });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/oauth/authorize');
    const requestId = location.searchParams.get('request_id');
    expect(typeof requestId === 'string').toBe(true);
    const rows = await db.select({ state: oauthAuthorizationRequests.state, challenge: oauthAuthorizationRequests.codeChallenge,
      consumed: oauthAuthorizationRequests.consumedAt }).from(oauthAuthorizationRequests)
      .where(and(eq(oauthAuthorizationRequests.clientId, fixture.clientId), eq(oauthAuthorizationRequests.requestIdHash, createHash('sha256').update(requestId ?? '').digest('hex'))));
    expect(rows).toEqual([{ state: fixture.state, challenge: fixture.codeChallenge, consumed: null }]);
    expect(await db.select({ id: oauthAuthorizationCodes.id }).from(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.clientId, fixture.clientId))).toEqual([]);
  },
  'oauth.authorize.consent.get': async (cell: AuthorizationMatrixCell) => {
    const fixture = await pending(cell);
    const response = await cell.request('oauth.authorize.consent.get', { params: { requestId: fixture.requestId } });
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ client_id: fixture.clientId, client_name: 'Synthetic PKCE app', client_type: 'public',
        scope: 'profile', scopes: ['profile'], remembered: false, self_registered: false, redirect_to: 'localhost:4321', asks_workspace: true });
    }
    const [row] = await db.select({ consumed: oauthAuthorizationRequests.consumedAt }).from(oauthAuthorizationRequests).where(eq(oauthAuthorizationRequests.id, fixture.rowId));
    expect(row).toEqual({ consumed: null });
  },
  'oauth.authorize.consent.submit': async (cell: AuthorizationMatrixCell) => {
    const fixture = await pending(cell);
    // Denial is a documented normal flow: no code or consent is issued.
    const response = await cell.request('oauth.authorize.consent.submit', { body: { request_id: fixture.requestId, approved: false } });
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ redirect_uri: `${redirectUri}?error=access_denied&state=${fixture.state}` });
    }
    const [row] = await db.select({ consumed: oauthAuthorizationRequests.consumedAt }).from(oauthAuthorizationRequests).where(eq(oauthAuthorizationRequests.id, fixture.rowId));
    expect(row?.consumed instanceof Date).toBe(!cell.sessionCaller);
    expect(await db.select({ id: oauthAuthorizationCodes.id }).from(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.clientId, fixture.clientId))).toEqual([]);
    expect(await db.select({ id: oauthConsents.id }).from(oauthConsents).where(eq(oauthConsents.clientId, fixture.clientId))).toEqual([]);
  },
});
