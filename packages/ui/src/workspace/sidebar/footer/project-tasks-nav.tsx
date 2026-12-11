'use client';

import { useBotTaskCounts, useFeatureFlag } from '@kortix/sdk/react';
import { ListChecksIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../../i18n';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';
import { uiRoutes } from '../../../lib/routes';
import { CountBadge } from '../../../primitives/count-badge';
import { useUiPathname } from '../../../providers/ui-provider';
import { tasksNavCount } from '../../bots/bot-nav-model';

/** The Tasks page's path, or null where the host does not serve it or `kortix_bot` is off. */
export function useTasksHref(projectId: string): string | null {
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  return flag.enabled ? (uiRoutes().tasks?.(projectId) ?? null) : null;
}

/**
 * The caller's Tasks count (`tasksNavCount`: needs you + ready for review).
 * It reads the open list of all Bots through `select`, the same cache entry
 * as the Tasks page, so the row's count and the page's list are one read
 * and the page opens on data the row already holds. 0 until it answers.
 */
export function useTasksNavCount(projectId: string, enabled: boolean): number {
  const counts = useBotTaskCounts(enabled ? projectId : null, { enabled });
  return tasksNavCount(counts.data);
}

/**
 * The Tasks row (`kortix_bot`): the caller's Bot tasks, with the count of the
 * ones that wait on them (a question to answer, a result to review). Its
 * count shares the Tasks page's list read, so a hover finds the list cached;
 * the link prefetches the route on intent (`ProjectNavRow`). Nothing while
 * the flag is off or the host serves no Tasks page.
 */
export function ProjectTasksNavItem({ projectId, bare = false }: { projectId: string; /** No count (the rail's More menu). */ bare?: boolean }) {
  const t = useTranslations('sidebar');
  const pathname = useUiPathname();
  const href = useTasksHref(projectId);
  const count = useTasksNavCount(projectId, !!href);
  if (!href) return null;
  const path = href.split('?')[0]!;
  const active = !!pathname && (pathname === path || pathname.startsWith(`${path}/`));
  return (
    <ProjectNavRow active={active} label={t('tasks')} href={href} prefetch>
      <ListChecksIcon />
      <span className="min-w-0 flex-1 truncate">{t('tasks')}</span>
      {!bare && count > 0 ? (
        <CountBadge count={count} tone="waiting" aria-label={t('tasksCount', { count })} />
      ) : null}
    </ProjectNavRow>
  );
}
