import { getTranslations } from '@/i18n/get-translations';
import { NextRequest, NextResponse } from 'next/server';

import { buildMobileSessionHandoffUrl } from '@/lib/auth/mobile-handoff';
import { markSessionCookiesHttpOnly, toPublicSession } from '@/lib/auth/server-session';
import { sameOriginRequest } from '@/lib/auth/submit-auth';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

// ---------------------------------------------------------------------------
// POST /api/auth/verify-otp — trade a one-time token hash for a session. The
// session lands in the HttpOnly cookie on THIS response; the browser gets only
// the public part (`lib/auth/server-session.ts`).
//
//   { token_hash, type: 'magiclink' }      the Kortix in Chrome side panel
//   + mobileCallbackState                  answer the native hand-off URL too
//
// The emailed numeric code (`{ email, token }`) is refused with 400: sign-in
// and sign-up by email are by link only (lib/auth/email-link.ts).
// ---------------------------------------------------------------------------

const NO_STORE = { 'Cache-Control': 'no-store, private' } as const;

type Body = {
  email?: unknown;
  token?: unknown;
  token_hash?: unknown;
  type?: unknown;
  mobileCallbackState?: unknown;
};

/** GoTrue's token hash: hex SHA-224, `pkce_`-prefixed for a PKCE flow. */
const TOKEN_HASH = /^(pkce_)?[0-9a-f]{56}$/;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export async function POST(request: NextRequest) {
  const t = await getTranslations('auth.routeErrors');
  if (!sameOriginRequest(request)) {
    return NextResponse.json({ error: { message: t('crossSite') } }, { status: 403, headers: NO_STORE });
  }
  let body: Body;
  try {
    body = (await request.json()) as Body;
  } catch {
    return NextResponse.json({ error: { message: t('invalidRequest') } }, { status: 400, headers: NO_STORE });
  }

  const tokenHash = text(body.token_hash);
  // A body that names an email code is refused outright, even beside a token hash.
  if (body.email !== undefined || body.token !== undefined || body.type !== 'magiclink' || !tokenHash || !TOKEN_HASH.test(tokenHash)) {
    return NextResponse.json({ error: { message: t('invalidRequest') } }, { status: 400, headers: NO_STORE });
  }
  const supabase = await createClient();
  const verified = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
  if (verified.error || !verified.data.session) {
    return NextResponse.json(
      { error: { message: verified.error?.message ?? 'Verification failed', code: verified.error?.code ?? null } },
      { status: 400, headers: NO_STORE },
    );
  }

  await markSessionCookiesHttpOnly();
  const session = verified.data.session;
  const mobileCallbackState = text(body.mobileCallbackState);
  return NextResponse.json(
    {
      session: toPublicSession(session, verified.data.user),
      // The app signs in with the same session it would have read from the
      // cookie. Built here: the refresh token never reaches page scripts.
      mobileHandoffUrl: mobileCallbackState
        ? buildMobileSessionHandoffUrl({
            origin: request.headers.get('origin') ?? request.nextUrl.origin,
            state: mobileCallbackState,
            accessToken: session.access_token,
            refreshToken: session.refresh_token,
          })
        : null,
    },
    { headers: NO_STORE },
  );
}
