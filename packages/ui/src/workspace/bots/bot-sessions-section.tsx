'use client';

import type { BotRun } from '@kortix/sdk';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { StatusDot } from '../../primitives/status';
import { UiLink as Link } from '../../providers/ui-provider';
import { elapsedMinutes, runProgress } from './bot-nav-model';
import { BOT_NAV_ROW } from './bot-needs-you-section';

/** The clock a running session's "Working · 3m" reads: ticks every 30 s, and only while `live`. */
export function useMinuteClock(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    // The first tick lands within 30 s; until then a new session reads "0m" (elapsed never goes negative).
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

/**
 * A session's status line: the working dot and "Working · 3m" while it runs,
 * "Done", or the failed dot and "Failed", then "2 of 5" when its task wrote steps.
 */
export function BotRunStatusLine({ run, now, className }: { run: BotRun; now: number; className?: string }) {
  const t = useTranslations('bots.nav');
  const progress = runProgress(run);
  let status: string;
  if (run.status === 'running') {
    const minutes = elapsedMinutes(run.created_at, now);
    const duration =
      minutes < 60 ? t('minutes', { minutes }) : t('hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
    status = t('workingFor', { duration });
  } else {
    status = run.status === 'done' ? t('done') : t('failed');
  }
  // The hue sits on the dot only: an accent fails contrast as text, so the words stay in meta ink.
  return (
    <span className={cn('text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs leading-tight', className)}>
      {run.status === 'done' ? null : <StatusDot tone={run.status === 'running' ? 'success' : 'destructive'} />}
      <span className="truncate">{status}</span>
      {progress ? (
        <span className="shrink-0 tabular-nums">{t('progress', { done: progress.done, total: progress.total })}</span>
      ) : null}
    </span>
  );
}

/** One session on two lines: its title, then its status line. Opens the session page. */
export function BotRunRow({
  projectId,
  run,
  now,
  onNavigate,
}: {
  projectId: string;
  run: BotRun;
  now: number;
  onNavigate?: () => void;
}) {
  const t = useTranslations('bots.nav');
  const title = run.title?.trim();
  return (
    <li>
      <Link
        href={uiRoutes().session(projectId, run.session_id)}
        prefetch
        onClick={onNavigate}
        className={cn(BOT_NAV_ROW, 'py-1.5')}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn('truncate leading-tight', title ? 'text-foreground' : 'text-muted-foreground')}>
            {title || t('untitledTask')}
          </span>
          <BotRunStatusLine run={run} now={now} />
        </span>
      </Link>
    </li>
  );
}
