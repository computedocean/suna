/**
 * ArtifactsPage (`/projects/[id]/artifacts`) — the project's Library, web's
 * `/apps`: the docs, decks, sheets and pages agents and people shared, and the
 * project's Apps, in one list.
 *
 * Layout (the Files page's): `PageHeader` with the hamburger, one row per item
 * (a small preview of its page · title · how long ago it changed; the preview
 * rules are in `library-thumbnail.tsx`), and at the bottom a
 * pill that names the kind shown (All · Docs · Slides · Sheets · Pages · Apps)
 * and opens the platform's own dropdown (`NativeSelect`: a SwiftUI menu on
 * iOS, a Material menu on Android). Show (All · Yours · Shared with you ·
 * Pinned) is the header's ··· dropdown. On iOS the pill sits in
 * `BottomSearchBar` beside the search circle; on Android in `PinnedBar`, with
 * the search field under the header.
 * Search is server-side for artifacts (`q`, debounced 250 ms: the list returns
 * at most 100 rows) and by name and slug for Apps.
 *
 * Folders (web's library folders hold every kind): with no search and Show
 * All, the folders of the open level list first, then its items (the root
 * lists only unfiled ones). A folder tap opens it: the header shows its name
 * and a back chevron, and Android's back goes up one level. A search or a
 * Show filter lists across every folder at the root, inside the open folder
 * within it. Creating and editing folders stays on web. Apps list only under
 * Show All: Yours, Shared and Pinned are artifact scopes.
 *
 * An artifact tap opens the viewer sheet over this page (`ArtifactViewerSheet`);
 * a long press opens the actions sheet, whose Ask AI opens project home with
 * the artifact attached (`onNewChat`). An App tap opens it in the in-app
 * browser through a short-lived access session (`openApp`, as on the Apps
 * page). A project whose platform stores no Drive lists its Apps only.
 */

import * as React from 'react';
import { BackHandler, Platform, View, type ListViewToken } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useIsFocused } from 'expo-router';
import { type App, type Artifact, type ArtifactListScope, createAppAccessSession, listApps } from '@kortix/sdk';
import { useArtifactFolders, useArtifacts, useFeatureFlag } from '@kortix/sdk/react';

import { ArtifactActionsSheet, type ArtifactActionsSheetRef } from '@/components/artifacts/ArtifactActionsSheet';
import { ArtifactFolderGlyph, folderChildren } from '@/components/artifacts/artifact-folders';
import { AppThumbnail, ArtifactThumbnail } from '@/components/artifacts/library-thumbnail';
import { PageContent } from '@/components/kortix/page-content';
import { PageHeader } from '@/components/kortix/page-header';
import { PageList } from '@/components/kortix/page-list';
import { SearchListHeader } from '@/components/kortix/search-list-header';
import { BottomSearchBar, useBottomSearchInset, usesBottomSearch } from '@/components/kortix/bottom-search-bar';
import { GlassButtons, LIQUID_GLASS_AVAILABLE } from '@/components/kortix/liquid-glass';
import { PinnedBar, usePinnedBarInset } from '@/components/kortix/pinned-bar';
import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { NativeSelect, type NativeSelectOption } from '@/components/kortix/native-select';
import { SettingsGroup, SettingsGroupItem, SettingsRow } from '@/components/kortix/settings-list';
import { useToast } from '@/components/kortix/toast-provider';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import {
  ARTIFACT_SCOPES,
  LIBRARY_KINDS,
  artifactKind,
  artifactMatchesKind,
  artifactsEmptyState,
  type LibraryKind,
} from '@/lib/artifacts/artifacts';
import { haptics } from '@/lib/haptics';
import {
  AppWindowIcon,
  BooksIcon,
  BrowserIcon,
  HashIcon,
  CaretDownIcon,
  DotsThreeIcon,
  FilePdfIcon,
  FileTextIcon,
  PresentationChartIcon,
  TableIcon,
  XIcon,
} from '@/lib/icons';
import { createPreviewSlots } from '@/lib/projects/app-preview';
import { AppAccessDeniedError, appStatus, openApp } from '@/lib/projects/apps';
import { projectKeys } from '@/lib/projects/hooks';
import { formatRelativeTime } from '@/lib/ui/format';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';
import { filterByQuery } from '@/lib/ui/search-filter';
import { openLink } from '@/lib/utils/open-link';
import { useDebouncedValue } from '@/lib/ui/use-debounced-value';
import { THEME } from '@/lib/utils/theme';
import { useTone } from '@/lib/utils/tone';
import { useArtifactChatStore } from '@/stores/artifact-chat-store';
import { useArtifactViewerStore } from '@/stores/artifact-viewer-store';

