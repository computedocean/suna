/**
 * Real HTTP + Postgres proof for CASA ASVS 2.2.2: a password write on
 * auth.users (what GoTrue does for a change, a reset and an admin update)
 * revokes every credential minted from the person's sign-in — the CLI logins,
 * the OAuth tokens Kortix issues to MCP clients and apps, unredeemed codes,
 * Capture devices they paired, computers they connected — and records the
 * time for the stateless ones. Keys made on purpose (a personal access token,
 * an agent session token, an IT-enrolled Capture device) and another
 * person's credentials keep working. A write that leaves the hash alone
 * revokes nothing.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { accountMembers, accounts, oauthAccessTokens, oauthClients, oauthRefreshTokens } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';

import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { hashSecretKey } from '../shared/crypto';
import { db } from '../shared/db';
import { __setPasswordChangeLoaderForTests, issuedBeforePasswordChange } from '../shared/password-change';
import { deleteFromView, insertIntoView } from './helpers/compat-views';

const PERSON = crypto.randomUUID();
const OTHER = crypto.randomUUID();
const CLIENT = crypto.randomUUID();
const ENROLLMENT = crypto.randomUUID();

const secrets: Record<string, string> = {};
let ip = 0;

function headers(token: string) {
  ip += 1;
  return { Authorization: `Bearer ${token}`, 'x-forwarded-for': `198.51.100.${ip % 250}` };
}
const me = (token: string) => app.request('/v1/accounts/me', { headers: headers(token) });
const captureCredentials = (token: string) =>
  app.request('/v1/capture/credentials', { method: 'POST', headers: headers(token) });
function refreshGrant(refresh: string) {
  ip += 1;
  return app.request('/v1/oauth/token', {
    method: 'POST',
    headers: { 'x-forwarded-for': `198.51.100.${ip % 250}` },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: CLIENT, refresh_token: refresh }),
  });
}

async function count(query: ReturnType<typeof sql>): Promise<number> {
  const res = (await db.execute(query)) as unknown as Array<{ n: string }> | { rows: Array<{ n: string }> };
  return Number((Array.isArray(res) ? res : res.rows)[0]!.n);
}

async function mintOAuthPair(userId: string, tag: string) {
  const access = `kortix_oat_${tag}${crypto.randomUUID().replaceAll('-', '')}`;
  const refresh = `kortix_ort_${tag}${crypto.randomUUID().replaceAll('-', '')}`;
  const [row] = await db
    .insert(oauthAccessTokens)
    .values({ tokenHash: hashSecretKey(access), clientId: CLIENT, userId, accountId: userId, scopes: ['profile'], expiresAt: new Date(Date.now() + 3600_000) })
    .returning();
  await db.insert(oauthRefreshTokens).values({
    tokenHash: hashSecretKey(refresh), accessTokenId: row!.id, clientId: CLIENT, userId, accountId: userId, expiresAt: new Date(Date.now() + 86_400_000),
  });
  return { access, refresh };
}

async function seedCaptureDevice(userId: string, enrollmentTokenId: string | null): Promise<string> {
  const token = `kortix_cap_${crypto.randomUUID().replaceAll('-', '')}abcdefgh`;
  await db.execute(sql`
    insert into kortix.capture_devices (account_id, user_id, machine_key_sha256, token_hash, token_issued_at, enrollment_token_id)
    values (${userId}::uuid, ${userId}::uuid, ${hashSecretKey(token).slice(0, 64)}, ${hashSecretKey(token)}, now(), ${enrollmentTokenId}::uuid)`);
  return token;
}

const setPassword = (userId: string, hash: string) =>
  db.execute(sql`update auth.users set encrypted_password = ${hash} where id = ${userId}::uuid`);

beforeAll(async () => {
  __setPasswordChangeLoaderForTests(null);
  await db.execute(sql`
    insert into auth.users (id, email, encrypted_password) values
      (${PERSON}::uuid, ${`person-${PERSON}@example.com`}, 'hash-1'),
      (${OTHER}::uuid, ${`other-${OTHER}@example.com`}, 'hash-1')`);
  for (const id of [PERSON, OTHER]) await db.insert(accounts).values({ accountId: id, name: `password-change-${id}` });
  await insertIntoView(db, accountMembers, [
    { accountId: PERSON, userId: PERSON, accountRole: 'owner' },
    { accountId: OTHER, userId: OTHER, accountRole: 'owner' },
  ]);
  await db.insert(oauthClients).values({
    clientId: CLIENT, clientSecretHash: hashSecretKey('unused'), name: 'password-change', clientType: 'public', scopes: ['profile'],
  });
  const inNinetyDays = new Date(Date.now() + 90 * 86_400_000);
  for (const [who, id] of [['person', PERSON], ['other', OTHER]] as const) {
    secrets[`${who}DeviceLogin`] = (await createAccountToken({ accountId: id, userId: id, name: 'CLI · device login', expiresAt: inNinetyDays, expiryRenewDays: 90 })).secretKey;
    Object.assign(secrets, Object.fromEntries(Object.entries(await mintOAuthPair(id, who[0]!)).map(([k, v]) => [`${who}_${k}`, v])));
  }
  // A browser CLI login minted before renewing expiries existed: only its name marks it.
  secrets.personLegacyCliLogin = (await createAccountToken({ accountId: PERSON, userId: PERSON, name: 'CLI · build-box', expiresAt: inNinetyDays })).secretKey;
  secrets.personPat = (await createAccountToken({ accountId: PERSON, userId: PERSON, name: 'deploy script', expiresAt: inNinetyDays })).secretKey;
  secrets.personSessionToken = (
    await createAccountToken({ accountId: PERSON, userId: PERSON, name: 'session', agentGrant: null, sessionId: crypto.randomUUID() } as never)
  ).secretKey;
  await db.execute(sql`
    insert into kortix.oauth_authorization_codes (code, client_id, user_id, account_id, redirect_uri, scopes, code_challenge, expires_at)
    values (${`code-${PERSON}`}, ${CLIENT}::uuid, ${PERSON}::uuid, ${PERSON}::uuid, 'http://127.0.0.1/cb', '["profile"]'::jsonb, 'x', now() + interval '5 minutes')`);
  secrets.personCaptureDevice = await seedCaptureDevice(PERSON, null);
  secrets.personEnrolledDevice = await seedCaptureDevice(PERSON, ENROLLMENT);
  await db.execute(sql`
    insert into kortix.tunnel_connections (account_id, owner_user_id, name, setup_token_hash) values
      (${PERSON}::uuid, ${PERSON}::uuid, 'person laptop', 'hash-person'),
      (${OTHER}::uuid, ${OTHER}::uuid, 'other laptop', 'hash-other')`);
});

afterAll(async () => {
  __setPasswordChangeLoaderForTests(null);
  await db.delete(oauthClients).where(eq(oauthClients.clientId, CLIENT));
  await db.execute(sql`delete from kortix.capture_devices where account_id = ${PERSON}::uuid`);
  await db.execute(sql`delete from kortix.tunnel_connections where account_id in (${PERSON}::uuid, ${OTHER}::uuid)`);
  await db.execute(sql`delete from kortix.password_changes where user_id in (${PERSON}::uuid, ${OTHER}::uuid)`);
  await deleteFromView(db, accountMembers, sql`account_id in (${PERSON}::uuid, ${OTHER}::uuid)`);
  for (const id of [PERSON, OTHER]) await db.delete(accounts).where(eq(accounts.accountId, id));
  await db.execute(sql`delete from auth.users where id in (${PERSON}::uuid, ${OTHER}::uuid)`);
});

describe('a password change revokes every login-derived credential', () => {
  test('before the change every credential is accepted', async () => {
    for (const key of ['personDeviceLogin', 'personLegacyCliLogin', 'personPat', 'person_access', 'otherDeviceLogin', 'other_access']) {
      expect((await me(secrets[key]!)).status).toBe(200);
    }
    expect((await captureCredentials(secrets.personCaptureDevice!)).status).not.toBe(401);
  });

  test('a write that keeps the hash (a profile update, a sign-in) revokes nothing', async () => {
    await db.execute(sql`update auth.users set raw_user_meta_data = '{"name":"x"}'::jsonb, last_sign_in_at = now() where id = ${PERSON}::uuid`);
    await setPassword(PERSON, 'hash-1');
    expect(await count(sql`select count(*) n from kortix.password_changes where user_id = ${PERSON}::uuid`)).toBe(0);
    expect((await me(secrets.personDeviceLogin!)).status).toBe(200);
    expect((await me(secrets.person_access!)).status).toBe(200);
  });

  test('after the change the person\'s login credentials get 401, their API keys and the other person do not', async () => {
    await setPassword(PERSON, 'hash-2');

    for (const key of ['personDeviceLogin', 'personLegacyCliLogin', 'person_access']) {
      expect((await me(secrets[key]!)).status).toBe(401);
    }
    const refused = await refreshGrant(secrets.person_refresh!);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe('invalid_grant');
    expect((await captureCredentials(secrets.personCaptureDevice!)).status).toBe(401);

    // Kept: a key made on purpose, and an IT-enrolled Capture device.
    expect((await me(secrets.personPat!)).status).toBe(200);
    expect((await captureCredentials(secrets.personEnrolledDevice!)).status).not.toBe(401);
    // Control: the other person's credentials, including a refresh.
    expect((await me(secrets.otherDeviceLogin!)).status).toBe(200);
    expect((await me(secrets.other_access!)).status).toBe(200);
    expect((await refreshGrant(secrets.other_refresh!)).status).toBe(200);
  });

  test('rows: revoked at the source, kept rows untouched', async () => {
    expect(await count(sql`select count(*) n from kortix.oauth_access_tokens where user_id = ${PERSON}::uuid and revoked_at is null`)).toBe(0);
    expect(await count(sql`select count(*) n from kortix.oauth_refresh_tokens where user_id = ${PERSON}::uuid and revoked_at is null`)).toBe(0);
    expect(await count(sql`select count(*) n from kortix.oauth_authorization_codes where user_id = ${PERSON}::uuid`)).toBe(0);
    expect(await count(sql`select count(*) n from kortix.account_tokens where user_id = ${PERSON}::uuid and status = 'active'`)).toBe(2);
    expect(await count(sql`select count(*) n from kortix.account_tokens where user_id = ${PERSON}::uuid and status = 'active' and session_id is not null`)).toBe(1);
    expect(await count(sql`select count(*) n from kortix.capture_devices where user_id = ${PERSON}::uuid and revoked_at is null`)).toBe(1);
    expect(await count(sql`select count(*) n from kortix.capture_devices where user_id = ${PERSON}::uuid and revoked_by = ${PERSON}::uuid`)).toBe(1);
    expect(await count(sql`select count(*) n from kortix.tunnel_connections where owner_user_id = ${PERSON}::uuid and setup_token_hash is not null`)).toBe(0);
    expect(await count(sql`select count(*) n from kortix.tunnel_connections where owner_user_id = ${OTHER}::uuid and setup_token_hash is not null`)).toBe(1);
  });

  test('the change time voids stateless credentials issued before it, not after', async () => {
    __setPasswordChangeLoaderForTests(null);
    const changedMs = await count(sql`select floor(extract(epoch from changed_at) * 1000)::bigint n from kortix.password_changes where user_id = ${PERSON}::uuid`);
    expect(await issuedBeforePasswordChange(PERSON, changedMs - 60_000)).toBe(true);
    expect(await issuedBeforePasswordChange(PERSON, changedMs - 1)).toBe(true);
    expect(await issuedBeforePasswordChange(PERSON, changedMs + 1)).toBe(false);
    // A credential that records whole seconds, issued in the second of the change, counts as before it.
    expect(await issuedBeforePasswordChange(PERSON, Math.floor(changedMs / 1000) * 1000)).toBe(changedMs % 1000 !== 0);
    expect(await issuedBeforePasswordChange(OTHER, changedMs - 60_000)).toBe(false);
  });
});
