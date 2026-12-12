import { afterAll, expect } from 'bun:test';
import { createClient } from '@supabase/supabase-js';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { waitForMailpit } from '../../../../tests/src/fixtures/mailpit';

const mailpit = 'http://127.0.0.1:54324';
const signup = 'auth.signup';
const magic = 'auth.sign_in.magic_link';
const reset = 'auth.password.reset';
const otp = 'auth.otp.verify';
const newEmail = () => `identity-matrix-${crypto.randomUUID()}@example.com`;
const auth = () => createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false },
}).auth;

async function expectSession(token: unknown, userId: string) {
  if (typeof token !== 'string' || !token) throw new Error('Expected an issued loopback access token');
  const { data, error } = await auth().getUser(token);
  expect(Boolean(error)).toBe(false);
  expect(data.user?.id).toBe(userId);
}
// replica-local: synthetic user IDs created by this single test process.
const cleanup = new Set<string>();
let clientNumber = 0;
const headers = () => {
  const index = clientNumber++;
  return { 'x-real-ip': `198.18.${Math.floor(index / 254)}.${index % 254 + 1}` };
};

afterAll(async () => {
  for (const id of cleanup) {
    const { error } = await auth().admin.deleteUser(id);
    if (error) throw new Error('Loopback GoTrue could not remove a synthetic mail test user');
  }
});

async function verifyMail(cell: AuthorizationMatrixCell, email: string, type: 'magiclink' | 'recovery') {
  const subject = type === 'magiclink' ? 'Your Kortix sign-in link' : 'Reset your Kortix password';
  const received = await waitForMailpit(mailpit, email, messages => messages.some(message => message.Subject === subject));
  const id = received.find(message => message.Subject === subject)?.ID;
  if (!id) throw new Error('The local mail sink did not receive the requested message');
  const detail = await fetch(new URL(`/api/v1/message/${encodeURIComponent(id)}`, mailpit));
  expect(detail.status).toBe(200);
  const { HTML } = await detail.json();
  const tokenHash = typeof HTML === 'string' ? /token_hash=([0-9a-f]{56})/.exec(HTML)?.[1] : undefined;
  if (!tokenHash) throw new Error('Expected the normal emailed sign-in link');
  const response = await cell.request(otp, { headers: headers(), body: { token_hash: tokenHash, type } });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.user.email).toBe(email);
  expect(body.session.token_type).toBe('bearer');
  await expectSession(body.session.access_token, body.user.id);
  return body.user.id;
}

registerAuthorizationMatrix('browser-identity-mail', {
  [signup]: async cell => {
    const email = newEmail();
    const response = await cell.request(signup, { headers: headers(), body: { email, password: crypto.randomUUID() } });
    expect(response.status).toBe(200);
    const body = await response.json();
    if (typeof body.user?.id !== 'string') throw new Error('Expected the synthetic signup identity');
    cleanup.add(body.user.id);
    expect(body.user.email).toBe(email);
    expect(body.user.id).not.toBe(cell.userId);
    expect(body.requires_email_confirmation).toBe(false);
    expect(body.session.token_type).toBe('bearer');
    await expectSession(body.session.access_token, body.user.id);
  },
  [magic]: async cell => {
    const browser = cell.browserSession;
    if (!browser) {
      const denied = await cell.request(magic, { body: { email: 'not-an-email', create_user: false }, headers: headers() });
      expect(denied.status).toBe(400);
      return;
    }
    const response = await cell.request(magic, { body: { email: browser.email, create_user: false }, headers: headers() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true });
    expect(await verifyMail(cell, browser.email, 'magiclink')).toBe(cell.userId);
  },
  [reset]: async cell => {
    const email = newEmail();
    let id: string | undefined;
    if (cell.browserSession) {
      const result = await auth().admin.createUser({ email, password: crypto.randomUUID(), email_confirm: true });
      if (result.error || !result.data.user) throw new Error('Loopback GoTrue did not create an isolated recovery identity');
      id = result.data.user.id;
      cleanup.add(id);
    }
    const response = await cell.request(reset, { body: { email }, headers: headers() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: true });
    if (id) expect(await verifyMail(cell, email, 'recovery')).toBe(id);
  },
}, { browserAuth: true });
