'use client';

import type { BotTask, BotTaskStatus } from '@kortix/sdk';
import { ArchiveIcon, BellSimpleIcon, ClockIcon } from '@phosphor-icons/react';

import { useLocale, useTranslations } from '../../../i18n';
import { SolidCheckIcon } from '../../../internal/icons/solid-check-icon';
import { cn } from '../../../lib/utils';
import { STATUS_TEXT } from '../../../primitives/status';
import { SessionStatusMark } from '../../../session/list/session-status-mark';
import { statusTone } from './task-model';

/**
 * A task's status as one bare `size-4` glyph, the same marks as a session
 * row (`SessionStatusMark`): Working is the working ring, Ready for review the
 * ready mark, Needs you the question, Failed the red ring. Scheduled is a
 * clock, a chat reminder a bell, Done a muted check. The status word is said
 * once, by the group or the meta line, so the glyph is `aria-hidden`.
 */
export function TaskStatusGlyph({ task, className }: { task: Pick<BotTask, 'kind' | 'status'>; className?: string }) {
  return (
    <span aria-hidden className={cn('flex size-4 shrink-0 items-center justify-center', className)}>
      {glyphOf(task)}
    </span>
  );
}

function glyphOf(task: Pick<BotTask, 'kind' | 'status'>) {
  if (task.kind === 'reminder') return <BellSimpleIcon className={cn('size-4', STATUS_TEXT.neutral)} />;
  switch (task.status) {
    case 'working':
      return <SessionStatusMark status="running" />;
    case 'ready_for_review':
      return <SessionStatusMark status="done" />;
    case 'needs_you':
      return <SessionStatusMark status="needs-you" waitingOn="answer" />;
    case 'failed':
      return <SessionStatusMark status="failed" />;
    case 'scheduled':
      return <ClockIcon className={cn('size-4', STATUS_TEXT[statusTone(task.status)])} />;
    case 'archived':
      return <ArchiveIcon className={cn('size-4', STATUS_TEXT.neutral)} />;
    default:
      return <SolidCheckIcon className={cn('size-4', STATUS_TEXT.neutral)} />;
  }
}

/** The status word: "Working", "Ready for review", "Needs you", … */
export function useTaskStatusWord(): (status: BotTaskStatus) => string {
  const t = useTranslations('botTasks.status');
  return (status) => t(status);
}

/**
 * An absolute time a person can check at a glance: "4:06 PM" today,
 * "Tomorrow 9:00 AM", "Fri 3:00 PM" within the week, "Dec 18, 9:00 AM" after.
 */
export function useTaskWhen(): (iso: string | null | undefined, now?: number) => string {
  const t = useTranslations('botTasks.when');
  const locale = useLocale();
  return (iso, now = Date.now()) => {
    const at = iso ? new Date(iso) : null;
    if (!at || Number.isNaN(at.getTime())) return '';
    const clock = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(at);
    const day = (offset: number) => {
      const d = new Date(now);
      d.setDate(d.getDate() + offset);
      return d.toDateString();
    };
    if (at.toDateString() === day(0)) return t('today', { time: clock });
    if (at.toDateString() === day(1)) return t('tomorrow', { time: clock });
    if (at.getTime() > now && at.getTime() - now < 6 * 86_400_000) {
      return t('weekday', { day: new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(at), time: clock });
    }
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at);
  };
}
