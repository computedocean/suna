'use client';

import { ProjectAppsNavItem, ProjectArtifactsNavItem } from './footer/project-apps-nav';
import { ProjectBotsNavItem } from './footer/project-bots-nav';
import { ProjectGoalsNavItem } from './footer/project-goals-nav';
import { ProjectMemoryNavItem } from './footer/project-memory-nav';
import { ProjectFilesNavItem } from './footer/project-files-nav';
import { ProjectReviewNavItem } from './footer/project-review-nav';
import { ProjectTasksNavItem } from './footer/project-tasks-nav';
import { PinnableRow, type PinnablePage } from './rail-pins';
import {
  CustomizeGlyph,
  useCapabilityAccess,
} from '../../internal/layout/project-settings-nav';
import { isProjectAdminPath, useOpenNewAgent } from '../../internal/layout/project-capability-nav';
import { NAV_ROW_ACTION_CLASS } from '../../internal/layout/project-nav-row';
import { useDrawerViewport } from '../../primitives/drawer';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { useIsMobile } from '../../internal/hooks';
import { useTranslations } from '../../i18n';
import { DotsThreeOutlineIcon, PlusIcon, StackSimpleIcon } from '@phosphor-icons/react';
import { useFeatureFlag } from '@kortix/sdk/react';
import { useEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { SidebarGlyph } from '../../icons/sidebar-toggle';
import { useNavRowMeta } from './nav-row-meta';
import {
  SIDEBAR_NAV_DEFAULTS,
  openCustomizeSidebar,
  useSidebarNavStore,
  type SidebarNavEntry,
} from '../../internal/stores/sidebar-nav-store';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { adminPath, uiRoutes } from '../../lib/routes';
import { ProjectNavRow } from '../../internal/layout/project-nav-row';

/**
 * The nav rows under New session, in one fixed order. Each row applies its
 * own flag and permission gate and renders nothing when the project does not
 * offer it. Spaces are the channel sidebar under the `chat` flag
 * (project-spaces-nav.tsx).
 *
 * `review` is first: it is the one row that counts what waits on you (change
 * requests, agent questions, approvals), as Review is first in the Spaces
 * list and a top row of the mobile drawer.
 *
 * `apps` is the Apps row. With the `library` flag on it is the one Library of
 * Apps and artifacts; off, `artifacts` is its own row.
 *
 * `memory` (`config_volume`) is not pinnable. It is the only entry to
 * workspace memory when `chat` is off.
 *
 * `bots` (`kortix_bot`) is last: a section, the Bots row and one row per Bot
 * (`ProjectBotsNavItem`), right above the session list. Last, so its rows
 * never push the fixed rows down. The icon rail (`sidebar_rail`) draws its own
 * Bots button, so its More menu leaves it out.
 */
/** The customizable rows, Bots, Tasks (`ProjectBotNavItems`) and Agent templates (the rail's More, `kortix_bot`). */
type NavRowId = SidebarNavEntry['id'] | 'bots' | 'tasks' | 'botTemplates';

const subscribeNoop = () => () => {};

/** Time to cross the gap between the More row and its menu before it closes. */
const HOVER_CLOSE_DELAY_MS = 150;

/**
 * The rows in the order and visibility chosen in "Customize sidebar"
 * (`customize-sidebar-modal.tsx`), then Bots. The layout lives in
 * localStorage, which the server cannot read: the first client render uses the
 * defaults, the same as the server HTML, and the saved layout applies right
 * after hydration.
 */
function useNavRows(): { shown: NavRowId[]; layout: readonly SidebarNavEntry[] } {
  const saved = useSidebarNavStore((s) => s.items);
  const hydrated = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const layout = hydrated ? saved : SIDEBAR_NAV_DEFAULTS;
  return { shown: [...layout.filter((e) => e.visibility !== 'never').map((e) => e.id), 'bots'], layout };
}

/** `review={false}`: the host shows the Review row elsewhere (`chat` on: first in `ProjectSpacesNav`). */
export function ProjectNavItems({
  projectId,
  review = true,
  bots = true,
  customize = true,
  pin,
  counts = true,
}: {
  projectId: string;
  review?: boolean;
  /** False: the host shows the Bots row elsewhere (`chat` on: first in `ProjectSpacesNav`; the icon rail: its own button). */
  bots?: boolean;
  /** False: Customize has its own control (the icon rail's, `sidebar_rail`). */
  customize?: boolean;
  /** The rail's More menu: each row gets a pin button that shows the page on the rail. */
  pin?: { pins: readonly PinnablePage[]; toggle: (id: PinnablePage) => void };
  /** False (the rail's More menu): no count badges. */
  counts?: boolean;
}) {
  const { shown, layout } = useNavRows();
  // The rail's More menu (`pin`) lists every row; the plain sidebar follows the layout.
  // The rail's More also lists Agent templates (the row draws nothing with `kortix_bot` off).
  const rows: NavRowId[] = pin ? [...SIDEBAR_NAV_DEFAULTS.map((e) => e.id), 'bots', 'botTemplates'] : shown;
  return (
    <>
      {rows.filter((id) => (review || id !== 'review') && (customize || id !== 'customize') && (bots && !pin ? true : id !== 'bots')).map((id) =>
        pin && id !== 'customize' && id !== 'bots' && id !== 'memory' && id !== 'artifacts' && id !== 'botTemplates' && id !== 'tasks' ? (
          <PinnableRow key={id} pinned={pin.pins.includes(id)} onToggle={() => pin.toggle(id)}>
            <NavItem id={id} projectId={projectId} counts={counts} />
          </PinnableRow>
        ) : (
          <NavItem key={id} id={id} projectId={projectId} counts={counts} />
        ),
      )}
      {pin ? null : <MoreNavItem projectId={projectId} layout={layout} />}
    </>
  );
}

/**
 * The last nav row. Its menu holds every row moved under More, so hiding a row
 * never makes its page unreachable, then "Customize sidebar". Absent when the
 * project offers the caller no row.
 */
function MoreNavItem({ projectId, layout }: { projectId: string; layout: readonly SidebarNavEntry[] }) {
  const t = useTranslations('sidebar');
  const meta = useNavRowMeta(projectId);
  const isMobile = useIsMobile();
  // Below 768px the menu opens as a modal drawer: a click opens it.
  // Hover-to-open would open the modal drawer, whose overlay fires pointerleave
  // on this row and closes it again.
  const sheet = useDrawerViewport();
  const { setOpenMobile } = useSidebar();
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hidden = layout.filter((e) => e.visibility === 'never' && meta[e.id]);
  // The Agent template library (`kortix_bot`): in More, where the host serves the page.
  const botFlag = useFeatureFlag(projectId, 'kortix_bot');
  const templatesHref = botFlag.enabled ? (uiRoutes().botTemplates?.(projectId) ?? null) : null;

  const closeSheet = () => {
    if (isMobile) setOpenMobile(false);
  };

  // A mouse opens the menu on hover. Touch and keyboard keep the click and Enter/Space toggle.
  // The menu was opened with the mouse: its close leaves focus where it is.
  const byPointer = useRef(false);
  const cancelClose = () => clearTimeout(closeTimer.current);
  const hoverOpen = (e: PointerEvent) => {
    if (e.pointerType === 'mouse') byPointer.current = true;
    if (e.pointerType !== 'mouse' || sheet) return;
    cancelClose();
    setOpen(true);
  };
  const hoverClose = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse' || sheet) return;
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS);
  };
  useEffect(() => cancelClose, []);

  if (Object.keys(meta).length === 0) return null;

  return (
    <SidebarMenuItem>
      {/* Non-modal: a modal menu blocks pointer events on the body, which fires
          pointerleave on the row and closes the menu it just opened. */}
      <DropdownMenu
        open={open}
        onOpenChange={(next) => {
          // A click, Enter or Space: the close returns focus to More, as a keyboard needs.
          if (next) byPointer.current = false;
          setOpen(next);
        }}
        modal={false}
      >
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton
            tooltip={t('more')}
            className="group/menu-button text-sidebar-foreground relative"
            onPointerEnter={hoverOpen}
            onPointerLeave={hoverClose}
            // Hover already opened it: the click must not toggle it shut.
            onPointerDown={(e) => {
              if (e.pointerType === 'mouse' && open && !sheet) e.preventDefault();
            }}
          >
            <span className="shrink-0">
              <DotsThreeOutlineIcon weight="fill" />
            </span>
            <span className="truncate">{t('more')}</span>
          </SidebarMenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="right"
          sideOffset={8}
          className="w-[15rem]"
          // A mouse opened it: closing must not move focus back to More, or More keeps a focus ring.
          onCloseAutoFocus={(e) => {
            if (byPointer.current) e.preventDefault();
          }}
          onPointerEnter={hoverOpen}
          onPointerLeave={hoverClose}
        >
          {hidden.map((entry) => {
            const row = meta[entry.id]!;
            return (
              <DropdownMenuItem key={entry.id} asChild>
                <Link href={row.href} prefetch={false} onClick={closeSheet}>
                  {row.icon}
                  {row.label}
                </Link>
              </DropdownMenuItem>
            );
          })}
          {templatesHref ? (
            <DropdownMenuItem asChild>
              <Link href={templatesHref} prefetch={false} onClick={closeSheet}>
                <StackSimpleIcon />
                {t('botTemplates')}
              </Link>
            </DropdownMenuItem>
          ) : null}
          {hidden.length > 0 || templatesHref ? <DropdownMenuSeparator /> : null}
          {/* Opens a modal from a menu: let the menu close and return focus first. */}
          <DropdownMenuItem
            onClick={() => {
              setOpen(false);
              requestAnimationFrame(openCustomizeSidebar);
            }}
          >
            <SidebarGlyph />
            {t('customizeSidebar')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  );
}

