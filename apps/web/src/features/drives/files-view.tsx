'use client';

import { Button } from '@kortix/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@kortix/ui/sheet';
import { Skeleton } from '@kortix/ui/skeleton';
import {
  createFilesStore,
  type FilesStoreApi,
  useFilesStore,
  useFilesStoreApi,
} from '@kortix/ui/internal/stores/files-store';
import { Home } from '@kortix/ui/internal/icons/home';
import { ErrorState } from '@kortix/ui/error-state';
import {
  DriveExplorer,
  FileExplorerSourceProvider,
  FilesStoreProvider,
  drivePathFromParam,
  drivePathToParam,
  driveUrlWithPath,
  useDriveAvailability,
  useDriveFolder,
  useDriveUsage,
  useFolderAccess,
  useProjectDrive,
} from '@kortix/ui/files';
import Hint from '@kortix/ui/hint';
import { useOptionalSidebar } from '@kortix/ui/sidebar';
import { ProjectFilesView, SidebarToggle } from '@kortix/ui/workspace';
import { sessionOversightQueryKey } from '@kortix/ui/access/iam/session-oversight-card';
import { useAuth } from '@/features/providers/auth-provider';
import { useTranslations } from '@/i18n/use-translations';
import { type Drive, getProjectDetail, getSessionOversight } from '@kortix/sdk';
import { contract, qk, useCan } from '@kortix/sdk/react';
import {
  FolderSimpleIcon,
  HardDriveIcon,
  HardDrivesIcon,
  LockSimpleIcon,
  ShareNetworkIcon,
  TerminalWindowIcon,
  UserIcon,
  UsersIcon,
  ListIcon,
  MagnifyingGlassIcon,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { useDebounce } from '@kortix/ui';
import { type ComponentType, type ReactNode, useEffect, useMemo, useState } from 'react';

import { DriveConflictsBar } from './drive-conflicts-bar';
import {
  DriveFilesProvider,
  driveExplorerSource,
  distinguishPeople,
  driveFolderTest,
  heldDriveOf,
  parentDrivePath,
  toDrivePath,
  useDriveFileSearch,
} from './drive-explorer-source';
import { useBoxPaths } from './drive-box-path';
import { DriveFolderTree } from './drive-folder-tree';
import { FolderAccessDialog } from './folder-access-dialog';
import { FolderAccessPanel } from './folder-access-panel';
import { folderAudience } from './folder-audience';

/**
 * The workspace file browser. Drive and Repo keep their own listings and
 * operations; navigation does not change either source's access rules.
 */
export function FilesView({ projectId }: { projectId: string }) {
  const t = useTranslations('drives');
  const availability = useDriveAvailability(projectId);
  const drive = useProjectDrive(projectId, availability.enabled);
  const router = useRouter();
  // Volumes off for the project: there is no drive page; Files is the repo browser.
  // Trust only a fresh answer: a cached one may predate a switch flip.
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
    refetchOnWindowFocus: false,
  });
  const settled = detail.isFetchedAfterMount || (detail.isSuccess && !detail.isStale);
  const off = settled && !detail.isFetching && !availability.enabled;
  useEffect(() => {
    if (off) router.replace(`/workspaces/${projectId}/files`);
  }, [off, projectId, router]);

  let body: ReactNode;
  // Loading and error have no action row, so the sidebar opener floats over
  // them: on a phone it is the only way out of this page.
  if (availability.isLoading || (availability.enabled && drive.isLoading)) {
    body = (
      <div className="space-y-2 p-4 pt-12">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  } else if (!availability.enabled) {
    body = null;
  } else if (drive.isError || !drive.data) {
    body = (
      <ErrorState
        title={t('loadError')}
        className="h-full"
        action={
          <Button variant="outline" onClick={() => void drive.refetch()}>
            {t('retry')}
          </Button>
        }
      />
    );
  } else {
    body = <FilesBrowser key={drive.data.driveId} drive={drive.data} projectId={projectId} />;
  }

  // The browser draws its own opener in its action row.
  const browsing = availability.enabled && !drive.isLoading && !drive.isError && Boolean(drive.data);
  return (
    <div className="bg-background relative flex h-full min-h-0 flex-1 flex-col">
      {browsing ? null : <SidebarToggle placement="floating" />}
      {body}
    </div>
  );
}

