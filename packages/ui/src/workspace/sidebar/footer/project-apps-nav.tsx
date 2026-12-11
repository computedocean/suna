'use client';

import { uiRoutes } from '../../../lib/routes';
import { NAV_ROW_ACTION_CLASS, ProjectNavRow } from '../../../internal/layout/project-nav-row';

import { useTranslations } from '../../../i18n';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { useArtifactMutations, useFeatureFlag, useProjectApps } from '@kortix/sdk/react';
import { BooksIcon, CardsThreeIcon, GlobeSimpleIcon, PlusIcon } from '@phosphor-icons/react';
import { useUiPathname, useUiRouter } from '../../../providers/ui-provider';
import { Button } from '../../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import Hint from '../../../primitives/hint';
import { BLANK_WORKBOOK_FILE, blankWorkbookBase64 } from '../../../files/blank-workbook';
import { KIND_GLYPH } from '../../../primitives/kind-glyphs';
import { errorToast } from '../../../primitives/toast';
import { useIsMobile } from '../../../internal/hooks';
import { useSidebar } from '../../../primitives/sidebar';
import { railPanelPageOf } from '../rail-page-panel';

/**
 * The Apps row is the project's library: its Apps and its artifacts
 * (KRTX-5370; the page has a tab per type). It shows to a caller who can
 * deploy an App, while the project has an App they can open, and wherever the
 * project has Artifacts (the `artifacts` flag, where the Artifacts row used to
 * show). A member who can do none of these got an empty page that told them
 * to "ask an agent to build one". Nothing shows until the answers land, so
 * the row never appears and then vanishes.
 */
export function useAppsRowVisible(projectId: string | undefined): boolean {
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY);
  const apps = useProjectApps(projectId);
  const artifactsOn = useFeatureFlag(projectId, 'artifacts').enabled;
  if (canDeploy.allowed === true || artifactsOn) return true;
  if (canDeploy.isLoading) return false;
  return (apps.data?.length ?? 0) > 0;
}

/**
 * The `library` flag (work in progress): on, one Library row and one page for
 * Apps and artifacts. Off, the sidebar has an Apps row and an Artifacts row,
 * each to its own page.
 */
export function useLibraryEnabled(projectId: string | undefined): boolean {
  return useFeatureFlag(projectId, 'library').enabled === true;
}

/** `pathname` is `href` or a page under it. */
function under(pathname: string | null, href: string): boolean {
  return !!pathname && (pathname === href || pathname.startsWith(`${href}/`));
}

/**
 * The Apps row. With `library` on it is the Library: Apps and artifacts, one
 * page. Off, it is Apps only, and `ProjectArtifactsNavItem` is its own row.
 */
export function ProjectAppsNavItem({ projectId }: { projectId: string }) {
  const library = useLibraryEnabled(projectId);
  return library ? <LibraryNavRow projectId={projectId} /> : <AppsOnlyNavRow projectId={projectId} />;
}

/** `library` off: the Apps row, to `/apps`, which lists the project's Apps. */
function AppsOnlyNavRow({ projectId }: { projectId: string }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const pathname = useUiPathname();
  const canDeploy = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_APP_DEPLOY);
  const apps = useProjectApps(projectId);
  const href = projectId ? uiRoutes().apps(projectId) : null;
  const visible = canDeploy.allowed === true || (!canDeploy.isLoading && (apps.data?.length ?? 0) > 0);
  if (!href || !visible) return null;
  const label = tI18nComplete.raw('text89dd748442c1');
  return (
    <ProjectNavRow active={under(pathname, href)} label={label} href={href} prefetch>
      <span className="shrink-0">
        <GlobeSimpleIcon />
      </span>
      {label}
    </ProjectNavRow>
  );
}

/** The Artifacts row shows when the `artifacts` flag is on and the Library (which lists them) is off. */
export function useArtifactsRowVisible(projectId: string | undefined): boolean {
  const library = useLibraryEnabled(projectId);
  const artifactsOn = useFeatureFlag(projectId ?? '', 'artifacts').enabled === true;
  return !!projectId && !library && artifactsOn;
}

