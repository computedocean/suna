/**
 * RB2B website visitor identification (decision 2026-12-11): which marketing
 * visits may load the RB2B script. Pure functions; `components/analytics/
 * rb2b-tracker.tsx` applies them, the unit test pins them.
 *
 * RB2B names the company behind a visit, and for a US visitor the person's
 * business profile, and posts it to the team's Slack channel. The script sends
 * the page URL and title, the referrer and the Meta and HubSpot cookies to
 * RB2B (US). So it loads only:
 *
 * 1. on kortix.com, never on dev, staging, a preview, a self-hosted install
 *    or a white-label domain. A local run opts in with
 *    NEXT_PUBLIC_RB2B_LOCAL=true to test the loader; the script itself counts
 *    only hosts that contain kortix.com, so a local visit never reaches RB2B;
 * 2. outside the desktop app;
 * 3. on marketing pages: the tracker mounts in `ConsentGate`, so it runs only
 *    where the CookieYes banner shows. Never on a signed-in page or /auth;
 * 4. after the CookieYes banner grants the `advertisement` category. Google
 *    consent mode in GTM grants it by default in the US and denies it
 *    everywhere else until the visitor accepts.
 */

import { readAdConsent } from './posthog-config';

/** The account key from the RB2B dashboard (Script). Public: every visitor's browser receives it. */
export const RB2B_ACCOUNT_KEY = 'Q6J2RHJXX76D';

/** The script RB2B serves for the account. Its host and LiveIntent's are in the CSP `script-src`. */
export const RB2B_SCRIPT_URL = `https://ddwl4m2hdecbv.cloudfront.net/b/${RB2B_ACCOUNT_KEY}/${RB2B_ACCOUNT_KEY}.js.gz`;

/** The id of the script element, so a route change can replace it. */
export const RB2B_SCRIPT_ID = 'rb2b-script';

const RB2B_HOSTS = new Set(['kortix.com', 'www.kortix.com']);

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.localhost');
}

export interface Rb2bContext {
  hostname: string;
  /** The desktop app's user agent (`isDesktop()`). */
  desktop: boolean;
  /** `document.cookie`, read for the CookieYes answer. */
  cookie: string;
  /** NEXT_PUBLIC_RB2B_LOCAL === 'true'. */
  localOptIn: boolean;
}

/** Whether this page may load the RB2B script now. */
export function rb2bMayLoad({ hostname, desktop, cookie, localOptIn }: Rb2bContext): boolean {
  if (desktop) return false;
  const host = RB2B_HOSTS.has(hostname) || (localOptIn && isLocalHost(hostname));
  if (!host) return false;
  return readAdConsent(cookie) === 'granted';
}
