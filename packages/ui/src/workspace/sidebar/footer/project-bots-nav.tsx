'use client';

import { useBots, useFeatureFlag } from '@kortix/sdk/react';
import { PlusIcon, RobotIcon, SquaresFourIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import { CaretRightSolidIcon } from '../../../icons/caret-right-solid';
import { useTranslations } from '../../../i18n';
import { ProjectNavRow } from '../../../internal/layout/project-nav-row';
import { cn } from '../../../lib/utils';
import { uiRoutes } from '../../../lib/routes';
import { Button } from '../../../primitives/button';
import { CountBadge } from '../../../primitives/count-badge';
import Hint from '../../../primitives/hint';
import Loading from '../../../primitives/loading';
import { SidebarMenuButton, SidebarMenuItem } from '../../../primitives/sidebar';
import { UiLink as Link, useUiPathname, useUiRouter } from '../../../providers/ui-provider';
import { sidebarBotRows } from '../../bots/bot-nav-model';
import { BotSidebarRow, botIdFromPath } from '../../bots/bot-sidebar-list';
import { CreateBotDialog } from '../../bots/create-bot-dialog';

/** The main sidebar lists at most this many Bots; the Bots page lists them all. */
const SIDEBAR_BOTS = 8;

/** How many rows the section drew last time, per workspace: it holds that room while the list loads. */
const rowsKey = (projectId: string) => `kortix:bots-nav-rows:${projectId}`;
const noSubscribe = () => () => {};
function readRows(projectId: string): number {
  try {
    const value = Number(window.localStorage.getItem(rowsKey(projectId)));
    return Number.isFinite(value) && value > 0 ? Math.min(value, SIDEBAR_BOTS + 1) : 0;
  } catch {
    return 0;
  }
}
function writeRows(projectId: string, rows: number) {
  try {
    if (rows > 0) window.localStorage.setItem(rowsKey(projectId), String(rows));
    else window.localStorage.removeItem(rowsKey(projectId));
  } catch {
    // Storage off (private mode): the section only loses its held room.
  }
}

/** Whether the Bots list under the row is folded, per workspace (open by default). */
const collapsedKey = (projectId: string) => `kortix:bots-nav-collapsed:${projectId}`;
const collapseListeners = new Set<() => void>();
function subscribeCollapsed(listener: () => void) {
  collapseListeners.add(listener);
  return () => collapseListeners.delete(listener);
}
function readCollapsed(projectId: string): boolean {
  try {
    return window.localStorage.getItem(collapsedKey(projectId)) === '1';
  } catch {
    return false;
  }
}
function writeCollapsed(projectId: string, collapsed: boolean) {
  try {
    if (collapsed) window.localStorage.setItem(collapsedKey(projectId), '1');
    else window.localStorage.removeItem(collapsedKey(projectId));
  } catch {
    // Storage off (private mode): the fold lasts until the next load.
  }
  collapseListeners.forEach((listener) => listener());
}

/**
 * The Bots block of the sidebar (`kortix_bot`), after the nav rows and before
 * Pinned and Sessions: a "Bots" nav row to the Bots page (its glyph turns into
 * a caret on hover that folds the list; All Bots and New Bot (+) at its right
 * edge on hover), then one row per Bot (`BotSidebarRow compact`: the mark, the name, and only
 * an unread dot or a working ring, never a count), My Kortix first. Past
 * `SIDEBAR_BOTS` a quiet "All Bots N" row links to the Bots page. A Bot page
 * then shows the chat alone (`sidebarListsBots`). The icon rail draws its own
 * Bots panel, so this block is only for the sidebar without a rail.
 *
 * While the flag or the list loads, the block keeps the room it took last
 * time (blank rows, one spinner), so the rows under it do not move.
 */
export function ProjectBotsNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar.iconRail');
  const tBot = useTranslations('botPage');
  const pathname = useUiPathname();
  const router = useUiRouter();
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const base = uiRoutes().bots?.(projectId) ?? null;
  const templatesHref = uiRoutes().botTemplates?.(projectId) ?? null;
  // The Bots page's cache entry (archived included), as the rail reads it: no request of its own.
  const bots = useBots(flag.enabled && base ? projectId : null, { archived: true });
  const held = useSyncExternalStore(noSubscribe, () => readRows(projectId), () => 0);
  const [creating, setCreating] = useState(false);
  const collapsed = useSyncExternalStore(subscribeCollapsed, () => readCollapsed(projectId), () => false);
  const toggleCollapsed = useCallback(() => writeCollapsed(projectId, !readCollapsed(projectId)), [projectId]);

  const all = (bots.data ?? []).filter((bot) => !bot.archived_at);
  const openBotId = botIdFromPath(projectId, pathname);
  const { rows, more } = sidebarBotRows(all, openBotId, SIDEBAR_BOTS);
  const loaded = flag.enabled && !!bots.data;
  const drawn = rows.length + (more > 0 ? 1 : 0);

  useEffect(() => {
    if (!flag.isLoading && !flag.enabled) writeRows(projectId, 0);
    else if (loaded) writeRows(projectId, drawn);
  }, [projectId, flag.isLoading, flag.enabled, loaded, drawn]);

  if (!base) return null;
  // The flag answered no, or it is still loading on a workspace that never showed Bots here.
  if (!flag.enabled && (!flag.isLoading || held === 0)) return null;

  const active = !!pathname && (pathname === base || pathname === templatesHref);
  const pending = flag.isLoading || bots.isLoading;
  // NAV_ROW_ACTION_CLASS's place and reveal, for a pair of controls instead of one.
  const actions =
    'absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-100 transition-opacity group-focus-within/nav-row:opacity-100 group-hover/nav-row:opacity-100 has-[[data-state=open]]:opacity-100 md:opacity-0';
  return (
    <>
      <ProjectNavRow
        active={active}
        label={t('bot')}
        href={base}
        prefetch
        className={flag.enabled ? 'pr-14' : undefined}
        action={
          <>
            {/* As a space row: the glyph turns into the caret on hover; the caret folds the Bots under the row. */}
            <button
              type="button"
              aria-expanded={!collapsed}
              aria-label={collapsed ? tBot('sidebar.showBots') : tBot('sidebar.hideBots')}
              onClick={toggleCollapsed}
              className="text-muted-foreground hover:text-sidebar-foreground hit-area-1.5 absolute top-1/2 left-2 flex size-4 -translate-y-1/2 items-center justify-center rounded-md opacity-0 group-focus-within/nav-row:opacity-100 group-hover/nav-row:opacity-100 focus-visible:opacity-100"
            >
              <CaretRightSolidIcon
                aria-hidden
                className={cn('duration-normal size-4 transition-transform ease-out', !collapsed && 'rotate-90')}
              />
            </button>
            {flag.enabled ? (
              // All Bots (grid) and New Bot (+) at the right edge, shown with the row's hover or focus.
              <div className={actions}>
                <Hint label={tBot('sidebar.allBots')} side="top">
                  <Button asChild variant="secondary" size="icon-xs">
                    <Link href={base} prefetch aria-label={tBot('sidebar.allBots')}>
                      <SquaresFourIcon />
                    </Link>
                  </Button>
                </Hint>
                <Hint label={tBot('newBot')} side="top">
                  <Button
                    variant="secondary"
                    size="icon-xs"
                    type="button"
                    aria-label={tBot('newBot')}
                    onClick={() => setCreating(true)}
                  >
                    <PlusIcon />
                  </Button>
                </Hint>
              </div>
            ) : null}
          </>
        }
      >
        <span className="shrink-0 group-focus-within/nav-row:invisible group-hover/nav-row:invisible">
          <RobotIcon />
        </span>
        <span className="truncate">{t('bot')}</span>
      </ProjectNavRow>
      {collapsed ? null : pending ? (
        // The held room: the spinner in the first row, blank rows under it.
        Array.from({ length: Math.max(1, held) }, (_, index) => (
          <li key={index} aria-busy={index === 0 || undefined} aria-hidden={index > 0 || undefined} className="flex h-8 items-center pl-2">
            {index === 0 ? <Loading className="size-4" /> : null}
          </li>
        ))
      ) : bots.isError ? (
        <li className="text-muted-foreground flex h-8 items-center gap-2 pl-2 text-xs">
          <span className="truncate">{tBot('sidebar.loadFailed')}</span>
          <Button variant="ghost" className="shrink-0" onClick={() => void bots.refetch()}>
            {tBot('tryAgain')}
          </Button>
        </li>
      ) : (
        <>
          {rows.map((bot) => (
            <BotSidebarRow key={bot.bot_id} projectId={projectId} bot={bot} open={bot.bot_id === openBotId} compact />
          ))}
          {more > 0 ? (
            <SidebarMenuItem>
              <SidebarMenuButton asChild className="text-muted-foreground gap-2">
                <Link href={base} prefetch>
                  {/* The empty lane keeps the label on the Bot names' x. */}
                  <span aria-hidden className="w-4 shrink-0" />
                  <span className="truncate">{tBot('sidebar.allBots')}</span>
                  <CountBadge count={all.length} className="ml-auto" />
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
        </>
      )}
      {flag.enabled ? (
        <CreateBotDialog
          projectId={projectId}
          open={creating}
          onOpenChange={setCreating}
          onCreated={(bot) => {
            const to = uiRoutes().bots?.(projectId, bot.bot_id);
            if (to) router.push(to);
          }}
        />
      ) : null}
    </>
  );
}
