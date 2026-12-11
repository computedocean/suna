'use client';

import { useTranslations } from '@/i18n/use-translations';
import type { EmailFlowMode } from '@/lib/auth/unified-auth-flow';
import {
  FieldError,
  InfoStrip,
  QuietLinks,
  StepHeader,
} from '@kortix/ui/internal/auth/auth-primitives';
import { m } from 'motion/react';

/**
 * "Check your email": the link in the email is the only way on. The email
 * carries no code, so this step has no code field (sign-in and sign-up by
 * email are link only).
 */
export function EmailLinkStep({
  sentEmail,
  errorMessage,
  info,
  resendIn,
  pending,
  pendingAction,
  passwordEnabled,
  /** The flow mode the send action resolved: 'signup' names the signup
   * confirmation email GoTrue minted; 'unknown' the send whose email kind
   * only the mailbox knows (sign-in link or confirmation, KRTX-3504 — the
   * API no longer says which); 'closed' a sign-in-only send that reaches the
   * mailbox only when the account exists. Anything else keeps the generic
   * link copy (KRTX-2516's fail-open). */
  mode,
  onResend,
  onChangeEmail,
  onPassword,
}: {
  sentEmail: string | null;
  errorMessage: string | null;
  info: string | null;
  resendIn: number;
  pending: boolean;
  pendingAction: 'continue' | 'link' | 'resend' | 'password' | 'sso' | null;
  passwordEnabled: boolean;
  mode?: EmailFlowMode;
  onResend: () => void;
  onChangeEmail: () => void;
  onPassword: () => void;
}) {
  const t = useTranslations('auth.unified');
  // The copy must name the email the mailbox receives (KRTX-2195): a signup
  // gets the confirmation email, so "a link" read the mail as the wrong
  // message. KRTX-3504: the API no longer says whether the address holds an
  // account, so an eligible send ('unknown') reaches mailboxes as EITHER kind
  // — the copy names both; a closed-signup send ('closed') mails a sign-in
  // link only when the account exists — the copy claims nothing more. Any
  // other mode keeps the generic link copy (KRTX-2516's fail-open).
  const descriptionKey =
    mode === 'unknown'
      ? 'link.unknownDescription'
      : mode === 'closed'
        ? 'link.closedDescription'
        : 'link.description';
  const confirmed = mode === 'signup';
  // The form column holds still; each step paints in place.
  const rise = (_delay = 0) => ({ initial: false as const });
  return (
    <>
      <m.div {...rise(0)}>
        <StepHeader
          title={t('link.title')}
          description={t.rich(confirmed ? 'link.confirmDescription' : descriptionKey, {
            email: sentEmail ?? '',
            address: (chunks) => (
              <span className="text-foreground font-medium wrap-break-word">{chunks}</span>
            ),
          })}
        />
      </m.div>

      <m.div {...rise(0.06)}>
        {info && <InfoStrip message={info} />}

        {errorMessage && <FieldError id="link-error" message={errorMessage} />}

        <QuietLinks
          disabled={pending}
          links={[
            { key: 'email', label: t('useDifferentEmail'), onClick: onChangeEmail },
            passwordEnabled
              ? {
                  key: 'password',
                  label: pendingAction === 'password' ? t('oneMoment') : t('usePasswordInstead'),
                  onClick: onPassword,
                }
              : null,
            // Plain text while the countdown runs, then the resend action.
            resendIn > 0
              ? { key: 'resend', label: t('link.resendIn', { seconds: resendIn }) }
              : {
                  key: 'resend',
                  label: pendingAction === 'resend' ? t('sending') : t('link.resend'),
                  onClick: onResend,
                },
          ]}
        />
      </m.div>
    </>
  );
}