/**
 * Review, for the people who decide: the caller may read Review and act on
 * it (approve a change request, answer an agent). The Customize access rule's
 * `review` tab, the rule the mobile drawer's Review row applies too.
 */
function ReviewNavEntry({ projectId, counts }: { projectId: string; counts: boolean }) {
  const access = useCapabilityAccess(projectId);
  if (!access.settled || !access.tabs.includes('review')) return null;
  return <ProjectReviewNavItem projectId={projectId} bare={!counts} />;
}

/**
 * Customize, for the people who may configure the project: one link into
 * Workspace settings, on Agents when the caller may read them (Customize is
 * agent-centric). Since 2026-11-08 Customize IS that panel, so there is no
 * disclosure here: the panel's rail lists Agents, Models, Skills and the
 * rest. Review is its own row (`ReviewNavEntry`). On hover, the row's right
 * edge holds + (New agent). Absent when the caller may open no capability page.
 */
function CustomizeNavEntry({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const tTabs = useTranslations('agentEditor.tabs');
  const pathname = useUiPathname();
  const access = useCapabilityAccess(projectId);
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE).allowed === true;
  const openNewAgent = useOpenNewAgent();
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();

  if (!access.settled || access.tabs.length === 0) return null;
  const hasAgents = access.tabs.includes('agent');
  const close = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarMenuItem className="group/nav-row">
      <SidebarMenuButton asChild isActive={isProjectAdminPath(pathname)} className="text-sidebar-foreground pr-8">
        {/* Prefetched: the sidebar swaps to the panel's rail on the click,
            and the page should be there when the swap lands. */}
        {/* `data-kx-settings-entry`: the desktop tab strip sends this link to
            the settings tab you were last in (apps/web desktop-tabs-gate.tsx). */}
        <Link
          href={hasAgents ? adminPath(projectId, 'agents') : adminPath(projectId)}
          prefetch
          onClick={close}
          data-kx-settings-entry=""
        >
          <span className="shrink-0">
            <CustomizeGlyph />
          </span>
          <span className="truncate">{t('customize')}</span>
        </Link>
      </SidebarMenuButton>
      {hasAgents && canCreate && openNewAgent ? (
        <Hint side="top" label={tTabs('newAgent')}>
          <Button
            variant="secondary"
            size="icon-xs"
            type="button"
            aria-label={tTabs('newAgent')}
            className={NAV_ROW_ACTION_CLASS}
            onClick={() => {
              close();
              openNewAgent();
            }}
          >
            <PlusIcon />
          </Button>
        </Hint>
      ) : null}
    </SidebarMenuItem>
  );
}

