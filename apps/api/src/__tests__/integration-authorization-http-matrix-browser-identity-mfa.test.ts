import { expect } from 'bun:test';
import { createClient } from '@supabase/supabase-js';
import { config } from '../config';
import { parseTotpKey, totp } from '../connectors/kortix-agent/totp';
import { decodeSupabaseJwtPayload } from '../shared/jwt-verify';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const create = 'auth.mfa.factors.create';
const challenge = 'auth.mfa.factors.challenge';
const verify = 'auth.mfa.factors.verify';
const remove = 'auth.mfa.factors.delete';
const enrollBody = { factor_type: 'totp', friendly_name: 'Local matrix authenticator' };
const refusal = (cell: AuthorizationMatrixCell) => cell.sessionCaller ? 403 : 401;
// replica-local: scratch data for the synthetic browser flow in this test process only.
const enrolled = new Map<string, { id: string; uri: string; challengeId?: string; steppedUp?: string }>();
function credentials(cell: AuthorizationMatrixCell) {
  const factor = enrolled.get(cell.userId);
  if (!factor) throw new Error('Expected the synthetic authenticator');
  return factor;
}

async function factors(cell: AuthorizationMatrixCell) {
  const { data, error } = await createClient(config.SUPABASE_URL, config.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  }).auth.admin.mfa.listFactors({ userId: cell.userId });
  if (error) throw new Error('Loopback GoTrue could not list synthetic MFA factors');
  return data.factors;
}

const step = (cell: AuthorizationMatrixCell, id: string, credential?: string) => cell.request(challenge, {
  params: { factorId: id }, body: {}, credential,
});

async function verifyFactor(cell: AuthorizationMatrixCell, id: string, cid: string, credential: string, uri: string) {
  const response = await cell.request(verify, {
    params: { factorId: id }, credential,
    body: { challenge_id: cid, code: totp(parseTotpKey({ uri }), Date.now()).code },
  });
  expect(response.status).toBe(200);
  const { access_token: token } = await response.json();
  if (typeof token !== 'string') throw new Error('Expected the local MFA session');
  expect(decodeSupabaseJwtPayload(token)).toMatchObject({ sub: cell.userId, aal: 'aal2' });
  return token;
}

const replyId = async (response: Response) => {
  expect(response.status).toBe(200);
  const { id } = await response.json();
  if (typeof id !== 'string') throw new Error('Expected a local MFA response ID');
  return id;
};

registerAuthorizationMatrix('browser-identity-mfa', {
  [create]: async cell => {
    expect((await cell.request(create, { body: enrollBody })).status).toBe(refusal(cell));
    const browser = cell.browserSession;
    if (!browser) return;
    expect(await factors(cell)).toEqual([]);
    const created = await cell.request(create, { body: enrollBody, credential: browser.token });
    expect(created.status).toBe(200);
    const { id, totp: key } = await created.json();
    if (typeof id !== 'string' || typeof key?.uri !== 'string') throw new Error('Expected a local authenticator enrollment');
    expect(await factors(cell)).toEqual([expect.objectContaining({ id, status: 'unverified', factor_type: 'totp' })]);
    enrolled.set(cell.userId, { id, uri: key.uri });
  },
  [challenge]: async cell => {
    const browser = cell.browserSession;
    const id = browser ? credentials(cell).id : crypto.randomUUID();
    expect((await step(cell, id)).status).toBe(refusal(cell));
    if (!browser) return;
    const factor = credentials(cell);
    factor.challengeId = await replyId(await step(cell, id, browser.token));
    expect(await factors(cell)).toEqual([expect.objectContaining({ id, status: 'unverified' })]);
  },
  [verify]: async cell => {
    const browser = cell.browserSession;
    const id = browser ? credentials(cell).id : crypto.randomUUID();
    const response = await cell.request(verify, {
      params: { factorId: id }, body: { challenge_id: crypto.randomUUID(), code: '000000' },
    });
    expect(response.status).toBe(refusal(cell));
    if (!browser) return;
    const factor = credentials(cell);
    if (!factor.challengeId) throw new Error('Expected a local MFA challenge');
    factor.steppedUp = await verifyFactor(cell, id, factor.challengeId, browser.token, factor.uri);
    expect(await factors(cell)).toEqual([expect.objectContaining({ id, status: 'verified', factor_type: 'totp' })]);
  },
  [remove]: async cell => {
    const browser = cell.browserSession;
    const id = browser ? credentials(cell).id : crypto.randomUUID();
    const params = { factorId: id };
    expect((await cell.request(remove, { params })).status).toBe(refusal(cell));
    if (!browser) return;
    expect(await factors(cell)).toEqual([expect.objectContaining({ id, status: 'verified' })]);
    const { steppedUp } = credentials(cell);
    if (!steppedUp) throw new Error('Expected the local stepped-up session');
    const response = await cell.request(remove, { params, credential: steppedUp });
    expect(await replyId(response)).toBe(id);
    expect(await factors(cell)).toEqual([]);
    enrolled.delete(cell.userId);
  },
}, { browserAuth: true });