function FilesBrowser({ drive, projectId }: { drive: Drive; projectId: string }) {
  const { user } = useAuth();
  const searchParams = useSearchParams();
  const router = useRouter();
  // Repo shows where the sidebar shows it: to people who hold Settings access.
  const canOpenRepo = useCan({ projectId, accountId: drive.accountId }, 'project.settings.write').allowed === true;
  const repoActive = canOpenRepo && searchParams.get('source') === 'repo';
  // All files is the default; old storage paths and the '~' shortcut still resolve.
  const [store] = useState(() => {
    const s = createFilesStore();
    s.setState({ currentPath: drivePathFromParam(searchParams.get('path'), drive.personalFolder), rootPath: '/', expandedDirs: new Set() });
    return s;
  });
  const repo = canOpenRepo ? { active: repoActive, onOpen: () => {
    const url = new URL(window.location.href);
    url.searchParams.set('source', 'repo');
    router.push(driveUrlWithPath(url.href, drivePathToParam(store.getState().currentPath, drive.personalFolder)));
  } } : undefined;
  const open = (path: string) => {
    store.getState().navigateToPath(path);
    if (!repoActive) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('source');
    router.push(driveUrlWithPath(url.href, drivePathToParam(path, drive.personalFolder)));
  };
  return (
    <DriveFilesProvider driveId={drive.driveId} projectId={projectId} userId={user?.id} personalFolder={drive.personalFolder}>
      <FilesStoreProvider store={store}>
        <DriveBrowserContent drive={drive} projectId={projectId} repo={repo} onOpen={open} />
      </FilesStoreProvider>
    </DriveFilesProvider>
  );
}

type RepoPlace = { active: boolean; onOpen: () => void };

