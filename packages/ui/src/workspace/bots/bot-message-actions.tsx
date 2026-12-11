'use client';

import { useCreateSessionReminder, useFeatureFlag } from '@kortix/sdk/react';
import { ArrowBendUpLeftIcon, ArrowUpRightIcon, BellSimpleIcon, DotsThreeIcon, MarkdownLogoIcon } from '@phosphor-icons/react';
import { useState, useSyncExternalStore, type ReactNode } from 'react';

import { AnimatedCopyIcon } from '../../animated-copy-icon';
import { useLocale, useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { useCopy } from '../../internal/hooks/use-copy';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import { errorToast, successToast } from '../../primitives/toast';
import { useSessionIds } from '../../providers/session-ids';
import { markdownToPlainText } from '../spaces/space-timeline';
import { messageTime, replyExcerpt } from './bot-conversation-items';
import { remindPresets, type RemindPreset } from './tasks/task-model';

/** A small round ghost icon button beside a bubble. */
const ACTION = 'text-muted-foreground hover:text-foreground rounded-full';

/**
 * One clock for every age label on the page: a single 1s interval while any
 * label is mounted, so a long chat does not run a timer per message.
 */
const clockListeners = new Set<() => void>();
let clockNow = Date.now();
let clockTimer: ReturnType<typeof setInterval> | undefined;
function subscribeClock(listener: () => void) {
  clockListeners.add(listener);
  if (!clockTimer) {
    clockNow = Date.now();
    clockTimer = setInterval(() => {
      clockNow = Date.now();
      clockListeners.forEach((l) => l());
    }, 1000);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

/**
 * How long ago a message was sent: "12 sec ago", "5 min ago", "3 hr ago",
 * "2 days ago", then the date past a month. English drops the abbreviation's
 * period ("sec." → "sec"); other languages keep their own short form.
 */
export function messageAge(at: string, locale: string, now: number): string {
  const then = Date.parse(at);
  if (!Number.isFinite(then)) return '';
  const s = Math.max(0, Math.round((now - then) / 1000));
  const rtf = new Intl.RelativeTimeFormat(locale, { style: 'short', numeric: 'always' });
  const [value, unit]: [number, Intl.RelativeTimeFormatUnit] =
    s < 60 ? [s, 'second'] : s < 3600 ? [Math.floor(s / 60), 'minute'] : s < 86400 ? [Math.floor(s / 3600), 'hour'] : [Math.floor(s / 86400), 'day'];
  if (unit === 'day' && value >= 30) return new Date(then).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
  const label = rtf.format(-value, unit);
  return locale.toLowerCase().startsWith('en') ? label.replace(/\.(?=\s)/g, '') : label;
}

function MessageAge({ at, align }: { at: string; align: 'start' | 'end' }) {
  const locale = useLocale();
  const now = useSyncExternalStore(subscribeClock, () => clockNow, () => 0);
  const iso = messageTime(at);
  if (!now) return null;
  return (
    <time
      dateTime={iso}
      className={cn('text-muted-foreground px-1.5 text-xs leading-none whitespace-nowrap tabular-nums', align === 'end' && 'text-right')}
    >
      {messageAge(iso, locale, now)}
    </time>
  );
}

/**
 * The hover actions of one chat message, beside its bubble: shown on hover,
 * on keyboard focus and while the More menu is open; transparent, not
 * unmounted, so Tab reaches them. Reply and Copy on every message, Reply
 * nearest the bubble: a reply copies as plain text, a person's message as
 * typed. A reply adds the More menu: Copy as Markdown and Remind me (three
 * preset times, a reminder on the chat session). Copying confirms in place,
 * the icon turns into a check; no toast.
 *
 * The parent row must carry `group/message`.
 */
export function BotMessageActions({
  text,
  reply,
  remind,
  onReply,
  time,
  at,
  side = reply ? 'start' : 'end',
}: {
  text: string;
  /** A Bot reply (markdown): copy as plain text; its menu adds Copy as Markdown. */
  reply?: boolean;
  /** The menu adds "Remind me" (a reply only, and only while reminders are on): a reminder on the scope's chat session. */
  remind?: boolean;
  /** Start a reply to this message in the composer. */
  onReply?: () => void;
  /** When the message was sent, shown as the first line of the More menu. */
  time?: ReactNode;
  /** When the message was sent: its age ("12 sec ago") shows under the actions. */
  at?: string;
  /** Which side of the bubble the actions sit on: `start` right of it (a reply, someone else's message), `end` left of it (your own). */
  side?: 'start' | 'end';
}) {
  const t = useTranslations('botPage');
  // One copy state for the button and the menu: Copy as Markdown flips the same icon.
  const { copied, copy } = useCopy({ toast: false });
  const label = copied ? t('chat.copied') : t('chat.copy');

  const copyButton = (
    <Hint key="copy" label={label} side="top">
      <Button
        variant="ghost"
        size="icon"
        className={ACTION}
        aria-label={label}
        onClick={() => void copy(reply ? markdownToPlainText(text) : text)}
      >
        <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
          <AnimatedCopyIcon copied={copied}>{copied ? <SolidCheckIcon /> : <Copy />}</AnimatedCopyIcon>
        </span>
      </Button>
    </Hint>
  );
  const replyButton = onReply ? (
    <Hint key="reply" label={t('chat.reply')} side="top">
      <Button variant="ghost" size="icon" className={ACTION} aria-label={t('chat.reply')} onClick={onReply}>
        <ArrowBendUpLeftIcon />
      </Button>
    </Hint>
  ) : null;
  const moreMenu = (
    <DropdownMenu key="more">
      <Hint label={t('chat.moreActions')} side="top">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className={ACTION} aria-label={t('chat.moreActions')}>
            <DotsThreeIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align={reply ? 'start' : 'end'} className="min-w-48">
        {time ? (
          <>
            <DropdownMenuLabel className="text-muted-foreground font-normal tabular-nums">{time}</DropdownMenuLabel>
            <DropdownMenuSeparator />
          </>
        ) : null}
        {reply ? (
          <DropdownMenuItem onSelect={() => void copy(text)}>
            <MarkdownLogoIcon />
            {t('chat.copyMarkdown')}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => void copy(text)}>
            <Copy />
            {t('chat.copy')}
          </DropdownMenuItem>
        )}
        {reply && remind ? <RemindMeMenu text={text} /> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  // Read outward from the bubble: Copy, Reply, More. A Bot reply's actions sit
  // right of its bubble, a person's left of theirs, so the person's run mirrors.
  // A person's message has no More menu: Copy and Reply only.
  const actions = reply ? [copyButton, replyButton, moreMenu] : [copyButton, replyButton];
  return (
    <div
      data-slot="message-actions"
      className={cn(
        'pointer-events-none flex shrink-0 flex-col gap-1 opacity-0',
        side === 'start' ? 'items-start' : 'items-end',
        'group-hover/message:pointer-events-auto group-hover/message:opacity-100',
        'group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100',
        'has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
      )}
    >
      <div className="flex items-center gap-0.5">{reply ? actions : [...actions].reverse()}</div>
      {at ? <MessageAge at={at} align={side} /> : null}
      {/* Announces the copy to a screen reader: the check is visual only. */}
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? t('chat.copied') : ''}
      </span>
    </div>
  );
}

/**
 * "Remind me ›": In 1 hour, Later today (before 17:00 only) and Tomorrow
 * (`remindPresets`, shared with the Tasks page), each
 * with its absolute local time on the right. A pick sets a one-time reminder
 * on the chat session (the scope's session, the current one) that fires as the
 * viewer with "Remind me about: <the message>". The times are read when the
 * submenu opens. Nothing draws while the `reminders` flag is off or the scope
 * names no session.
 */
function RemindMeMenu({ text }: { text: string }) {
  const { projectId, sessionId } = useSessionIds();
  const flag = useFeatureFlag(projectId, 'reminders');
  if (!projectId || !sessionId || !flag.enabled) return null;
  return <RemindMeSub projectId={projectId} sessionId={sessionId} text={text} />;
}

/** The longest message excerpt a "Remind me" reminder carries (characters). */
const REMIND_EXCERPT_MAX = 280;

function RemindMeSub({ projectId, sessionId, text }: { projectId: string; sessionId: string; text: string }) {
  const t = useTranslations('botPage.chat');
  const locale = useLocale();
  const create = useCreateSessionReminder(projectId, sessionId);
  const [now, setNow] = useState(() => new Date());
  const time = (at: Date) => new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(at);
  const dayTime = (at: Date) => new Intl.DateTimeFormat(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(at);
  const labels: Record<RemindPreset['id'], string> = { hour: t('remindIn1Hour'), later: t('remindLaterToday'), tomorrow: t('remindTomorrow') };
  const set = (at: Date, shown: string) => {
    const input = { prompt: t('remindPrompt', { text: replyExcerpt(markdownToPlainText(text), REMIND_EXCERPT_MAX) }), at: at.toISOString() };
    const send = () =>
      create.mutate(input, {
        onSuccess: () => successToast(t('reminderSet', { time: shown }), { compact: true }),
        onError: () => errorToast(t('reminderFailed'), { actions: [{ label: t('retry'), onClick: send }] }),
      });
    send();
  };
  return (
    <DropdownMenuSub onOpenChange={(open) => open && setNow(new Date())}>
      <DropdownMenuSubTrigger>
        <BellSimpleIcon />
        {t('remindMe')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {remindPresets(now).map(({ id, at }) => {
          const shown = id === 'tomorrow' ? dayTime(at) : time(at);
          return (
            <DropdownMenuItem key={id} onSelect={() => set(at, shown)}>
              {labels[id]}
              <DropdownMenuShortcut className="tabular-nums">{shown}</DropdownMenuShortcut>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
