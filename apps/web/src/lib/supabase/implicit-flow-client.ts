import { createClient } from '@supabase/supabase-js';
import { headers } from 'next/headers';

/**
 * A cookieless implicit-flow client for an auth email whose link returns to
 * the native app (`kortix://auth/callback`). The app holds no PKCE verifier,
 * so GoTrue must return the session in the redirect's fragment, as for the
 * app's own email screen. It stores nothing: it only sends.
 *
 * The URL and key resolve as in `createClient` (./server.ts): runtime values
 * first, `NEXT_PUBLIC_` only for dev mode.
 */
export async function createImplicitFlowClient() {
  const supabaseUrl =
    process.env.SUPABASE_SERVER_URL ||
    process.env.SUPABASE_URL ||
    process.env.KORTIX_PUBLIC_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const supabaseAnonKey =
    process.env.SUPABASE_ANON_KEY ||
    process.env.KORTIX_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
  // The visitor's IP and user agent, so GoTrue rate-limits the visitor, not this server.
  const requestHeaders = await headers();
  const forwarded: Record<string, string> = {};
  const userAgent = requestHeaders.get('user-agent');
  const clientIp = requestHeaders.get('x-forwarded-for') ?? requestHeaders.get('x-real-ip');
  if (userAgent) forwarded['user-agent'] = userAgent;
  if (clientIp) forwarded['x-forwarded-for'] = clientIp;
  return createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: forwarded },
    auth: { flowType: 'implicit', persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