const SEARCH_DEBOUNCE_MS = 250;
const BAR_CONTROL_HEIGHT = 40;
/** A row is on screen once a tenth of it shows for 250 ms: a fling loads no preview. */
const VIEWABILITY = { itemVisiblePercentThreshold: 10, minimumViewTime: 250 };

type IconType = typeof FileTextIcon;

/** The glyph of each Library kind, in the filter sheet and on the pill. */
const KIND_ICONS: Record<LibraryKind, IconType> = {
  all: BooksIcon,
  doc: FileTextIcon,
  slides: PresentationChartIcon,
  sheet: TableIcon,
  page: BrowserIcon,
  canvas: HashIcon,
  app: AppWindowIcon,
};

/** The SF Symbol of each Library kind, in the iOS dropdown. */
const KIND_SYMBOLS = {
  all: 'books.vertical',
  doc: 'doc.text',
  slides: 'rectangle.on.rectangle',
  sheet: 'tablecells',
  page: 'globe',
  canvas: 'square.on.square',
  app: 'macwindow',
} as const satisfies Record<LibraryKind, string>;

/** The glyph of one artifact row: its own kind, a PDF its own glyph. */
function artifactIcon(artifact: Artifact): IconType {
  const kind = artifactKind(artifact);
  return kind === 'pdf' ? FilePdfIcon : KIND_ICONS[kind];
}

/** One row of the Library: an artifact or an App. */
type LibraryItem = { type: 'artifact'; artifact: Artifact } | { type: 'app'; app: App };

const itemKey = (item: LibraryItem) => (item.type === 'app' ? `app:${item.app.app_id}` : item.artifact.artifact_id);
const itemUpdatedAt = (item: LibraryItem) => (item.type === 'app' ? item.app.updated_at : item.artifact.updated_at);

interface ArtifactsPageProps {
  projectId: string;
  onOpenDrawer?: () => void;
  /** Opens project home (the drawer's New session); Ask AI attaches the artifact first. */
  onNewChat: () => void;
}