function DriveBrowserContent({ drive, projectId, repo, onOpen }: {
  drive: Drive; projectId: string; repo?: RepoPlace; onOpen: (path: string) => void;
}) {
  const path = toDrivePath(useFilesStore((s) => s.currentPath));
  const store = useFilesStoreApi();
  const jump = <DriveJump drive={drive} repo={repo} path={path} store={store} onOpen={onOpen} />;
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <DriveTreeColumn>
        <DriveFolderTree drive={drive} path={path} onOpen={onOpen} repo={repo} />
      </DriveTreeColumn>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {repo?.active ? (
          <ProjectFilesView projectId={projectId} headerStart={jump} />
        ) : (
          <>
            <DrivePathInUrl personal={drive.personalFolder} />
            <FilesExplorer drive={drive} projectId={projectId} jump={jump} />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Writes the folder in view to `?path=` (see `drive-path-param.ts`), so a
 * reload or a shared link opens it, and the sidebar marks the place. 300 ms
 * after the last move, through `history.replaceState`: no history entry per folder.
 */
function DrivePathInUrl({ personal }: { personal: string | null }) {
  const currentPath = useFilesStore((s) => s.currentPath);
  const navigateToPath = useFilesStore((s) => s.navigateToPath);
  const store = useFilesStoreApi();
  // And the other way: a link to `?path=` while Drive is open (the upload
  // toast's "Open folder") moves the view. Our own writes land here too and
  // match the store, so they do nothing.
  const param = useSearchParams().get('path');
  useEffect(() => {
    const want = drivePathFromParam(param, personal);
    if (toDrivePath(want) !== toDrivePath(store.getState().currentPath)) navigateToPath(want);
  }, [param, personal, store, navigateToPath]);
  const { debouncedValue } = useDebounce(currentPath, 300);
  useEffect(() => {
    if (store.getState().currentPath !== debouncedValue) return;
    const next = driveUrlWithPath(window.location.href, drivePathToParam(debouncedValue, personal));
    const now = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    // `null`, not `window.history.state`: Next syncs `useSearchParams` only for
    // a replace that does not carry its own marker, and the sidebar's Drive
    // places read the folder from `?path=`. Still no history entry per folder.
    if (next !== now) window.history.replaceState(null, '', next);
  }, [debouncedValue, personal, store]);
  return null;
}

function FilesExplorer({ drive, projectId, jump }: { drive: Drive; projectId: string; jump: ReactNode }) {
  const router = useRouter();
  const t = useTranslations('drives');
  const ui = useTranslations('hardcodedUi.i18nComplete');
  const toggleSearch = useFilesStore((s) => s.toggleSearch);
  const currentPath = useFilesStore((s) => s.currentPath);
  const navigateToPath = useFilesStore((s) => s.navigateToPath);
  const path = toDrivePath(currentPath);
  const folder = useDriveFolder(drive.driveId, path);
  const access = folder.isError ? 'none' : (folder.data?.access ?? 'none');
  // People (`/Users`) holds the tree together: nothing is made or shared there.
  const structural = path === PEOPLE_ROOT;
  const canWrite = !structural && (access === 'write' || access === 'manage');
  const [sharing, setSharing] = useState(false);
  const [accessOpen, setAccessOpen] = useState(false);

  // A folder that is gone (deleted, moved, or never there) is not an error
  // page: step up to the nearest folder that lists.
  const missing =
    folder.isError && path !== '/' && (folder.error as { status?: number } | null)?.status === 404;
  useEffect(() => {
    if (!missing) return;
    navigateToPath(parentDrivePath(path).replace(/^\//, '') || '/');
  }, [missing, path, navigateToPath]);

  // Upload, new folder, rename and delete only where the caller may write;
  // the API refuses the rest anyway. A file over the largest one file
  // (the folder-mount cap) is refused before any byte moves.
  const usage = useDriveUsage(drive.driveId);
  const maxUploadBytes = usage.data?.limits.fileBytes ?? null;
  const isDrive = useMemo(() => driveFolderTest(drive.sharedWithMe), [drive.sharedWithMe]);
  const source = useMemo(
    () => ({
      ...driveExplorerSource,
      useFileSearch: useDriveFileSearch,
      capabilities: { ...driveExplorerSource.capabilities, search: true, write: canWrite, maxUploadBytes, driveAt: isDrive },
    }),
    [canWrite, maxUploadBytes, isDrive],
  );
  const open = (p: string) => navigateToPath(p.replace(/^\//, '') || '/');
  const boxPath = useBoxPaths(drive)(path);
  // People's own folders list under their names (`/Users/ana.lima` → "Ana Lima").
  // A held drive lists under its own name (`/Users/ana.lima` → "Ana Lima",
  // `/Spaces/<id>` → the space's name): its holder's listing knows it.
  const heldDrive = heldDriveOf(path);
  const holder = useDriveFolder(drive.driveId, heldDrive ? parentDrivePath(heldDrive) : PEOPLE_ROOT);
  const holderEntries = holder.data?.entries ?? [];
  const heldNames = new Map((heldDrive?.startsWith('/Users/') ? distinguishPeople(holderEntries) : holderEntries).map((e) => [e.path, e.name]));
  const here = locateInDrive(path, drive, t, heldNames);
  const HereGlyph = here.icon;
  const labelPath = (p: string) => p === PEOPLE_ROOT ? t('users') : heldNames.get(p) ?? (heldDrive === p ? t('driveLabel') : undefined);
  const location = {
    icon: <HereGlyph />,
    crumbs: [
      here.label,
      ...path
        .split('/')
        .filter(Boolean)
        .slice(here.base ? here.base.split('/').filter(Boolean).length : 0),
    ],
  };

  // The action row's start names the place: Drive at the top, else the
  // folder with who can open it.
  const leading = (
    <div className="flex min-w-0 items-center gap-1">
      {/* Self-gating: drawn only where the sidebar is hidden (always on a
          phone), so this page is never a dead end. From `md` the folder tree
          is the first column and carries it (`DriveTreeColumn`). */}
      <SidebarToggle className="md:hidden" />
      {jump}
      {path === '/' ? (
        <PlaceTitle icon={HardDrivesIcon} title={t('allFiles')} />
      ) : (
        <FolderTitle drive={drive} path={path} label={nameOfPath(path, here)} isDrive={isDrive(path)} />
      )}
    </div>
  );
  // Where sessions see the folder, then Share. A folder the caller only
  // passes through (on the way to a share) has no sharing they may see, and
  // nothing is shared while `shared_drives` is off.
  const sharingActions =
    path !== '/' && !structural && access !== 'none' ? (
      <>
        {boxPath ? <BoxPathChip path={boxPath} /> : null}
        {drive.sharedDrives ? (
          <Popover open={accessOpen} onOpenChange={setAccessOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="secondary"
                aria-label={t('shareFolder')}
                className="gap-1.5 active:scale-[0.96]"
              >
                <ShareNetworkIcon className="size-3.5 shrink-0" />
                <span className="hidden sm:inline">{t('shareFolder')}</span>
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-88 p-4">
              <FolderAccessPanel
                driveId={drive.driveId}
                path={path}
                name={nameOfPath(path, here)}
                onManage={() => {
                  setAccessOpen(false);
                  setSharing(true);
                }}
              />
            </PopoverContent>
          </Popover>
        ) : null}
      </>
    ) : undefined;

  return (
    <FileExplorerSourceProvider value={source}>
      <DriveExplorer
        leading={leading}
        trailing={(
          <>
            <Button type="button" variant="ghost" size="icon" onClick={toggleSearch} aria-label={`${ui.raw('text4230011827fe')}: ${path === '/' ? t('allFiles') : nameOfPath(path, here)}`}>
              <MagnifyingGlassIcon />
            </Button>
            {sharingActions}
          </>
        )}
        // The top of the window: on the desktop app, the title-bar band.
        // Below `md` the tree hides and the row clears the window controls.
        actionRowClassName="kx-titlebar-row"
        rootLabel={t('allFiles')}
        rootIcon={<HardDrivesIcon className="text-muted-foreground" />}
        location={location}
        pathLabel={labelPath}
        searchInToolbar
        onTeamFolderCreated={
          drive.sharedDrives
            ? (p, audience) => {
                // Specific agents: open the new Drive and pick them there.
                if (audience !== 'specific') return;
                open(p);
                setSharing(true);
              }
            : undefined
        }
        onOpenFolder={(p) =>
          router.push(
            driveUrlWithPath(
              `${window.location.origin}/workspaces/${projectId}/drive`,
              drivePathToParam(p, drive.personalFolder),
            ),
          )
        }
      />
      <DriveConflictsBar driveId={drive.driveId} onOpenFolder={open} />
      <FolderAccessDialog
        driveId={drive.driveId}
        projectId={projectId}
        path={path}
        open={sharing}
        onOpenChange={setSharing}
      />
    </FileExplorerSourceProvider>
  );
}

/**
 * The folder tree's column, from `md`. While the project sidebar is hidden it
 * is the window's first column, so its top row is the window's: the sidebar
 * opener on the web, and on the desktop app the band under the window
 * controls and the shell's toggle, Back and Forward. The row has the action
 * row's height and rule, so the two read as one toolbar. The tree scrolls
 * below it.
 */
function DriveTreeColumn({ children }: { children: ReactNode }) {
  const sidebar = useOptionalSidebar();
  // The icon rail stays on screen collapsed: it is the first column then.
  const first = !!sidebar && !sidebar.isMobile && !sidebar.rail && sidebar.state === 'collapsed';
  return (
    <div className="kx-drive-tree-column border-border hidden w-64 shrink-0 flex-col border-r md:flex">
      {first ? (
        // `px-2.5`: the opener's glyph lines up with the tree's icons.
        <div className="kx-titlebar-row kx-drive-tree-band border-border flex h-11 shrink-0 items-center border-b px-2.5">
          <SidebarToggle />
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">{children}</div>
    </div>
  );
}

const PEOPLE_ROOT = '/Users';

/** `/Users/<name>` for any path inside a person's own folder, else null. */
function personFolderOf(path: string): string | null {
  const parts = path.split('/').filter(Boolean);
  return parts.length >= 2 && `/${parts[0]}` === PEOPLE_ROOT ? `/${parts[0]}/${parts[1]}` : null;
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

type DriveGlyph = ComponentType<{ className?: string }>;

/**
 * The display name of the source location for folder titles and creation dialogs.
 */
function locateInDrive(
  path: string,
  drive: Drive,
  t: ReturnType<typeof useTranslations>,
  heldNames: ReadonlyMap<string, string>,
): { icon: DriveGlyph; label: string; base?: string } {
  const personal = drive.personalFolder;
  const person = personFolderOf(path);
  const held = heldDriveOf(path);
  const nameOf = (folder: string) => heldNames.get(folder) ?? t('driveLabel');
  if (person && person === personal) return { icon: Home, label: t('myDrive'), base: person };
  if (person) return { icon: UserIcon, label: nameOf(person), base: person };
  if (path === PEOPLE_ROOT) return { icon: UsersIcon, label: t('users'), base: path };
  if (held) return { icon: HardDriveIcon, label: nameOf(held), base: held };
  return { icon: HardDrivesIcon, label: t('allFiles') };
}

function nameOfPath(path: string, here: { label: string; base?: string }): string {
  if (here.base === path) return here.label;
  return path.split('/').filter(Boolean).pop() ?? path;
}

/**
 * Below `md` the tree column is gone: this opens the same tree in a sheet.
 * `jump` also renders inside Repo's own files store, so the tree is bound to
 * the Drive's store here, not to whichever store is nearest.
 */
function DriveJump({ drive, repo, path, store, onOpen }: {
  drive: Drive; repo?: RepoPlace; path: string; store: FilesStoreApi; onOpen: (path: string) => void;
}) {
  const t = useTranslations('drives');
  const [open, setOpen] = useState(false);
  return (
    <div className="shrink-0 md:hidden">
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button type="button" variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label={t('folderTree')}>
            <ListIcon className="size-4" />
          </Button>
        </SheetTrigger>
        <SheetContent side="left" className="w-4/5 gap-2 px-2 sm:max-w-xs">
          <SheetHeader className="px-2 pr-10">
            <SheetTitle>{t('folderTree')}</SheetTitle>
          </SheetHeader>
          {/* Opening a place, a folder or a file closes the sheet; a caret or a retry keeps it open. */}
          <div
            className="relative min-h-0 flex-1"
            onClick={(e) => { if (e.target instanceof Element && e.target.closest('[data-tree-pick]')) setOpen(false); }}
          >
            <FilesStoreProvider store={store}>
              <DriveFolderTree drive={drive} path={path} onOpen={onOpen} repo={repo} />
            </FilesStoreProvider>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

function PlaceTitle({ icon: Glyph, title, meta }: { icon: DriveGlyph; title: string; meta?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Glyph className="text-muted-foreground size-4 shrink-0" />
      <h1 className="text-foreground truncate text-sm font-medium">{title}</h1>
      {meta ? <span className="text-muted-foreground hidden min-w-0 items-center gap-1 truncate text-xs md:flex">{meta}</span> : null}
    </div>
  );
}

/** A folder's name and who can open it: Everyone, Admins only, how many people, its owner, or what Kortix derives it from (/Project: repository access). */
function FolderTitle({ drive, path, label, isDrive }: { drive: Drive; path: string; label: string; isDrive: boolean }) {
  const t = useTranslations('drives');
  const access = useFolderAccess(drive.driveId, path);
  const audience = access.data ? folderAudience(access.data.grants) : null;
  const personal = drive.personalFolder;
  const inPeople = isUnder(path, PEOPLE_ROOT);
  // Admins open a person's own folder only while an owner allows it (Security).
  const oversight = useQuery({
    queryKey: sessionOversightQueryKey(drive.accountId),
    queryFn: () => getSessionOversight(drive.accountId),
    enabled: !!personal && isUnder(path, personal),
    staleTime: 30_000,
  });
  let meta: ReactNode = null;
  if (path === PEOPLE_ROOT) return <PlaceTitle icon={UsersIcon} title={label} />;
  if (personal && isUnder(path, personal)) meta = oversight.data?.enabled ? t('folderInfo.audienceYouAndAdmins') : t('audienceOnlyYou');
  else if (audience?.mode === 'specific' && audience.named.length > 0)
    meta = t('folderInfo.audienceAgentUsers', { agent: audience.named.map((n) => n.label).join(', ') });
  else if (inPeople) meta = (
    <>
      <LockSimpleIcon className="size-3" />
      {t('folderInfo.audienceOwnerAndAdmins')}
    </>
  );
  // Nothing shared, and a grant Kortix derives covers it: /Project follows repository access, never "Admins only".
  else if (audience?.mode === 'derived') meta = t(audience.derivedReason === 'repository' ? 'followsRepository' : 'givenByKortix');
  else if (audience?.mode === 'restricted') meta = (
    <>
      <LockSimpleIcon className="size-3" />
      {t('audienceAdmins')}
    </>
  );
  const glyph = personal && path === personal ? Home : inPeople ? UserIcon : isDrive ? HardDriveIcon : FolderSimpleIcon;
  return <PlaceTitle icon={glyph} title={label} meta={meta} />;
}

/** Where sessions see this folder, copyable: the same path under /drives, or ~/Desktop for your own. */
function BoxPathChip({ path }: { path: string }) {
  const t = useTranslations('drives');
  const [copied, setCopied] = useState(false);
  return (
    <Hint label={copied ? t('folderInfo.pathCopied') : t('folderInfo.boxPathHint')}>
      <Button
        type="button"
        variant="secondary"
        className="hidden max-w-64 gap-1.5 font-mono lg:inline-flex"
        onClick={() => {
          void navigator.clipboard?.writeText(path).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        <TerminalWindowIcon className="size-3.5 shrink-0" />
        <span className="truncate">{path}</span>
      </Button>
    </Hint>
  );
}