/** `library` off: the Artifacts row, to `/artifacts`, where the project has Artifacts. */
export function ProjectArtifactsNavItem({ projectId }: { projectId: string }) {
  const t = useTranslations('artifacts');
  const pathname = useUiPathname();
  const visible = useArtifactsRowVisible(projectId);
  const href = projectId ? uiRoutes().artifacts(projectId) : null;
  if (!href || !visible) return null;
  const label = t('title');
  return (
    <ProjectNavRow
      active={under(pathname, href)}
      label={label}
      href={href}
      prefetch
      action={<ArtifactCreateMenu projectId={projectId} href={href} />}
    >
      <span className="shrink-0">
        <CardsThreeIcon />
      </span>
      {label}
    </ProjectNavRow>
  );
}

/**
 * The Artifacts row's "+": the Create menu of the Artifacts page, from the sidebar. A doc, a
 * sheet and slides (a blank deck) open at once, empty. It shows where the Artifacts page's
 * Create makes them: the editors on and artifact write allowed. With neither, there is no "+".
 * The last row opens the Artifacts page.
 */
function ArtifactCreateMenu({ projectId, href }: { projectId: string; href: string }) {
  const tApps = useTranslations('appsList');
  const tArtifacts = useTranslations('artifacts');
  const router = useUiRouter();
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  const { create } = useArtifactMutations(projectId);
  // A blank doc or sheet opens in its editor: the menu makes them only while the editors are on.
  const editorsOn = useFeatureFlag(projectId, 'artifact_feature_flag').enabled === true;
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE).allowed === true;
  const canDoc = editorsOn && canWrite;
  if (!canDoc) return null;
  const go = (to: string) => {
    if (isMobile) setOpenMobile(false);
    router.push(to);
  };
  const newDoc = async () => {
    try {
      // An empty doc, as the page's Create makes it: its page shows "Title" and "Start typing".
      const a = await create.mutateAsync({ files: { 'index.md': { content: '\n' } } });
      go(`${uiRoutes().artifacts(projectId)}/${a.artifact_id}`);
    } catch {
      errorToast(tArtifacts('docCreateFailed'));
    }
  };
  const newSheet = async () => {
    try {
      // An empty workbook, opened at once: its page offers Ask Kortix and the imports.
      const a = await create.mutateAsync({
        title: tArtifacts('untitledSheet'),
        files: { [BLANK_WORKBOOK_FILE]: { content_base64: await blankWorkbookBase64() } },
      });
      go(`${uiRoutes().artifacts(projectId)}/${a.artifact_id}`);
    } catch {
      errorToast(tArtifacts('sheetCreateFailed'));
    }
  };
  const DocGlyph = KIND_GLYPH.doc;
  const SheetGlyph = KIND_GLYPH.sheet;
  const DeckGlyph = KIND_GLYPH.slides;
  const label = tApps('createMenu');
  return (
    <DropdownMenu>
      <Hint side="top" label={label}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="secondary"
            size="icon-xs"
            aria-label={label}
            aria-busy={create.isPending || undefined}
            data-testid="sidebar-artifact-create"
            className={NAV_ROW_ACTION_CLASS}
          >
            <PlusIcon />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="start" side="right">
        <DropdownMenuItem onSelect={() => void newDoc()} disabled={create.isPending}>
          <DocGlyph /> {tApps('kind.doc')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void newSheet()} disabled={create.isPending}>
          <SheetGlyph /> {tApps('kind.sheet')}
        </DropdownMenuItem>
        {/* The deck's blank file is the web app's: its Artifacts page makes it (`?create=deck`) and opens it. */}
        <DropdownMenuItem onSelect={() => go(`${href}?create=deck`)} disabled={create.isPending}>
          <DeckGlyph /> {tApps('kind.slides')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => go(href)}>
          <CardsThreeIcon /> {tArtifacts('title')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** `library` on: one row for the project's library of Apps and artifacts. No hover card; the page lists them. */
function LibraryNavRow({ projectId }: { projectId: string }) {
  const tLibrary = useTranslations('appsList');
  const pathname = useUiPathname();
  const visible = useAppsRowVisible(projectId);
  const href = projectId ? uiRoutes().apps(projectId) : null;
  if (!href || !visible) return null;
  const label = tLibrary('library');
  return (
    <ProjectNavRow
      active={railPanelPageOf(projectId, pathname) === 'apps'}
      label={label}
      href={href}
      prefetch
    >
      {/* shrink-0 so the glyph keeps its box when the label is long or the
              sidebar is narrow — the sibling rows wrap their icons the same way. */}
      <span className="shrink-0">
        {/* regular, lighter than the app-wide bold: the Library glyph reads too heavy at bold. */}
        <BooksIcon weight="regular" />
      </span>
      {label}
    </ProjectNavRow>
  );
}
