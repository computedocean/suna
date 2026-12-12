import { expect } from 'bun:test';
import { accountSessionActivity } from '@kortix/db';
import { createClient } from '@supabase/supabase-js';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { decodeSupabaseJwtPayload } from '../shared/jwt-verify';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const otp = 'auth.otp.verify';
const logout = 'auth.logout';
const signOut = 'auth.sign_out';
const profile = 'auth.user.get';
let clientNumber = 0;
const headers = () => ({ 'x-real-ip': `192.0.2.${++clientNumber}` });

async function localSession(cell: AuthorizationMatrixCell) {
  const browser = cell.browserSession;
  if (!browser) throw new Error('Expected the synthetic browser user');
  const admin = createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  }).auth.admin;
  // Ask the real loopback auth service for a normal sign-in link without mail delivery.
  const result = await admin.generateLink({ type: 'magiclink', email: browser.email });
  const hashed = result.data.properties?.hashed_token;
  if (result.error || !hashed) throw new Error('Loopback GoTrue did not issue a synthetic login link');
  const response = await cell.request(otp, { body: { token_hash: hashed, type: 'magiclink' }, headers: headers() });
  expect(response.status).toBe(200);
  const { user, session } = await response.json();
  expect(user.id).toBe(cell.userId);
  expect(user.email).toBe(browser.email);
  const token: unknown = session.access_token;
  if (typeof token !== 'string') throw new Error('Expected a local auth session');
  const claims = decodeSupabaseJwtPayload(token);
  expect(claims?.sub).toBe(cell.userId);
  const id = claims?.session_id;
  if (!id) throw new Error('Expected the issued session ID');
  expect(id).not.toBe(browser.sessionId);
  const refresh: unknown = session.refresh_token;
  if (typeof refresh !== 'string') throw new Error('Expected the local refresh credential');
  return { token, id, refresh };
}

const activity = (cell: AuthorizationMatrixCell, id: string) => db.select().from(accountSessionActivity)
  .where(and(eq(accountSessionActivity.accountId, cell.accountId), eq(accountSessionActivity.userId, cell.userId), eq(accountSessionActivity.sessionId, id)));

async function signOff(cell: AuthorizationMatrixCell, operation: typeof logout | typeof signOut) {
  const body = operation === signOut ? { scope: 'local' } : undefined;
  const ambient = await cell.request(operation, { body });
  expect(ambient.status).toBe(cell.sessionCaller ? 403 : 200);
  const browser = cell.browserSession;
  if (!browser) return;
  const { token, id, refresh } = await localSession(cell);
  // The shared browser fixture uses GoTrue's separate DB. Mirror the session
  // pointer exactly as that fixture does; authorization and revocation are real.
  await db.execute(sql`insert into auth.sessions (id, user_id, created_at, updated_at) values (${id}::uuid, ${cell.userId}::uuid, now(), now())`);
  await db.insert(accountSessionActivity).values({ accountId: cell.accountId, userId: cell.userId, sessionId: id });
  expect((await cell.request(profile, { credential: token })).status).toBe(200);
  expect((await activity(cell, id))[0]?.revokedAt).toBeNull();
  const result = await cell.request(operation, { credential: token, body });
  expect(result.status).toBe(200);
  if (operation === logout) expect(await result.json()).toEqual({ ok: true, revoked_session_rows: 1 });
  else expect(await result.json()).toEqual({ ok: true });
  expect((await activity(cell, id))[0]).toMatchObject({ revokedAt: expect.any(Date), revokedBy: cell.userId, revokedReason: 'user_action' });
  // This fixture mirrors the session pointer into a separate app DB. Check
  // upstream revocation independently, rather than expecting GoTrue's delete
  // to remove a row in the isolated app DB as it would in the deployment.
  const upstream = createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY ?? '', {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const rotated = await upstream.auth.refreshSession({ refresh_token: refresh });
  expect(rotated.error).not.toBeNull();
  expect(rotated.data.session).toBeNull();
  expect((await cell.request(profile, { credential: token })).status).toBe(403);
  expect((await cell.request(profile, { credential: browser.token })).status).toBe(200);
}

registerAuthorizationMatrix('browser-identity-signoff', {
  [otp]: async cell => {
    if (cell.browserSession) {
      await localSession(cell);
      return;
    }
    // No emailed credential is held by these callers; nothing is signed in.
    const response = await cell.request(otp, { body: { token_hash: 'not-an-otp-link', type: 'magiclink' }, headers: headers() });
    expect(response.status).toBe(400);
    expect(await response.json()).not.toHaveProperty('session');
  },
  [logout]: cell => signOff(cell, logout),
  [signOut]: cell => signOff(cell, signOut),
}, { browserAuth: true });