function NavItem({ id, projectId, counts }: { id: NavRowId; projectId: string; counts: boolean }) {
  switch (id) {
    case 'tasks':
      return <ProjectTasksNavItem projectId={projectId} bare={!counts} />;
    case 'botTemplates':
      return <ProjectBotTemplatesNavItem projectId={projectId} />;
    case 'bots':
      return <ProjectBotsNavItem projectId={projectId} />;
    case 'review':
      return <ReviewNavEntry projectId={projectId} counts={counts} />;
    case 'customize':
      return <CustomizeNavEntry projectId={projectId} />;
    case 'apps':
      return (
        <>
          <ProjectAppsNavItem projectId={projectId} />
        </>
      );
    case 'artifacts':
      // Its own row, so moving Apps into More never hides it.
      return <ProjectArtifactsNavItem projectId={projectId} />;
    case 'files':
      // Only Review shows a count in the sidebar.
      return <ProjectFilesNavItem projectId={projectId} showCount={false} />;
    case 'goals':
      return <ProjectGoalsNavItem projectId={projectId} />;
    case 'memory':
      return <ProjectMemoryNavItem projectId={projectId} />;
  }
}

/**
 * The nav rows with `kortix_bot` on: Tasks first, then the same rows as with
 * the flag off. Their order and visibility come from "Customize sidebar", and
 * the last row is More (the rows moved under it, Agent templates, then
 * "Customize sidebar"). The Bots block is not here: the host draws it after
 * these rows, before Pinned and Sessions.
 */
export function ProjectBotNavItems({ projectId }: { projectId: string }) {
  return (
    <>
      <NavItem id="tasks" projectId={projectId} counts />
      <ProjectNavItems projectId={projectId} bots={false} />
    </>
  );
}

/** Agent templates (`kortix_bot`), a row of the rail's More. Nothing while the flag is off or the host serves no template page. */
function ProjectBotTemplatesNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar');
  const pathname = useUiPathname();
  const flag = useFeatureFlag(projectId, 'kortix_bot');
  const href = flag.enabled ? (uiRoutes().botTemplates?.(projectId) ?? null) : null;
  if (!href) return null;
  return (
    <ProjectNavRow active={pathname === href} label={t('botTemplates')} href={href} prefetch>
      <StackSimpleIcon />
      <span className="min-w-0 flex-1 truncate">{t('botTemplates')}</span>
    </ProjectNavRow>
  );
}