export function ArtifactsPage({ projectId, onOpenDrawer, onNewChat }: ArtifactsPageProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const background = THEME[useTone()].background;
  const actionsRef = React.useRef<ArtifactActionsSheetRef>(null);
  const bottomSearch = usesBottomSearch();
  const bottomSearchInset = useBottomSearchInset();
  const pinnedBarInset = usePinnedBarInset(BAR_CONTROL_HEIGHT);

  const [query, setQuery] = React.useState('');
  const [kind, setKind] = React.useState<LibraryKind>('all');
  const [scope, setScope] = React.useState<ArtifactListScope>('all');
  const debouncedQuery = useDebouncedValue(query.trim(), SEARCH_DEBOUNCE_MS);

  // Fails closed while the project row loads: no request before the answer.
  const availability = useFeatureFlag(projectId, 'artifacts');
  const available = availability.enabled;
  // Canvases exist only where the `canvas` flag is on: no Canvases filter otherwise.
  const canvasOn = useFeatureFlag(projectId, 'canvas').enabled === true;
  const folders = useArtifactFolders(available ? projectId : null);
  const allFolders = folders.data ?? [];
  const [folderId, setFolderId] = React.useState<string | null>(null);
  const currentFolder = folderId ? allFolders.find((folder) => folder.folder_id === folderId) : undefined;
  // The open folder was deleted (or moved out of reach): back to the root.
  React.useEffect(() => {
    if (folderId && folders.isSuccess && !currentFolder) setFolderId(null);
  }, [currentFolder, folderId, folders.isSuccess]);
  // Browsing (no search, Show All) lists one level; a filter lists across folders.
  const browsing = !debouncedQuery && scope === 'all';

  const wantsArtifacts = available && kind !== 'app';
  const artifacts = useArtifacts(wantsArtifacts ? projectId : null, {
    scope,
    ...(debouncedQuery ? { q: debouncedQuery } : {}),
    ...(folderId ? { folder_id: folderId } : browsing ? { folder_id: 'root' } : {}),
  });
  // Apps are no artifact scope: they list under Show All only.
  const wantsApps = scope === 'all' && (kind === 'all' || kind === 'app');
  const apps = useQuery({
    queryKey: projectKeys.apps(projectId),
    queryFn: () => listApps(projectId),
    enabled: !!projectId && wantsApps,
    staleTime: 10_000,
  });

  const items = React.useMemo<LibraryItem[]>(() => {
    const artifactRows: LibraryItem[] = wantsArtifacts
      ? (artifacts.data ?? [])
          .filter((artifact) => artifactMatchesKind(artifact, kind))
          .map((artifact) => ({ type: 'artifact', artifact }))
      : [];
    const appRows: LibraryItem[] = wantsApps
      ? filterByQuery(
          (apps.data ?? []).filter((app) =>
            folderId ? app.folder_id === folderId : debouncedQuery || !available ? true : !app.folder_id,
          ),
          debouncedQuery,
          (app) => [app.name, app.slug],
        ).map((app) => ({ type: 'app', app }))
      : [];
    return [...artifactRows, ...appRows].sort((a, b) => itemUpdatedAt(b).localeCompare(itemUpdatedAt(a)));
  }, [apps.data, artifacts.data, available, debouncedQuery, folderId, kind, wantsApps, wantsArtifacts]);
  const childFolders = browsing && available ? folderChildren(allFolders, folderId) : [];

  const openFolder = React.useCallback((id: string) => {
    haptics.tap();
    setFolderId(id);
  }, []);
  const goUp = React.useCallback(() => {
    haptics.tap();
    setFolderId(currentFolder?.parent_folder_id ?? null);
  }, [currentFolder]);
  // Android back inside a folder goes up one level, before the project stack's handler.
  React.useEffect(() => {
    if (Platform.OS !== 'android' || !folderId) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      goUp();
      return true;
    });
    return () => subscription.remove();
  }, [folderId, goUp]);

  const openArtifact = React.useCallback(
    (artifact: Artifact) => {
      haptics.tap();
      useArtifactViewerStore.getState().open({ projectId, artifactId: artifact.artifact_id, title: artifact.title });
    },
    [projectId],
  );
  // Two hops (access session, then the browser): the row shows a spinner
  // meanwhile, and a second tap on it opens nothing.
  const [openingApps, setOpeningApps] = React.useState<ReadonlySet<string>>(() => new Set());
  const openingRef = React.useRef(new Set<string>());
  const openOneApp = React.useCallback(
    (app: App) => {
      if (openingRef.current.has(app.app_id)) return;
      haptics.tap();
      openingRef.current.add(app.app_id);
      setOpeningApps(new Set(openingRef.current));
      void openApp(app, { createSession: () => createAppAccessSession(projectId, app.app_id), openLink })
        .catch((openError: unknown) => {
          toast.error(
            openError instanceof AppAccessDeniedError || openError instanceof Error
              ? openError.message
              : t('library.openAppError'),
          );
        })
        .finally(() => {
          openingRef.current.delete(app.app_id);
          setOpeningApps(new Set(openingRef.current));
        });
    },
    [projectId, t, toast],
  );
  const openActions = React.useCallback((artifact: Artifact) => actionsRef.current?.present(artifact), []);
  const askAi = React.useCallback(
    (artifact: Artifact) => {
      useArtifactChatStore.getState().attach(projectId, artifact);
      onNewChat();
    },
    [onNewChat, projectId],
  );

  const isPending =
    availability.isLoading || (wantsArtifacts && artifacts.isPending) || (wantsApps && apps.isPending);
  const isFetching = (wantsArtifacts && artifacts.isFetching) || (wantsApps && apps.isFetching);
  const failed = (wantsArtifacts && artifacts.isError) || (wantsApps && apps.isError);
  const refetch = React.useCallback(async () => {
    await Promise.all([wantsArtifacts ? artifacts.refetch() : null, wantsApps ? apps.refetch() : null]);
  }, [apps, artifacts, wantsApps, wantsArtifacts]);

  // Previews run only for rows on screen, while this page is in front.
  const focused = useIsFocused();
  const [slots] = React.useState(createPreviewSlots);
  const [visible, setVisible] = React.useState<ReadonlySet<string>>(() => new Set());
  // FlatList refuses a changed `onViewableItemsChanged`: keep one function.
  const onViewableItemsChanged = React.useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    setVisible(new Set(viewableItems.map((item) => item.key)));
  }).current;
  // A preview that drew nothing keeps its glyph until a pull to refresh.
  const [failedPreviews, setFailedPreviews] = React.useState<ReadonlySet<string>>(() => new Set());
  const failPreview = React.useCallback((key: string) => {
    setFailedPreviews((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  }, []);
  const refresh = React.useCallback(() => {
    setFailedPreviews(new Set());
    return refetch();
  }, [refetch]);

  // One source failed while the list still shows rows (the other source, or
  // the last good read): one toast per failure streak, not one per 10 s poll.
  const artifactsFailed = wantsArtifacts && artifacts.isError;
  const appsFailed = wantsApps && apps.isError;
  // Child folders are content too: they stay on screen while a source loads or fails.
  const hasRows = items.length > 0 || childFolders.length > 0;
  // One latch for both sources: the toast says the same for either.
  const anySourceFailed = artifactsFailed || appsFailed;
  const toastedFailure = React.useRef(false);
  React.useEffect(() => {
    if (!anySourceFailed) {
      toastedFailure.current = false;
    } else if (focused && hasRows && !toastedFailure.current) {
      toastedFailure.current = true;
      toast.error(t('library.loadError'));
    }
  }, [anySourceFailed, focused, hasRows, t, toast]);

  const empty = artifactsEmptyState({ query: debouncedQuery, scope });
  // Child folders are content: an empty level still lists them (PageList
  // swaps its header for the empty line).
  const emptyLabel =
    items.length > 0 || childFolders.length > 0 || isPending || isFetching
      ? null
      : empty === 'no-match'
        ? t('library.emptyFiltered')
        : empty === 'scope-empty' || kind !== 'all'
          ? t('artifacts.scopeEmpty')
          : folderId
            ? t('artifacts.emptyFolder')
            : t('library.empty');

  // A project with no Drive has Apps only: All and Apps.
  const kindOptions: NativeSelectOption<LibraryKind>[] = LIBRARY_KINDS.filter(
    (value) => (available || value === 'all' || value === 'app') && (value !== 'canvas' || canvasOn),
  ).map((value) => ({ value, label: t(`library.kind.${value}`), systemImage: KIND_SYMBOLS[value] }));
  const chooseKind = (value: LibraryKind) => {
    haptics.selection();
    setKind(value);
    // Yours, Shared and Pinned are artifact scopes: Apps list under All only.
    if (value === 'app') setScope('all');
  };
  const kindLabel = t(`library.kind.${kind}`);
  const kindSelect = (
    <NativeSelect
      value={kind}
      options={kindOptions}
      onChange={chooseKind}
      accessibilityLabel={`${t('library.kindSection')}, ${kindLabel}`}
      ios={{ kind: 'label', title: kindLabel, systemImage: KIND_SYMBOLS[kind] }}
      renderTrigger={(open) => (
        <GlassButtons>
          <Button
            variant={LIQUID_GLASS_AVAILABLE ? 'ghost' : 'secondary'}
            // `lg` beside the bottom search's 44pt circle; 40pt alone.
            size={bottomSearch ? 'lg' : 'default'}
            className="shrink rounded-full"
            onPress={() => {
              haptics.tap();
              open();
            }}
            accessibilityLabel={`${t('library.kindSection')}, ${kindLabel}`}>
            <Icon as={KIND_ICONS[kind]} size={16} className="text-foreground" />
            <Text numberOfLines={1}>{kindLabel}</Text>
            <Icon as={CaretDownIcon} size={12} className="text-muted-foreground" />
          </Button>
        </GlassButtons>
      )}
    />
  );

  // Show: the header's ···. Only where there are artifacts to scope.
  const scopeSelect =
    available && kind !== 'app' ? (
      <NativeSelect
        value={scope}
        options={ARTIFACT_SCOPES.map((value) => ({ value, label: t(`artifacts.scope.${value}`) }))}
        onChange={(value) => {
          haptics.selection();
          setScope(value);
        }}
        accessibilityLabel={`${t('library.showSection')}, ${t(`artifacts.scope.${scope}`)}`}
        ios={{ kind: 'icon', systemImage: 'ellipsis' }}
        renderTrigger={(open) => (
          <Button
            variant="ghost"
            size={HEADER_BUTTON_SIZE}
            className="rounded-full"
            onPress={() => {
              haptics.tap();
              open();
            }}
            accessibilityLabel={`${t('library.showSection')}, ${t(`artifacts.scope.${scope}`)}`}
            hitSlop={{ top: 10, bottom: 10 }}>
            <Icon as={DotsThreeIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
          </Button>
        )}
      />
    ) : null;

  // Show and Kind narrow the list: say so on screen (the Kind pill hides
  // while the iOS search field holds text). Tap = back to everything, the
  // Sessions page's filter chip.
  const filterSummary = [
    scope !== 'all' ? t(`artifacts.scope.${scope}`) : null,
    // The Kind pill says its own value while it shows.
    kind !== 'all' && bottomSearch && query.length > 0 ? kindLabel : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const resetFilters = () => {
    haptics.selection();
    setScope('all');
    setKind('all');
  };

  return (
    <View style={{ flex: 1, backgroundColor: background }}>
      <PageHeader
        title={currentFolder?.name ?? t('library.title')}
        onOpenDrawer={onOpenDrawer}
        onBack={folderId ? goUp : undefined}
        rightActions={scopeSelect}
      />

      <PageContent>
        {bottomSearch ? null : (
          <SearchListHeader
            value={query}
            onChangeText={setQuery}
            placeholder={t('library.search')}
            inputProps={{ accessibilityLabel: t('library.search'), returnKeyType: 'search' }}
          />
        )}
        {filterSummary ? (
          <View className="flex-row px-4 pb-2">
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full"
              onPress={resetFilters}
              accessibilityLabel={filterSummary}
              accessibilityHint={t('library.clearFilter', { defaultValue: 'Shows everything again' })}>
              <Text maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm}>{filterSummary}</Text>
              <Icon as={XIcon} size={14} className="text-muted-foreground" />
            </Button>
          </View>
        ) : null}

        <PageList<LibraryItem>
          // `isPending`, not `isLoading`: offline, a paused first read is not an empty list.
          isLoading={isPending && !hasRows}
          errorMessage={failed && !hasRows ? t('library.loadError') : null}
          onRetry={() => void refetch()}
          onRefresh={refresh}
          emptyLabel={emptyLabel}
          header={
            childFolders.length ? (
              <View className="px-4 pt-1 pb-4">
                <SettingsGroup>
                  {childFolders.map((folder) => (
                    <SettingsRow
                      key={folder.folder_id}
                      leading={<ArtifactFolderGlyph folder={folder} />}
                      label={folder.name}
                      onPress={() => openFolder(folder.folder_id)}
                    />
                  ))}
                </SettingsGroup>
              </View>
            ) : (
              <View className="h-1" />
            )
          }
          bottomInset={bottomSearch ? bottomSearchInset : pinnedBarInset}
          data={items}
          keyExtractor={itemKey}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={VIEWABILITY}
          renderItem={(item, index) => (
            <View className="px-4">
              <SettingsGroupItem index={index} count={items.length}>
                {item.type === 'app' ? (
                  <LibraryAppRow
                    app={item.app}
                    opening={openingApps.has(item.app.app_id)}
                    onOpen={openOneApp}
                    accessibilityLabel={`${item.app.name}, ${t('library.kind.app')}`}
                    leading={
                      <AppThumbnail
                        app={item.app}
                        projectId={projectId}
                        icon={AppWindowIcon}
                        live={focused && visible.has(itemKey(item))}
                        failed={failedPreviews}
                        slots={slots}
                        onFail={failPreview}
                      />
                    }
                  />
                ) : (
                  <SettingsRow
                    leading={
                      <ArtifactThumbnail
                        artifact={item.artifact}
                        icon={artifactIcon(item.artifact)}
                        live={focused && visible.has(itemKey(item))}
                        failed={failedPreviews}
                        slots={slots}
                        onFail={failPreview}
                      />
                    }
                    label={item.artifact.title}
                    value={formatRelativeTime(item.artifact.updated_at)}
                    onPress={() => openArtifact(item.artifact)}
                    onLongPress={() => openActions(item.artifact)}
                    longPressLabel={t('artifacts.more')}
                    accessibilityLabel={`${item.artifact.title}, ${t(`artifacts.type.${item.artifact.type}`)}`}
                  />
                )}
              </SettingsGroupItem>
            </View>
          )}
        />
      </PageContent>

      {/* The filter pill, bottom left. iOS: in the bottom search bar, beside
          the search circle. Android: alone in the pinned bar. */}
      {bottomSearch ? (
        <BottomSearchBar
          value={query}
          onChangeText={setQuery}
          placeholder={t('library.search')}
          searchLabel={t('library.search')}
          trailing={kindSelect}
          background={background}
        />
      ) : (
        <PinnedBar controlHeight={BAR_CONTROL_HEIGHT} background={background} className="px-4">
          {kindSelect}
        </PinnedBar>
      )}

      <ArtifactActionsSheet ref={actionsRef} projectId={projectId} onAskAi={askAi} />
    </View>
  );
}

/**
 * One App row of the Library, the Apps page's row rules: an App the viewer may
 * not open reads "No access" and ignores taps; one that is not running says
 * so (Not deployed, Suspended) instead of its age. It opens in a browser
 * (arrow, not chevron); while it opens, the spinner replaces the arrow.
 */
function LibraryAppRow({
  app,
  leading,
  opening,
  onOpen,
  accessibilityLabel,
}: {
  app: App;
  leading: React.ReactNode;
  opening: boolean;
  onOpen: (app: App) => void;
  accessibilityLabel: string;
}) {
  const denied = app.viewer_can_access === false;
  const status = appStatus(app);
  const value = denied
    ? 'No access'
    : status === 'Running' || app.external_url
      ? formatRelativeTime(app.updated_at)
      : status;
  return (
    <SettingsRow
      leading={leading}
      label={app.name}
      value={value}
      disabled={denied}
      external={!denied}
      right={opening ? <KortixLoader size="small" /> : undefined}
      onPress={() => onOpen(app)}
      accessibilityLabel={`${accessibilityLabel}, ${value}`}
    />
  );
}
