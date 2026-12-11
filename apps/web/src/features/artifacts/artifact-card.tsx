'use client';

import {
  PROJECT_WIDE_SPACE,
  type App,
  type Artifact,
  type ArtifactFolder,
  type ArtifactKind,
  type ManifestSpace,
} from '@kortix/sdk';
import { prefetchArtifact, useAppAccess, useArtifactMutations } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { cn, uiRoutes } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import { Label } from '@kortix/ui/label';
import Loading from '@kortix/ui/loading';
import { Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { errorToast, successToast } from '@kortix/ui/toast';
import {
  ArrowSquareOutIcon,
  DotsThreeIcon,
  DownloadSimpleIcon,
  FolderIcon,
  PencilSimpleIcon,
  PushPinIcon,
  PushPinSlashIcon,
  ShareNetworkIcon,
  StackSimpleIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import Link from 'next/link';
import { memo, useState, type ReactNode } from 'react';

import { AppIcon, AppPreview, appCan, appStatus, pruneFrames } from '@kortix/ui/apps';
import {
  ArtifactFileThumbnail,
  ArtifactFrame,
  SLIDE_STAGE,
  artifactFrameKey,
  downloadArtifactFile,
} from '@kortix/ui/artifacts';

import { KIND_ICON, type LibraryKind } from '@/features/apps/apps-library';
import { KIND_GLYPH } from '@kortix/ui/kind-glyphs';
import { useLocale, useTranslations } from '@/i18n/use-translations';

import { VISIBILITY_ICON, artifactHref, relativeTime } from './artifact-meta';
import { FolderTreeRadioItems, ROOT_FOLDER } from './artifact-folder-tree';
import { ShareArtifactDialog } from './share-artifact-dialog';

/**
 * What a card or row carries while it is dragged onto a folder (or a crumb):
 * which item, and the folder it is in now. Artifacts and Apps file into the
 * same folders; each has its own drag type, so a drop target can tell them
 * apart during dragover, before it may read the payload.
 */
const ARTIFACT_DRAG_TYPE = 'application/x-kortix-artifact';
const APP_DRAG_TYPE = 'application/x-kortix-app';
export type LibraryDrag = { type: 'artifact' | 'app'; id: string; folderId: string | null };

function startLibraryDrag(event: React.DragEvent, drag: LibraryDrag) {
  event.dataTransfer.setData(drag.type === 'app' ? APP_DRAG_TYPE : ARTIFACT_DRAG_TYPE, JSON.stringify(drag));
  event.dataTransfer.effectAllowed = 'move';
}

export function readLibraryDrag(event: React.DragEvent): LibraryDrag | null {
  for (const type of [ARTIFACT_DRAG_TYPE, APP_DRAG_TYPE]) {
    try {
      const raw = event.dataTransfer.getData(type);
      if (raw) return JSON.parse(raw) as LibraryDrag;
    } catch {
      return null;
    }
  }
  return null;
}

export const isLibraryDrag = (event: React.DragEvent) =>
  event.dataTransfer.types.includes(ARTIFACT_DRAG_TYPE) || event.dataTransfer.types.includes(APP_DRAG_TYPE);

/** The drag handlers of one card or row: none when it may not move (no right, or no folder to move to). */
function useDragSource(drag: LibraryDrag | null) {
  const [dragging, setDragging] = useState(false);
  if (!drag) return { dragging: false, props: {} };
  return {
    dragging,
    props: {
      draggable: true,
      onDragStart: (event: React.DragEvent) => {
        startLibraryDrag(event, drag);
        setDragging(true);
      },
      onDragEnd: () => setDragging(false),
    },
  };
}

/** A card is the rounded preview, then a plain line under it: the name, "Kind · Updated …", the actions. */
export const CARD = 'group relative flex flex-col gap-3';
/** The card's well: a soft fill that the item's page sits in, top-aligned and cut off at the bottom. */
export const CARD_PREVIEW =
  'bg-secondary group-hover:bg-hover group-focus-within:bg-hover relative aspect-[16/9] overflow-hidden rounded-2xl transition-colors';
/** The page inside the well. */
const CARD_SHEET = 'bg-background absolute inset-x-[11%] top-[9%] bottom-0 overflow-hidden rounded-t-lg border border-b-0';
export const CARD_FOOTER = 'flex items-start gap-2 px-1';
/** A card's ⋯: on the well's top corner, revealed by hover or focus where there is a pointer. */
export const CARD_ACTIONS =
  'absolute end-2 top-2 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-within:opacity-100 data-[state=open]:opacity-100';
/** A card's ⋯ sits on its preview: a secondary button with an outline, so it reads on any preview. */
export const CARD_ACTIONS_VARIANT = 'outline';
/** The name: a link or button whose ::after covers the whole card or row; the actions sit above it. */
const COVER =
  'truncate text-start outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring';

/**
 * One row of the list view, for an artifact, an App or a folder: the kind glyph, the name, the kind,
 * the state (who can see an artifact, whether an App is up), the last change, and the actions. The
 * column widths are fixed, so the columns line up down the list.
 */
export const LIBRARY_ROW =
  'group/row hover:bg-hover focus-within:bg-hover relative flex h-14 items-center gap-3 rounded-lg px-2 transition-colors duration-(--duration-fast)';
/** The new artifact while the server writes it, under the title it will have. */
export function CreatingCard({ title }: { title?: string }) {
  const t = useTranslations('artifacts');
  return (
    <div className={CARD} aria-busy>
      <div className={CARD_PREVIEW}>
        <div className={`${CARD_SHEET} grid place-items-center`}>
          <Loading />
        </div>
      </div>
      <div className={CARD_FOOTER}>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium">{title || t('untitledDoc')}</span>
          <span className="text-muted-foreground truncate text-xs">{t('creating')}</span>
        </span>
      </div>
    </div>
  );
}

/**
 * "[glyph] Slides · Updated 3 hours ago", then the item's own marks (who can see it, whether it is up).
 * An App leads with its own icon (its kind glyph when it has none).
 */
function ItemMeta({
  kind,
  app,
  updatedAt,
  space,
  children,
}: {
  kind: LibraryKind;
  app?: App;
  updatedAt: string;
  space?: string;
  children?: ReactNode;
}) {
  const tApps = useTranslations('appsList');
  const locale = useLocale();
  const KindGlyph = KIND_GLYPH[kind];
  return (
    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
      {app ? <AppIcon app={app} glyph={KIND_ICON[kind]} className="size-3.5 shrink-0" /> : <KindGlyph className="size-3.5" />}
      <span className="shrink-0">{tApps(`tabs.${kind}`)}</span>
      <span aria-hidden>·</span>
      <span className="truncate">
        {relativeTime(updatedAt, locale)}
        {space ? ` · ${space}` : null}
      </span>
      {children}
    </span>
  );
}

/** Who can see an artifact: its visibility glyph, named on hover and for screen readers. */
function VisibilityMark({ artifact }: { artifact: Artifact }) {
  const t = useTranslations('artifacts');
  const VisIcon = VISIBILITY_ICON[artifact.visibility];
  return (
    <Hint label={t(`visibility.${artifact.visibility}`)} side="top" sideOffset={4}>
      <span role="img" className="relative z-10 flex shrink-0" aria-label={t(`visibility.${artifact.visibility}`)}>
        <VisIcon weight="fill" className="size-3.5" aria-hidden />
      </span>
    </Hint>
  );
}

/** Whether an App is up: its status dot, named on hover and for screen readers. An external App claims nothing. */
function StatusMark({ app }: { app: App }) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  if (app.external_url) return null;
  const status = appStatus(app, tI18nComplete);
  return (
    <Hint label={status.label} side="top" sideOffset={4}>
      <span role="img" aria-label={status.label} className="relative z-10 flex size-3.5 shrink-0 items-center justify-center">
        <span aria-hidden className={cn('size-1.5 rounded-full', status.dot)} />
      </span>
    </Hint>
  );
}

/**
 * An artifact's ⋯: open it in a new tab, pin it, and for its manager rename it, share it, file it in
 * a folder, bind it to a space, or delete it. The same menu on its card and on its row.
 */
export function ArtifactMenu({
  projectId,
  artifact,
  folders,
  current,
  spaces,
  className,
  variant = 'ghost',
}: {
  projectId: string;
  artifact: Artifact;
  folders: ArtifactFolder[];
  /** The space the artifact resolves to now (`PROJECT_WIDE_SPACE`: project-wide). */
  current: string;
  /** Where "Move to space" can bind it. Empty (spaces off, or none): no submenu. */
  spaces: ManifestSpace[];
  className?: string;
  /** `secondary-outline` on a card's preview; `ghost` in a row. */
  variant?: 'ghost' | typeof CARD_ACTIONS_VARIANT;
}) {
  const t = useTranslations('artifacts');
  const mutations = useArtifactMutations(projectId);
  const [sharing, setSharing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const moveToFolder = (next: string | null) => {
    if (next === (artifact.folder_id ?? null)) return;
    const name = next ? folders.find((f) => f.folder_id === next)?.name : t('title');
    mutations.update.mutate(
      { artifactId: artifact.artifact_id, folder_id: next },
      {
        onSuccess: () => successToast(name ? t('movedToFolder', { name }) : t('moved')),
        onError: () => errorToast(t('moveFailed')),
      },
    );
  };
  // A space keeps the owning agent; Project-wide clears both, or the agent's own space would still claim it.
  const moveTo = (target: string | null) =>
    mutations.update.mutate(
      { artifactId: artifact.artifact_id, space: target, ...(target === null ? { agent: null } : {}) },
      { onSuccess: () => successToast(t('moved')), onError: () => errorToast(t('moveFailed')) },
    );
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon" variant={variant} aria-label={t('actionsFor', { name: artifact.title })} className={cn(variant === 'ghost' && 'text-muted-foreground', 'relative z-10 shrink-0', className)}>
            <DotsThreeIcon className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {/* A file opens in Kortix's viewer, not a browser tab: its row saves the file instead. */}
          {artifact.type === 'file' ? (
            <DropdownMenuItem onSelect={() => downloadArtifactFile(artifact.view_url, artifact.entry)}>
              <DownloadSimpleIcon /> {t('download')}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => window.open(artifact.view_url, '_blank', 'noopener')}>
              <ArrowSquareOutIcon /> {t('openNewTab')}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => mutations.pin.mutate({ artifactId: artifact.artifact_id, pinned: !artifact.pinned })}>
            {artifact.pinned ? <PushPinSlashIcon /> : <PushPinIcon />} {artifact.pinned ? t('unpin') : t('pin')}
          </DropdownMenuItem>
          {artifact.can_manage ? (
            <>
              {/* A doc's name is its title line: it is renamed there, or its next save undoes it. */}
              {artifact.type !== 'doc' ? (
                <DropdownMenuItem onSelect={() => setRenaming(true)}>
                  <PencilSimpleIcon /> {t('rename')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onSelect={() => setSharing(true)}>
                <ShareNetworkIcon /> {t('share')}
              </DropdownMenuItem>
              {folders.length ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <FolderIcon /> {t('moveToFolder')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-64 overflow-y-auto">
                    <FolderTreeRadioItems folders={folders} value={artifact.folder_id ?? ROOT_FOLDER} onValueChange={moveToFolder} />
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              {spaces.length ? (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <StackSimpleIcon /> {t('moveTo')}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>
                    <DropdownMenuRadioGroup
                      value={current}
                      onValueChange={(next) => {
                        if (next !== current) moveTo(next === PROJECT_WIDE_SPACE ? null : next);
                      }}
                    >
                      {spaces.map((target) => (
                        <DropdownMenuRadioItem key={target.name} value={target.name}>
                          {target.label || target.name}
                        </DropdownMenuRadioItem>
                      ))}
                      <DropdownMenuSeparator />
                      <DropdownMenuRadioItem value={PROJECT_WIDE_SPACE}>{t('projectWide')}</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>
                <XCircleIcon /> {t('delete')}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {sharing ? <ShareArtifactDialog projectId={projectId} artifact={artifact} open onOpenChange={setSharing} /> : null}
      {renaming ? <RenameArtifactDialog projectId={projectId} artifact={artifact} onClose={() => setRenaming(false)} /> : null}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t('deleteTitle', { name: artifact.title })}
        description={t('deleteHint')}
        confirmLabel={t('delete')}
        confirmVariant="destructive"
        isPending={mutations.remove.isPending}
        onConfirm={async () => {
          await mutations.remove.mutateAsync(artifact.artifact_id);
          pruneFrames(new Set(), (key) => key.startsWith(`artifact:${artifact.artifact_id}:`), true);
          setRemoving(false);
          successToast(t('deleted'));
        }}
      />
    </>
  );
}

/** Rename an artifact from its ⋯ (card or row): one field, Enter saves. */
function RenameArtifactDialog({ projectId, artifact, onClose }: { projectId: string; artifact: Artifact; onClose: () => void }) {
  const t = useTranslations('artifacts');
  const mutations = useArtifactMutations(projectId);
  const [name, setName] = useState(artifact.title);
  const pending = mutations.update.isPending;
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const next = name.trim();
    if (!next || next === artifact.title) return onClose();
    try {
      await mutations.update.mutateAsync({ artifactId: artifact.artifact_id, title: next });
      onClose();
    } catch {
      errorToast(t('renameFailed'));
    }
  };
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <ModalContent className="lg:max-w-sm">
        <ModalHeader>
          <ModalTitle>{t('rename')}</ModalTitle>
        </ModalHeader>
        <form onSubmit={submit}>
          <ModalBody>
            <Label htmlFor="artifact-rename" className="sr-only">{t('artifactName')}</Label>
            <Input
              id="artifact-rename"
              autoFocus
              required
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              disabled={pending}
            />
          </ModalBody>
          {/* No Cancel: the × closes, as in the folder dialog beside it. */}
          <ModalFooter>
            <Button type="submit" disabled={pending || !name.trim()} aria-busy={pending}>
              {pending ? <Loading className="size-4" /> : null}
              {t('save')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

/**
 * An App's ⋯: open it in a new tab (an App the viewer may open that serves a page) and, for a
 * viewer who may edit Apps, file it in a folder. Every other App action is in its detail. No menu
 * when it would hold nothing.
 */
export function AppMenu({
  projectId,
  app,
  folders,
  onMoveToFolder,
  className,
  variant = 'ghost',
}: {
  projectId: string;
  app: App;
  folders: ArtifactFolder[];
  /** Files the App (null: the root). Absent: the viewer may not edit Apps. */
  onMoveToFolder?: (folderId: string | null) => void;
  className?: string;
  /** `secondary-outline` on a card's preview; `ghost` in a row. */
  variant?: 'ghost' | typeof CARD_ACTIONS_VARIANT;
}) {
  const t = useTranslations('artifacts');
  const openable = app.viewer_can_access !== false && appCan(app, 'preview');
  const movable = !!onMoveToFolder && folders.length > 0;
  if (!openable && !movable) return <span aria-hidden className="size-7 shrink-0" />;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant={variant} aria-label={t('actionsFor', { name: app.name })} className={cn(variant === 'ghost' && 'text-muted-foreground', 'relative z-10 shrink-0', className)}>
          <DotsThreeIcon className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {openable ? (
          // `?open_app=` mints the App's access session and replaces the new tab with the App.
          <DropdownMenuItem
            onSelect={() => window.open(`${uiRoutes().project(projectId)}/apps?open_app=${encodeURIComponent(app.app_id)}`, '_blank', 'noopener')}
          >
            <ArrowSquareOutIcon /> {t('openNewTab')}
          </DropdownMenuItem>
        ) : null}
        {movable ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderIcon /> {t('moveToFolder')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-64 overflow-y-auto">
              <FolderTreeRadioItems folders={folders} value={app.folder_id ?? ROOT_FOLDER} onValueChange={onMoveToFolder!} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Memoized: a tab, a search or another card's change does not re-render it (the list keeps each artifact's identity). */
export const ArtifactCard = memo(function ArtifactCard({
  projectId,
  artifact,
  kind,
  space,
  current,
  spaces,
  folders,
}: {
  projectId: string;
  artifact: Artifact;
  kind: ArtifactKind;
  /** The space chip: only while every space is shown. */
  space?: string;
  current: string;
  spaces: ManifestSpace[];
  folders: ArtifactFolder[];
}) {
  const t = useTranslations('artifacts');
  const queryClient = useQueryClient();
  const warm = () => void prefetchArtifact(queryClient, projectId, artifact.artifact_id).catch(() => {});
  // Drag a card onto a folder (or a crumb) to file it there.
  const drag = useDragSource(
    artifact.can_manage && folders.length ? { type: 'artifact', id: artifact.artifact_id, folderId: artifact.folder_id ?? null } : null,
  );
  return (
    <div className={cn(CARD, 'transition-opacity', drag.dragging && 'opacity-40')} data-kind={kind} {...drag.props}>
      <div className={CARD_PREVIEW}>
        <div className={CARD_SHEET}>
        {!artifact.view_url ? null : artifact.type === 'file' ? (
          // A deck, a sheet, a PDF: the Files viewer's own picture of it, read once the card is near.
          <ArtifactFileThumbnail
            viewUrl={artifact.view_url}
            entry={artifact.entry}
            revision={artifact.updated_at}
            className="absolute inset-0"
          />
        ) : (
          // The frame lives in the project's frame pool: a tab switch remounts the card, not the page.
          <ArtifactFrame
            frameKey={artifactFrameKey(artifact)}
            preview
            src={artifact.view_url}
            title={artifact.title}
            // A deck is laid out for 1920 × 1080: the card shows its first slide whole.
            stage={kind === 'slides' ? SLIDE_STAGE : undefined}
            className="pointer-events-none absolute top-0 left-0 h-[400%] w-[400%] origin-top-left scale-25 border-0"
          />
        )}
        </div>
        <ArtifactMenu projectId={projectId} artifact={artifact} folders={folders} current={current} spaces={spaces} className={CARD_ACTIONS} variant={CARD_ACTIONS_VARIANT} />
      </div>
      <div className={CARD_FOOTER}>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <Link
            href={artifactHref(projectId, artifact.artifact_id)}
            // The card drags, not the link's URL.
            draggable={false}
            className={cn(COVER, 'text-sm after:rounded-2xl')}
            // Warm the viewer's reads before the click lands.
            onPointerEnter={warm}
            onFocus={warm}
          >
            {artifact.title}
          </Link>
          <ItemMeta kind={kind} updatedAt={artifact.updated_at} space={space}>
            {artifact.pinned ? <PushPinIcon weight="fill" className="size-3.5 shrink-0" aria-label={t('pinned')} /> : null}
          </ItemMeta>
        </span>
        {artifact.visibility === 'public' ? (
          <span className="text-muted-foreground mt-0.5 flex">
            <VisibilityMark artifact={artifact} />
          </span>
        ) : null}
      </div>
    </div>
  );
});

/**
 * An App as a card: its live preview, its name, "App · Updated …" and whether it is up. The card
 * opens the App's detail (`onOpen`). `shown` is the App whose preview the card frames
 * (`cardPreviewApp`): the App itself, or the first tab of one that hides its own; null shows the
 * App glyph.
 */
export const AppArtifactCard = memo(function AppArtifactCard({
  projectId,
  app,
  shown,
  space,
  folders,
  onOpen,
  onMoveToFolder,
}: {
  projectId: string;
  app: App;
  shown: App | null;
  /** The space chip: only while every space is shown. */
  space?: string;
  folders: ArtifactFolder[];
  onOpen: (appId: string) => void;
  /** Absent: the viewer may not edit Apps, so the App neither drags nor shows Move to folder. */
  onMoveToFolder?: (app: App, folderId: string | null) => void;
}) {
  // A session only for an App the viewer may open and that offers a preview.
  const canAccess = shown?.viewer_can_access !== false;
  const access = useAppAccess(projectId, shown?.app_id ?? app.app_id, {
    policy: false,
    session: canAccess && !!shown && appCan(shown, 'preview'),
  });
  const drag = useDragSource(onMoveToFolder && folders.length ? { type: 'app', id: app.app_id, folderId: app.folder_id ?? null } : null);
  const AppGlyph = KIND_ICON.app;
  return (
    <div className={cn(CARD, 'transition-opacity', drag.dragging && 'opacity-40')} data-kind="app" {...drag.props}>
      <div className={CARD_PREVIEW}>
        <div className={CARD_SHEET}>
        {shown ? (
          <AppPreview
            key={shown.active_deployment_id ?? shown.app_id}
            app={shown}
            url={access.session.data?.url ?? null}
            accessError={!canAccess || access.session.isError}
            interactive={false}
            className="absolute inset-0 aspect-auto size-full"
          />
        ) : (
          <div className="bg-muted/20 text-muted-foreground absolute inset-0 grid place-items-center">
            <AppIcon app={app} glyph={AppGlyph} className="size-8" />
          </div>
        )}
        </div>
        <AppMenu
          projectId={projectId}
          app={app}
          folders={folders}
          onMoveToFolder={onMoveToFolder ? (folderId) => onMoveToFolder(app, folderId) : undefined}
          className={CARD_ACTIONS}
          variant={CARD_ACTIONS_VARIANT}
        />
      </div>
      <div className={CARD_FOOTER}>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <button
            type="button"
            onClick={() => onOpen(app.app_id)}
            className={cn(COVER, 'text-sm after:rounded-2xl')}
          >
            {app.name}
          </button>
          <ItemMeta kind="app" app={app} updatedAt={app.updated_at} space={space}>
            {app.external_url ? null : <span aria-hidden>·</span>}
            <StatusMark app={app} />
          </ItemMeta>
        </span>
      </div>
    </div>
  );
});

/** The list row's trailing facts: the last change, then the item's state mark. */
function RowCells({ state, updatedAt }: { state?: ReactNode; updatedAt: string }) {
  const t = useTranslations('artifacts');
  const locale = useLocale();
  return (
    <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap tabular-nums">
      <span className="hidden sm:inline">{t('updated', { time: relativeTime(updatedAt, locale) })}</span>
      {state}
    </span>
  );
}

/** The leading slot: the item's full-colour kind glyph, or an App's own icon. */
function KindSlot({ kind, app }: { kind: LibraryKind; app?: App }) {
  const Glyph = KIND_GLYPH[kind];
  return (
    <span className="flex size-8 shrink-0 items-center justify-center">
      {app ? <AppIcon app={app} glyph={KIND_ICON[kind]} /> : <Glyph className="size-6" />}
    </span>
  );
}

export const ArtifactRow = memo(function ArtifactRow({
  projectId,
  artifact,
  kind,
  current,
  spaces,
  folders,
}: {
  projectId: string;
  artifact: Artifact;
  kind: ArtifactKind;
  current: string;
  spaces: ManifestSpace[];
  folders: ArtifactFolder[];
}) {
  const t = useTranslations('artifacts');
  const VisIcon = VISIBILITY_ICON[artifact.visibility];
  const drag = useDragSource(
    artifact.can_manage && folders.length ? { type: 'artifact', id: artifact.artifact_id, folderId: artifact.folder_id ?? null } : null,
  );
  return (
    <li className={cn(LIBRARY_ROW, drag.dragging && 'opacity-40')} data-kind={kind} {...drag.props}>
      <KindSlot kind={kind} />
      <Link href={artifactHref(projectId, artifact.artifact_id)} draggable={false} className={cn(COVER, 'min-w-0 flex-1 text-sm after:rounded-lg')}>
        {artifact.title}
      </Link>
      <RowCells
        updatedAt={artifact.updated_at}
        state={artifact.visibility === 'public' ? <VisIcon className="size-4 shrink-0" aria-label={t('visibility.public')} /> : null}
      />
      <ArtifactMenu projectId={projectId} artifact={artifact} folders={folders} current={current} spaces={spaces} />
    </li>
  );
});

export const AppRow = memo(function AppRow({
  projectId,
  app,
  folders,
  onOpen,
  onMoveToFolder,
}: {
  projectId: string;
  app: App;
  folders: ArtifactFolder[];
  onOpen: (appId: string) => void;
  onMoveToFolder?: (app: App, folderId: string | null) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const status = appStatus(app, tI18nComplete);
  const drag = useDragSource(onMoveToFolder && folders.length ? { type: 'app', id: app.app_id, folderId: app.folder_id ?? null } : null);
  return (
    <li className={cn(LIBRARY_ROW, drag.dragging && 'opacity-40')} data-kind="app" {...drag.props}>
      <KindSlot kind="app" app={app} />
      <button
        type="button"
        onClick={() => onOpen(app.app_id)}
        className={cn(COVER, 'min-w-0 flex-1 text-sm after:rounded-lg')}
      >
        {app.name}
      </button>
      <RowCells
        updatedAt={app.updated_at}
        state={app.external_url ? null : <span role="img" aria-label={status.label} className={cn('size-1.5 shrink-0 rounded-full', status.dot)} />}
      />
      <AppMenu
        projectId={projectId}
        app={app}
        folders={folders}
        onMoveToFolder={onMoveToFolder ? (folderId) => onMoveToFolder(app, folderId) : undefined}
      />
    </li>
  );
});
