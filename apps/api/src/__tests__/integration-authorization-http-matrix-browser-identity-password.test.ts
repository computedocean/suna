import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { decodeSupabaseJwtPayload } from '../shared/jwt-verify';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { localTestDatabaseUrl } from './helpers/integration-fixtures';

const signIn = 'auth.sign_in.password';
const refresh = 'auth.session.refresh';
const admin = () => createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
}).auth.admin;
const email = `headless-matrix-${crypto.randomUUID()}@example.com`;
const password = crypto.randomUUID();
const digests: string[] = [];
let userId: string;
let clientNumber = 0;
// Distinct documentation-only client addresses in the in-process app.
const headers = () => ({ 'x-real-ip': `192.0.2.${++clientNumber}` });

beforeAll(async () => {
  localTestDatabaseUrl();
  const url = new URL(config.SUPABASE_URL);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Password fixtures require loopback GoTrue');
  }
  const { data, error } = await admin().createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error('Local GoTrue did not create the synthetic password user');
  userId = data.user.id;
});
afterAll(async () => {
  try {
    for (const digest of digests) await db.execute(sql`delete from kortix.used_refresh_tokens where token_hash = ${digest}`);
  } finally {
    if (userId) {
      const { error } = await admin().deleteUser(userId);
      if (error) throw new Error('Local GoTrue did not remove the synthetic password user');
    }
  }
});

async function checkSession(response: Response, expectedId: string, expectedEmail: string) {
  expect(response.status).toBe(200);
  const { user, session } = await response.json();
  expect(user.id).toBe(expectedId);
  expect(user.email).toBe(expectedEmail);
  expect(session.token_type).toBe('bearer');
  if (typeof session.access_token !== 'string' || typeof session.refresh_token !== 'string') {
    throw new Error('Expected a local GoTrue browser session');
  }
  const claims = decodeSupabaseJwtPayload(session.access_token);
  expect(claims?.sub).toBe(expectedId);
  expect(typeof claims?.session_id).toBe('string');
  return { refreshToken: session.refresh_token, sessionId: claims?.session_id };
}

const passwordSession = (cell: AuthorizationMatrixCell) => cell.request(signIn, { body: { email, password }, headers: headers() });

registerAuthorizationMatrix('browser-identity-password', {
  [signIn]: async cell => {
    // The password grant signs in the submitted user, not the ambient caller.
    await checkSession(await passwordSession(cell), userId, email);
  },
  [refresh]: async cell => {
    const original = await checkSession(await passwordSession(cell), userId, email);
    const digest = createHash('sha256').update(original.refreshToken).digest('hex');
    digests.push(digest);
    const response = await cell.request(refresh, { body: { refresh_token: original.refreshToken }, headers: headers() });
    const rotated = await checkSession(response, userId, email);
    expect(rotated.refreshToken !== original.refreshToken).toBe(true);
    expect(rotated.sessionId).toBe(original.sessionId);
    expect(await db.execute(sql`select 1 from kortix.used_refresh_tokens where token_hash = ${digest}`)).toHaveLength(1);
  },
  'auth.password.update': async cell => {
    const newPassword = crypto.randomUUID();
    const body = { password: newPassword };
    const refused = await cell.request('auth.password.update', { body });
    expect(refused.status).toBe(cell.sessionCaller ? 403 : 401);
    if (cell.caller !== 'person') return;
    const browser = cell.browserSession;
    if (!browser) throw new Error('Expected a real local browser session');
    const response = await cell.request('auth.password.update', { body, credential: browser.token });
    expect(response.status).toBe(200);
    expect((await response.json()).user.id).toBe(cell.userId);
    const login = await cell.request(signIn, { body: { email: browser.email, password: newPassword }, headers: headers() });
    await checkSession(login, cell.userId, browser.email);
  },
}, { browserAuth: true });
