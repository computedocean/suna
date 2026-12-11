/**
 * Browser calls to the same-origin auth routes that mint, upgrade or end a
 * session. Each route writes the HttpOnly session cookie on its own response
 * (CASA ASVS 2.3.2); the browser receives only the public part of the session
 * and hands it to the in-memory browser session (`browser-session.ts`).
 */
import { AUTH_UNEXPECTED_MESSAGE } from './submit-auth';

import {
  adoptBrowserSession,
  clearBrowserSession,
  type BrowserSession,
} from './browser-session';

/** An auth route's refusal, with GoTrue's code when it gave one. */
export class AuthRouteError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'AuthRouteError';
  }
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' } as const;

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = (payload as { error?: { message?: string; code?: string | null } } | null)?.error;
    throw new AuthRouteError(error?.message || `Request failed (${response.status})`, response.status, error?.code ?? null);
  }
  return payload as T;
}

/** Sign in with a one-time magic-link token hash (the Kortix in Chrome side panel). */
export async function verifyMagicLinkTokenHash(tokenHash: string): Promise<BrowserSession> {
  const result = await postJson<{ session: BrowserSession }>('/api/auth/verify-otp', {
    type: 'magiclink',
    token_hash: tokenHash,
  });
  adoptBrowserSession(result.session);
  return result.session;
}

/** Verify a TOTP or SMS code and upgrade this session to aal2. */
export async function verifyMfaCode(input: {
  factorId: string;
  code: string;
  challengeId?: string;
}): Promise<BrowserSession> {
  const result = await postJson<{ session: BrowserSession }>('/api/auth/mfa-verify', input);
  adoptBrowserSession(result.session, 'MFA_CHALLENGE_VERIFIED');
  return result.session;
}

/**
 * The identity provider URL for a Google or SAML SSO sign-in. The server
 * writes the PKCE verifier cookie (HttpOnly) on this response.
 */
export async function authorizeUrl(
  input:
    | { kind: 'oauth'; provider: 'google'; redirectTo: string }
    | { kind: 'sso'; domain: string; redirectTo: string }
    | { kind: 'sso'; providerId: string; redirectTo: string },
): Promise<string> {
  const result = await postJson<{ url: string }>('/api/auth/authorize-url', input);
  return result.url;
}

/** The result shape `supabase.auth.signOut()` had; the sign-out sequence reads it. */
export type EndSessionResult = {
  error: { name: string; message: string; status?: number } | null;
};

/**
 * End this browser's session on the server: revoke at GoTrue (`global` or
 * `local`) and expire the HttpOnly cookie. A 200 always means the cookie is
 * gone; `error` says whether the revoke failed.
 */
export async function endServerSession(scope: 'global' | 'local'): Promise<EndSessionResult> {
  let response: Response;
  try {
    response = await fetch(`/api/auth/session?scope=${scope}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      cache: 'no-store',
      keepalive: true,
    });
  } catch (error) {
    // auth-js's own name for "the request never completed": the sign-out
    // sequence skips its retry on it.
    return {
      error: {
        name: 'AuthRetryableFetchError',
        message: error instanceof Error ? error.message : 'Network error',
      },
    };
  }
  if (!response.ok) {
    return { error: { name: 'AuthApiError', message: response.statusText || AUTH_UNEXPECTED_MESSAGE, status: response.status } };
  }
  clearBrowserSession();
  const body = (await response.json().catch(() => null)) as EndSessionResult | null;
  return { error: body?.error ?? null };
}

/**
 * Expire this browser's session cookie without a revoke, and forget the
 * in-memory session. Fire and forget: `keepalive` lets the request finish
 * after the page navigates away.
 */
export function dropServerSessionCookie(): void {
  try {
    void fetch('/api/auth/session?scope=none', {
      method: 'DELETE',
      credentials: 'same-origin',
      cache: 'no-store',
      keepalive: true,
    }).catch(() => {});
  } catch {
    // fetch itself threw (no network stack): nothing more this page can do.
  }
  clearBrowserSession();
}

/** Expire the cookie and wait for the answer: the next page load must not find the session. */
export async function dropServerSessionCookieAndWait(): Promise<void> {
  try {
    await fetch('/api/auth/session?scope=none', {
      method: 'DELETE',
      credentials: 'same-origin',
      cache: 'no-store',
      keepalive: true,
    });
  } catch {
    // Best effort; the in-memory copy goes regardless.
  }
  clearBrowserSession();
}
