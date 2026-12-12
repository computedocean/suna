import { afterAll, expect, spyOn } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { oauthAccessTokens, oauthAuthorizationCodes, oauthClients, oauthRefreshTokens } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { verifySecretKey } from '../shared/crypto';
import { getSupabase } from '../shared/supabase';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only the remote admin profile lookup is replaced with the isolated auth
// row. OAuth bearer validation, PKCE, minting and revocation remain real.
const profile = spyOn(getSupabase().auth.admin, 'getUserById').mockImplementation(async (id: string) => {
  const [user] = await db.execute<{ email: string }>(sql`select email from auth.users where id = ${id}::uuid`);
  return { data: { user: { id, email: user?.email ?? '', aud: 'authenticated', created_at: new Date(0).toISOString(), app_metadata: {}, user_metadata: {} } }, error: null };
});
afterAll(() => profile.mockRestore());

const redirectUri = 'http://localhost:4321/callback';
const form = (fields: Record<string, string>) => ({ rawBody: new URLSearchParams(fields), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

async function grant(cell: AuthorizationMatrixCell) {
  const [client] = await db.insert(oauthClients).values({ accountId: cell.accountId, name: 'Synthetic protocol client', clientType: 'public',
    clientSecretHash: '', redirectUris: [redirectUri], scopes: ['profile'] }).returning({ id: oauthClients.clientId });
  if (!client) throw new Error('Missing synthetic protocol client');
  const code = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const [authorization] = await db.insert(oauthAuthorizationCodes).values({ code, clientId: client.id, userId: cell.userId,
    accountId: cell.accountId, boundWorkspaceId: cell.projectId, redirectUri, scopes: ['profile'], codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    expiresAt: new Date(Date.now() + 600_000) }).returning({ id: oauthAuthorizationCodes.id });
  if (!authorization) throw new Error('Missing synthetic protocol authorization');
  const response = await cell.request('oauth.tokens.exchange', form({ grant_type: 'authorization_code', client_id: client.id,
    code, redirect_uri: redirectUri, code_verifier: verifier }));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect({ token_type: body.token_type, scope: body.scope, expires_in: body.expires_in }).toEqual({ token_type: 'Bearer', scope: 'profile', expires_in: expect.any(Number) });
  // Check credential shapes without putting a bearer value into assertion output.
  expect(typeof body.access_token === 'string' && body.access_token.startsWith('kortix_oat_')).toBe(true);
  expect(typeof body.refresh_token === 'string' && body.refresh_token.startsWith('kortix_ort_')).toBe(true);
  const [used] = await db.select({ at: oauthAuthorizationCodes.usedAt }).from(oauthAuthorizationCodes).where(eq(oauthAuthorizationCodes.id, authorization.id));
  expect(used?.at instanceof Date).toBe(true);
  const [access] = await db.select().from(oauthAccessTokens).where(eq(oauthAccessTokens.clientId, client.id));
  const [refresh] = await db.select().from(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, client.id));
  expect(access).toMatchObject({ userId: cell.userId, accountId: cell.accountId, boundWorkspaceId: cell.projectId, scopes: ['profile'], revokedAt: null });
  expect(refresh).toMatchObject({ userId: cell.userId, accountId: cell.accountId, boundWorkspaceId: cell.projectId, accessTokenId: access?.id, revokedAt: null });
  expect(verifySecretKey(body.access_token, access?.tokenHash ?? '')).toBe(true);
  expect(verifySecretKey(body.refresh_token, refresh?.tokenHash ?? '')).toBe(true);
  return { clientId: client.id, accessId: access?.id ?? '', refreshId: refresh?.id ?? '', accessToken: body.access_token, refreshToken: body.refresh_token };
}

// These public protocol endpoints authenticate the client grant, not the
// ambient matrix bearer. Agent policy is not applicable to their exposure.
registerAuthorizationMatrix('identity-protocol', {
  'oauth.tokens.exchange': async (cell: AuthorizationMatrixCell) => {
    const issued = await grant(cell);
    const response = await cell.request('oauth.tokens.exchange', form({ grant_type: 'refresh_token', client_id: issued.clientId, refresh_token: issued.refreshToken }));
    expect(response.status).toBe(200);
    const rotated = await response.json();
    expect({ token_type: rotated.token_type, scope: rotated.scope }).toEqual({ token_type: 'Bearer', scope: 'profile' });
    expect(rotated.access_token !== issued.accessToken).toBe(true);
    expect(rotated.refresh_token !== issued.refreshToken).toBe(true);
    const rows = await db.select({ revokedAt: oauthRefreshTokens.revokedAt }).from(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, issued.clientId));
    expect(rows).toHaveLength(2);
    expect(rows.filter(row => row.revokedAt instanceof Date)).toHaveLength(1);
    expect(rows.filter(row => row.revokedAt === null)).toHaveLength(1);
    const access = await db.select().from(oauthAccessTokens).where(eq(oauthAccessTokens.clientId, issued.clientId));
    const renewed = access.find(row => row.id !== issued.accessId);
    expect(renewed).toMatchObject({ userId: cell.userId, accountId: cell.accountId, boundWorkspaceId: cell.projectId, scopes: ['profile'], revokedAt: null });
    expect(verifySecretKey(rotated.access_token, renewed?.tokenHash ?? '')).toBe(true);
    const refresh = await db.select().from(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, issued.clientId));
    const live = refresh.find(row => row.revokedAt === null);
    expect(live).toMatchObject({ accessTokenId: renewed?.id, boundWorkspaceId: cell.projectId });
    expect(verifySecretKey(rotated.refresh_token, live?.tokenHash ?? '')).toBe(true);
  },
  'oauth.tokens.revoke': async (cell: AuthorizationMatrixCell) => {
    const issued = await grant(cell);
    const response = await cell.request('oauth.tokens.revoke', form({ client_id: issued.clientId, token: issued.accessToken }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: true });
    const [access] = await db.select({ revokedAt: oauthAccessTokens.revokedAt }).from(oauthAccessTokens).where(eq(oauthAccessTokens.id, issued.accessId));
    const [refresh] = await db.select({ revokedAt: oauthRefreshTokens.revokedAt }).from(oauthRefreshTokens).where(eq(oauthRefreshTokens.id, issued.refreshId));
    expect(access?.revokedAt instanceof Date).toBe(true);
    expect(refresh?.revokedAt instanceof Date).toBe(true);
    expect((await cell.request('oauth.userinfo.get', { credential: issued.accessToken })).status).toBe(401);
  },
  'oauth.userinfo.get': async (cell: AuthorizationMatrixCell) => {
    // An ordinary matrix PAT/session/service key is not an OAuth identity grant.
    expect((await cell.request('oauth.userinfo.get')).status).toBe(401);
    const issued = await grant(cell);
    const response = await cell.request('oauth.userinfo.get', { credential: issued.accessToken });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sub: cell.userId, user_id: cell.userId, account_id: cell.accountId, email: `${cell.userId}@example.test` });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  },
});
