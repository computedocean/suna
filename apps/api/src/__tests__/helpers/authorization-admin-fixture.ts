import { expect } from 'bun:test';
import { platformUserRoles } from '@kortix/db';
import { createClient } from '@supabase/supabase-js';
import { eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { parseTotpKey, totp } from '../../connectors/kortix-agent/totp';
import { createAccountToken } from '../../repositories/account-tokens';
import { db } from '../../shared/db';
import { decodeSupabaseJwtPayload } from '../../shared/jwt-verify';
import { type AuthorizationMatrixCell as Cell } from './authorization-http-matrix';
import { localTestDatabaseUrl } from './integration-fixtures';

export type AdminMatrixInput = NonNullable<Parameters<Cell['request']>[1]>;

/** A genuine local GoTrue browser sign-in, not a mock of the platform gate. */
export async function seedMatrixOperator(accountId: string, registerCleanup: (cleanup: () => Promise<void>) => void) {
  localTestDatabaseUrl();
  if (!config.SUPABASE_ANON_KEY) throw new Error('Local GoTrue requires an anonymous key');
  const url = new URL(config.SUPABASE_URL);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Admin authorization fixtures require the DB runner’s local GoTrue');
  }
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const identity = createClient(url.origin, config.SUPABASE_SERVICE_ROLE_KEY, options);
  const browser = createClient(url.origin, config.SUPABASE_ANON_KEY, options);
  const email = `admin-matrix-${crypto.randomUUID()}@example.com`;
  const password = crypto.randomUUID();
  const created = await identity.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error || !created.data.user) throw new Error(`Local admin creation failed: ${created.error?.message}`);
  const id = created.data.user.id;
  registerCleanup(async () => {
    try {
      await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, id));
      await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
    } finally {
      const { error } = await identity.auth.admin.deleteUser(id);
      if (error) throw new Error(`Local admin cleanup failed: ${error.message}`);
    }
  });
  const login = await browser.auth.signInWithPassword({ email, password });
  if (login.error || !login.data.session) throw new Error(`Local admin sign-in failed: ${login.error?.message}`);
  const factor = await browser.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Authorization fixture' });
  if (factor.error || !factor.data) throw new Error(`Local TOTP enrollment failed: ${factor.error?.message}`);
  const key = parseTotpKey({ secret: factor.data.totp.secret });
  const challenge = await browser.auth.mfa.challenge({ factorId: factor.data.id });
  if (challenge.error || !challenge.data) throw new Error(`Local TOTP challenge failed: ${challenge.error?.message}`);
  const verified = await browser.auth.mfa.verify({ factorId: factor.data.id, challengeId: challenge.data.id, code: totp(key, Date.now()).code });
  if (verified.error || !verified.data) throw new Error(`Local TOTP verification failed: ${verified.error?.message}`);
  const aal2 = verified.data.access_token;
  // Use a separate live sign-in for the AAL1 control; enrollment can retire the original session.
  const otherBrowser = createClient(url.origin, config.SUPABASE_ANON_KEY, options);
  const primaryOnly = await otherBrowser.auth.signInWithPassword({ email, password });
  if (primaryOnly.error || !primaryOnly.data.session) throw new Error(`Local AAL1 sign-in failed: ${primaryOnly.error?.message}`);
  const aal1 = primaryOnly.data.session.access_token;
  await db.execute(sql`insert into auth.users (id, email) values (${id}::uuid, ${email})`);
  for (const [aal, token] of Object.entries({ aal1, aal2 })) {
    const claims = decodeSupabaseJwtPayload(token);
    expect(claims).toMatchObject({ sub: id, aal });
    if (!claims?.session_id) throw new Error('Local GoTrue response omitted the session ID');
    await db.execute(sql`insert into auth.sessions (id, user_id, created_at, updated_at) values (${claims.session_id}::uuid, ${id}::uuid, now(), now())`);
  }
  await db.insert(platformUserRoles).values({ accountId: id, role: 'super_admin' });
  const pat = (await createAccountToken({ accountId, userId: id, name: 'admin-matrix-pat' })).secretKey;
  return { id, email, aal1, aal2, pat };
}

export type MatrixOperator = Awaited<ReturnType<typeof seedMatrixOperator>>;

export async function expectOrdinaryAdminRefusal(cell: Cell, id: string, input: AdminMatrixInput) {
  if (cell.caller === 'person' && !cell.browserSession) throw new Error('Expected an ordinary browser sign-in');
  const ordinary = await cell.request(id, { ...input, credential: cell.browserSession?.token ?? cell.token });
  expect(ordinary.status, id).toBe(403);
  expect(await ordinary.json()).toMatchObject(cell.sessionCaller
    ? { code: 'credential_fence_refused', check: 'platform-route' }
    : { message: 'Admin access required' });
}

export async function expectAdminMfaRefusals(cell: Cell, operator: MatrixOperator, id: string, input: AdminMatrixInput) {
  for (const credential of [operator.aal1, operator.pat]) {
    const refused = await cell.request(id, { ...input, credential });
    expect(refused.status, id).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'admin_mfa_required' });
  }
}
