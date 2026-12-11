'use client';

import { isDesktop } from '@kortix/ui/internal/lib/desktop';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';

import { RB2B_SCRIPT_ID, RB2B_SCRIPT_URL, rb2bMayLoad } from '@/lib/analytics/rb2b';

declare global {
  interface Window {
    /** Set by the RB2B script: cancels its pending timers, so a visit it has not sent yet is never sent. */
    _rb2bCleanup?: () => void;
  }
}

/**
 * Loads the RB2B visitor identification script on a marketing page, once the
 * visitor's CookieYes answer allows it (`rb2bMayLoad`). `ConsentGate` mounts
 * it, so it never runs on a signed-in page.
 *
 * One run of the RB2B script sends one page view, about 3 s after it loads.
 * A client-side route change therefore replaces the script element, as
 * RB2B's Next.js guide does. Leaving the marketing pages unmounts the tracker:
 * it cancels a send the script has not made yet, so the URL of the next page
 * (/auth, a workspace) never reaches RB2B.
 */
export function Rb2bTracker() {
  const pathname = usePathname();
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    const decide = () =>
      setAllowed(
        rb2bMayLoad({
          hostname: window.location.hostname,
          desktop: isDesktop(),
          cookie: document.cookie,
          localOptIn: process.env.NEXT_PUBLIC_RB2B_LOCAL === 'true',
        }),
      );
    decide();
    // CookieYes (loaded by GTM) writes its cookie when the banner loads (the
    // region default) and again when the visitor answers.
    document.addEventListener('cookieyes_banner_load', decide);
    document.addEventListener('cookieyes_consent_update', decide);
    return () => {
      document.removeEventListener('cookieyes_banner_load', decide);
      document.removeEventListener('cookieyes_consent_update', decide);
    };
  }, []);

  useEffect(() => {
    if (!allowed) return;
    document.getElementById(RB2B_SCRIPT_ID)?.remove();
    const script = document.createElement('script');
    script.id = RB2B_SCRIPT_ID;
    script.async = true;
    script.src = RB2B_SCRIPT_URL;
    document.head.appendChild(script);
  }, [allowed, pathname]);

  useEffect(
    () => () => {
      window._rb2bCleanup?.();
      document.getElementById(RB2B_SCRIPT_ID)?.remove();
    },
    [],
  );

  return null;
}
