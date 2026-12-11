'use client';

import { readArtifactFile, type ArtifactVersion } from '@kortix/sdk';
import { useArtifact, useArtifactMutations, useArtifactVersions, useArtifacts, useFeatureFlag } from '@kortix/sdk/react';
import { cn, useIsMobile } from '@kortix/ui';
import { pruneFrames, reloadFrame, requestFrameFullscreen, SESSION_BAR_CLASS } from '@kortix/ui/apps';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
} from '@kortix/ui/breadcrumb';
import { Button } from '@kortix/ui/button';
import { useOptionalSessionPanel } from '@kortix/ui/session-panel';
import { ButtonGroup } from '@kortix/ui/button-group';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import { ErrorState } from '@kortix/ui/error-state';
import Hint from '@kortix/ui/hint';
import { KIND_GLYPH } from '@kortix/ui/kind-glyphs';
import Loading from '@kortix/ui/loading';
import {
  SessionParticipantStack,
  participantLabel,
} from '@kortix/ui/session/participants/session-participants';
import { useOptionalSidebar } from '@kortix/ui/sidebar';
import { Skeleton } from '@kortix/ui/skeleton';
import { SplitSheet, SplitSheetMain } from '@kortix/ui/split-sheet';
import { dismissToast, errorToast, progressToast, successToast } from '@kortix/ui/toast';
import { PROJECT_PAGE_HEADER_CLASS, SidebarToggle } from '@kortix/ui/workspace';
import {
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  AppWindowIcon,
  ArrowSquareOutIcon,
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  CaretRightIcon,
  ChatCircleIcon,
  ClockCounterClockwiseIcon,
  CornersOutIcon,
  DotsThreeIcon,
  DownloadSimpleIcon,
  FileHtmlIcon,
  FileImageIcon,
  FilePdfIcon,
  FilePptIcon,
  FileZipIcon,
  FolderOpenIcon,
  PencilSimpleIcon,
  PencilSimpleLineIcon,
  PushPinIcon,
  PushPinSlashIcon,
  ShareNetworkIcon,
  SparkleIcon,
  XCircleIcon,
  XIcon,
} from '@phosphor-icons/react';
import { DetailSidebarToggle } from '@kortix/ui/file-viewer';
import { useKortixComputerStore } from '@kortix/ui/internal/stores/kortix-computer-store';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { artifactKind } from '../apps/apps-library';
import { useKindFavicon } from './use-kind-favicon';

import { drivePathToParam } from '@kortix/ui/files';
import { useLocale, useTranslations } from '@/i18n/use-translations';

import { ArtifactFolderPath } from './artifact-folder-tree';
import {
  ArtifactFileView,
  ArtifactFrame,
  SLIDE_STAGE,
  artifactDownloads,
  artifactFrameKey,
  downloadArtifactFile,
  downloadArtifactZip,
  offersZip,
  printArtifact,
  type ArtifactDownloadFormat,
} from '@kortix/ui/artifacts';
import { VISIBILITY_ICON, libraryHref, relativeTime } from './artifact-meta';
import { AskAgentSheet, type AskRequest } from './ask-agent-sheet';
import { DocEditor, type DocSaveStatus } from './doc-editor';
import { SHEET_ENTRY, SheetEditor, type SheetAskRequest } from './sheet/sheet-editor';
import { CanvasEditor } from './canvas/canvas-editor';
import { DeckEditor } from './deck/deck-editor';
import { DECK_EXPORT_FORMATS, type DeckExportApi, type DeckExportFormat } from './deck/deck-export-formats';
import { hasActiveContent } from './deck/deck-sanitize';
import { isKortixDeck } from './deck/deck-template';
import { settleSaves } from './doc-autosave';
import { DOWNLOAD_FORMAT_ICON } from './download-format';
import { ShareArtifactDialog } from './share-artifact-dialog';
import { rootRem, useElementWidth } from './use-element-width';

/** An icon-only button (a narrow header) names itself in a hint; a labelled one needs none. */
/** A small status mark beside the title (visibility, pinned): focusable for its hint. */
const HEADER_MARK =
  'text-muted-foreground focus-visible:ring-ring flex shrink-0 rounded-md outline-none focus-visible:ring-2';

/** The glyph of each download row: the file type it saves. */
/** One row of the Download menu: a file as it is, a doc printed as PDF, or every file zipped. */
type DownloadChoice =
  | { kind: 'file'; path: string; format: ArtifactDownloadFormat }
  | { kind: 'print' }
  | { kind: 'zip' }
  | { kind: 'deck'; format: DeckExportFormat };

/** The glyph of each deck download row. */
const DECK_EXPORT_ICON: Record<DeckExportFormat | 'htmlZip', typeof FilePdfIcon> = {
  pptx: FilePptIcon,
  pdf: FilePdfIcon,
  pdfNotes: FilePdfIcon,
  png: FileImageIcon,
  html: FileHtmlIcon,
  htmlZip: FileZipIcon,
};

/** Saves closer than this show as one row of the history: an editing burst. */
const BURST_MS = 5 * 60_000;

type HistoryRow = ArtifactVersion & { saves: number };

/** History rows by calendar day, newest first: "Today", "Yesterday", then the date. */
function historyDays(
  rows: HistoryRow[],
  locale: string,
): Array<{ day: string; rows: HistoryRow[] }> {
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = midnight(new Date());
  const days: Array<{ day: string; rows: HistoryRow[] }> = [];
  for (const row of rows) {
    const at = new Date(row.created_at);
    const ago = Math.round((today - midnight(at)) / 86_400_000);
    const label = ago <= 1 ? relative.format(-ago, 'day') : date.format(at);
    const day = label.charAt(0).toLocaleUpperCase(locale) + label.slice(1);
    if (days.at(-1)?.day === day) days.at(-1)!.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return days;
}

/** The history as people read it: each burst of saves (autosave) is one row, its newest save. */
function historyRows(versions: ArtifactVersion[]): Array<ArtifactVersion & { saves: number }> {
  const rows: Array<ArtifactVersion & { saves: number }> = [];
  versions.forEach((v, i) => {
    const newer = versions[i - 1];
    const row = rows.at(-1);
    if (row && newer && Date.parse(newer.created_at) - Date.parse(v.created_at) <= BURST_MS)
      row.saves += 1;
    else rows.push({ ...v, saves: 1 });
  });
  return rows;
}

/**
 * /workspaces/[id]/artifacts/[artifactId] — one artifact, full height. A doc is
 * its Markdown file in the doc editor (read-only without write access in
 * Files); an HTML page runs in a sandboxed frame. The history is the Files
 * commit log of its path.
 */
type ArtifactViewerProps = {
  projectId: string;
  artifactId: string;
  /** Embedded (the session panel): fill the panel, close instead of the sidebar toggle, and a way to the full page. */
  onClose?: () => void;
  /** The session whose panel shows it. In the session that made it, the chat is already beside it: no Chat here. */
  sessionId?: string;
  /** The panel can fill the window (desktop): expand does that, and the full page moves into ⋯. */
  expandable?: boolean;
};

export function ArtifactViewer(props: ArtifactViewerProps) {
  return <ArtifactViewerContent key={`${props.projectId}:${props.artifactId}`} {...props} />;
}

function ArtifactViewerContent({ projectId, artifactId, onClose, sessionId, expandable = false }: ArtifactViewerProps) {
  const embedded = !!onClose;
  // The session panel's full screen: the chat column folds away and the artifact fills the window.
  const panelExpanded = useKortixComputerStore((s) => s.isExpanded);
  const togglePanelExpanded = useKortixComputerStore((s) => s.toggleExpanded);
  // A phone opens the panel's detail as a modal: there is no wider layout to expand into.
  const isMobile = useIsMobile();
  const canExpand = embedded && expandable && !isMobile;
  const t = useTranslations('artifacts');
  const tApps = useTranslations('appsList');
  const libraryOn = useFeatureFlag(projectId, 'library').enabled === true;
  const locale = useLocale();
  const router = useRouter();
  const [version, setVersion] = useState<string | undefined>(undefined);
  const query = useArtifact(projectId, artifactId, version, { live: true });
  const artifact = query.data;
  const gallery = useArtifacts(projectId, { scope: 'all' });
  // The Library already listed it: its page or file shows before the full read answers.
  const listed = !version && !query.isError
    ? gallery.data?.find((item) => item.artifact_id === artifactId)
    : undefined;
  const preview = listed?.type === 'html' ? listed : undefined;
  const deniedStatus = query.error && 'status' in query.error ? query.error.status : undefined;
  const denied = deniedStatus === 403 || deniedStatus === 404;
  useLayoutEffect(() => {
    if (denied) pruneFrames(new Set(), (key) => key.startsWith(`artifact:${artifactId}:`), true);
  }, [artifactId, denied]);
  useLayoutEffect(() => {
    if (embedded || !artifact?.title) return;
    const title = artifact.title;
    const syncTitle = () => {
      if (document.title !== title) document.title = title;
    };
    syncTitle();
    // Streamed route metadata can arrive after the artifact query resolves.
    const observer = new MutationObserver(syncTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [embedded, artifact?.title]);
  const mutations = useArtifactMutations(projectId);
  const frame = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLElement>(null);
  const headerWidth = useElementWidth(header);
  const rem = headerWidth === null ? 16 : rootRem();
  // Below `sm` (40rem) the header has room for its essentials only: Ask AI moves into ⋯ and Share is an icon.
  const compact = headerWidth !== null && headerWidth < 40 * rem;
  const [docStatus, setDocStatus] = useState<DocSaveStatus>('saved');
  // A save failed: it retries, waits for a fix, or meets a conflict.
  const notSaved = !['saved', 'unsaved', 'saving'].includes(docStatus);
  // Bumped by a conflict's Reload: the editor opens again on the version now in Files.
  const [reloads, setReloads] = useState(0);
  const reloadDoc = () => {
    setDocStatus('saved');
    void query.refetch().then(() => setReloads((n) => n + 1));
  };
  // Export as PDF prints the saved file: with edits pending, it waits for the autosave and says
  // so. A save that fails or meets a conflict ends the export with a message, never a late print.
  const [exporting, setExporting] = useState(false);
  const exportUrl = artifact?.version.view_url;
  const exportToast = `artifact-export-${artifactId}`;
  // From the click until the print dialog opens (the page loads, then waits for fonts and
  // diagrams), a progress toast says the PDF is on its way; a page that never loads says so.
  const exportTitle = artifact?.title ?? '';
  const printPdf = useCallback(
    (url: string) => {
      progressToast(t('downloadPreparing'), { id: exportToast });
      printArtifact(url, {
        onOpening: () => dismissToast(exportToast),
        onFailed: () => {
          dismissToast(exportToast);
          errorToast(t('downloadFailed', { title: exportTitle }));
        },
      });
    },
    [t, exportToast, exportTitle],
  );
  const exportPdf = () => {
    if (!exportUrl) return;
    if (docStatus === 'saved') return printPdf(exportUrl);
    if (notSaved) return errorToast(t('exportBlocked'));
    setExporting(true);
    progressToast(t('exportWaiting'), { id: exportToast });
  };
  useEffect(() => {
    if (!exporting) return;
    if (notSaved) {
      setExporting(false);
      dismissToast(exportToast);
      errorToast(t('exportBlocked'));
      return;
    }
    if (!exportUrl || docStatus !== 'saved') return;
    setExporting(false);
    printPdf(exportUrl);
  }, [exporting, exportUrl, docStatus, exportToast, t, printPdf]);
  const [sharing, setSharing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const titleButton = useRef<HTMLButtonElement>(null);
  // Set by the ⋯ menu's Rename: the menu returns focus to ⋯ when it closes, which would leave
  // the new field without the keyboard. The menu's `onCloseAutoFocus` reads it and keeps focus.
  const renameFromMenu = useRef(false);
  // One rename ends once: Enter or Escape unmounts the field, and its blur must not save again.
  const renameOver = useRef(false);
  const renameInput = useRef<HTMLInputElement>(null);
  // The field takes focus with the name selected: typing replaces it, an arrow key edits it. From a
  // click on the title, once it is in the page. From ⋯ → Rename, only when the menu has let go of
  // focus (its `onCloseAutoFocus`): measured, the menu's focus trap pulled an earlier focus back to
  // its item, which then unmounted and left focus on the page body.
  const focusRename = () => {
    renameInput.current?.focus();
    renameInput.current?.select();
  };
  useEffect(() => {
    if (renaming && !renameFromMenu.current) focusRename();
  }, [renaming]);
  const startRename = () => {
    renameOver.current = false;
    setRenaming(true);
  };
  /** `title` null cancels. `returnFocus`: the keyboard ended it, so it goes back to the title. */
  const finishRename = (title: string | null, returnFocus = false) => {
    if (renameOver.current) return;
    renameOver.current = true;
    setRenaming(false);
    // The title button mounts again with this render: read the ref when the frame comes.
    if (returnFocus) requestAnimationFrame(() => titleButton.current?.focus({ preventScroll: true }));
    const next = title?.trim();
    const current = query.data;
    if (!current || !next || next === current.title) return;
    // The server writes a deck's <title> into the file: the open editor saves its edits first, so
    // the rewrite lands on them. A failed rename toasts from the API client; the title shows the
    // saved name again.
    void settleSaves(current.artifact_id).then(() =>
      mutations.update.mutate({ artifactId: current.artifact_id, title: next }),
    );
  };
  const [historyOpen, setHistoryOpen] = useState(false);
  // Read with the History menu, and while an old version is open: its banner names its time.
  const versions = useArtifactVersions(projectId, artifactId, historyOpen || !!version);
  const viewingOld = !!artifact?.version.id;
  const canEdit = !!artifact?.can_edit && !viewingOld;
  // Docs and sheets open as editors only while `artifact_feature_flag` is on. Off, a doc opens as its
  // rendered page and a sheet in the Files viewer, both read-only.
  const editorsFlag = useFeatureFlag(projectId, 'artifact_feature_flag');
  const editorsOn = editorsFlag.enabled === true;
  // A canvas opens in its editor only where the `canvas` flag is on.
  const canvasFlag = useFeatureFlag(projectId, 'canvas');
  const isDoc = editorsOn && artifact?.type === 'doc';
  // In the session that made it, that session's chat sits beside the panel: a Chat or Ask agent
  // here would open a second chat for the same work. Anywhere else it opens that session (AskAgentSheet).
  const inMakingSession = embedded && !!sessionId && artifact?.created_by_session_id === sessionId;
  // That session works now: the deck follows its writes (merged with the person's edits) until it stops.
  const sessionPanel = useOptionalSessionPanel();
  const makingRunLive = inMakingSession && sessionPanel?.isSessionBusy === true;
  // Ask Kortix (and Make editable) start a session, and a session writes only what Files lets it:
  // a person who edits only through the artifact's share (`can_edit_files` false) gets neither.
  const canAsk = canEdit && artifact?.can_edit_files !== false && !inMakingSession;
  // A page of its own (not a panel in a session): the tab shows the artifact's kind.
  useKindFavicon(artifact && !embedded ? artifactKind(artifact) : null);
  // A real document (.pptx, .xlsx, .csv, .pdf, .docx): the Files viewer opens it.
  const fileItem = artifact ?? (listed?.type === 'file' ? listed : undefined);
  const isFile = fileItem?.type === 'file';
  // A workbook (.xlsx, .csv, .tsv) opens in the sheet editor, laid out like a doc's page.
  const isSheet = editorsOn && isFile && !!fileItem && SHEET_ENTRY.test(fileItem.entry);
  // An HTML deck opens in the deck editor: kind `slides`, or an HTML entry that parses as a deck
  // and runs nothing (`deckProbe`, read once per artifact). A page with scripts or `on*` handlers
  // keeps its read-only view: a save would strip them. A `slides` deck with scripts still opens,
  // and the editor asks before its first save.
  const htmlEntry = editorsOn && artifact?.type === 'html' && artifact.kind !== 'slides' && /\.html?$/i.test(artifact.entry);
  const [deckProbe, setDeckProbe] = useState<Record<string, boolean>>({});
  const probeId = htmlEntry ? artifact.artifact_id : null;
  const probeVersion = artifact?.version.id ?? undefined;
  useEffect(() => {
    if (!probeId) return;
    let live = true;
    readArtifactFile(projectId, probeId, probeVersion ? { version: probeVersion } : {})
      .then((blob) => blob.text())
      .then((text) => isKortixDeck(text) && !hasActiveContent(text))
      .catch(() => false)
      .then((deck) => {
        if (live) setDeckProbe((seen) => (probeId in seen ? seen : { ...seen, [probeId]: deck }));
      });
    return () => {
      live = false;
    };
  }, [projectId, probeId, probeVersion]);
  const probing = !!probeId && !(probeId in deckProbe);
  const isDeckEditor =
    editorsOn && artifact?.type === 'html' && (artifact.kind === 'slides' || deckProbe[artifact.artifact_id] === true);
  // The deck editor's header controls render into this slot.
  const [deckSlot, setDeckSlot] = useState<HTMLDivElement | null>(null);
  // A canvas opens in the canvas editor; with the `canvas` flag off, as its read-only page (served by the API).
  const isCanvas = canvasFlag.enabled === true && artifact?.type === 'canvas';
  /** A doc, a sheet, a deck or a canvas: its own page, with the title header, Share and the chat beside it. */
  const isPage = isDoc || isSheet || isDeckEditor || isCanvas;
  const fileViewUrl = artifact ? artifact.version.view_url : listed?.view_url;
  // An HTML deck is laid out for 1920 × 1080: it shows scaled to fit, never clipped.
  const isDeck = (artifact ?? preview)?.type === 'html' && (artifact ?? preview)?.kind === 'slides';
  const fileBox = useRef<HTMLDivElement>(null);
  // The deck editor's own downloads (PowerPoint, PDF, PNG, HTML), handed up once the deck loads.
  const [deckExport, setDeckExport] = useState<DeckExportApi | null>(null);
  const downloads: DownloadChoice[] = isDeckEditor
    ? deckExport
      ? DECK_EXPORT_FORMATS.map((format) => ({ kind: 'deck', format }))
      : []
    : artifact
    ? [
        ...artifactDownloads({ entry: artifact.entry, files: artifact.version.files }).map(
          (row): DownloadChoice => ({ kind: 'file', ...row }),
        ),
        ...(artifact.type === 'doc' ? [{ kind: 'print' } as const] : []),
        ...(offersZip(artifact.version.files) ? [{ kind: 'zip' } as const] : []),
      ]
    : [];
  const [zipping, setZipping] = useState(false);
  const runDownload = (choice: DownloadChoice) => {
    if (!artifact) return;
    if (choice.kind === 'deck') {
      // The export reads the deck on screen; a save that failed means the file and the screen differ.
      if (notSaved) return errorToast(t('exportBlocked'));
      return deckExport?.run(choice.format);
    }
    if (choice.kind === 'print') return exportPdf();
    if (choice.kind === 'file') return downloadArtifactFile(artifact.version.view_url, choice.path);
    if (zipping) return;
    setZipping(true);
    const toast = `artifact-zip-${artifactId}`;
    progressToast(t('downloadPreparing'), { id: toast });
    void downloadArtifactZip(artifact.version.view_url, artifact.version.files, artifact.title)
      .then(() => dismissToast(toast))
      .catch(() => {
        dismissToast(toast);
        errorToast(t('downloadFailed', { title: artifact.title }));
      })
      .finally(() => setZipping(false));
  };
  const downloadLabel = (choice: DownloadChoice) =>
    choice.kind === 'deck'
      ? t(`deck.export.menu.${choice.format === 'html' && deckExport?.htmlZip ? 'htmlZip' : choice.format}`)
      : choice.kind === 'print'
        ? t('downloadAs.pdf')
        : choice.kind === 'zip'
          ? t('downloadZip')
          : t(`downloadAs.${choice.format}`);
  const DownloadGlyph = (choice: DownloadChoice) =>
    choice.kind === 'deck'
      ? DECK_EXPORT_ICON[choice.format === 'html' && deckExport?.htmlZip ? 'htmlZip' : choice.format]
      : choice.kind === 'print'
        ? FilePdfIcon
        : choice.kind === 'zip'
          ? FileZipIcon
          : DOWNLOAD_FORMAT_ICON[choice.format];
  const downloadKey = (choice: DownloadChoice) =>
    choice.kind === 'file' ? choice.path : choice.kind === 'deck' ? `deck-${choice.format}` : choice.kind;
  const downloadDisabled = (choice: DownloadChoice) =>
    (choice.kind === 'zip' && zipping) || (choice.kind === 'deck' && !!deckExport?.busy);
  // A read-only doc opens a new editor per file version: an editable one takes new text in place.
  const docKey = artifact
    ? `${artifact.artifact_id}:${artifact.version.id ?? 'now'}:${reloads}${canEdit || viewingOld ? '' : `:${artifact.entry_version}`}`
    : '';
  // A new editor (a read-only doc's new version, a Reload) opens where the person was reading.
  // The scroll position is kept only while an editor shows its text: the empty editor's collapse
  // to the top is not a place the person chose.
  const docScroller = useRef<HTMLDivElement>(null);
  const docScroll = useRef({ top: 0, ready: false });
  useLayoutEffect(() => {
    docScroll.current.ready = false;
  }, [docKey]);
  const restoreDocScroll = useCallback(() => {
    const scroller = docScroller.current;
    if (scroller && docScroll.current.top > 0) scroller.scrollTop = docScroll.current.top;
    docScroll.current.ready = true;
  }, []);
  const sidebar = useOptionalSidebar();
  const viewUrl = artifact?.version.view_url ?? preview?.view_url;
  const frameKey = artifact ? artifactFrameKey(artifact, artifact.version.id) : preview ? artifactFrameKey(preview) : null;
  const openVersion = (next: string | undefined) => setVersion(next);

  // ── A doc's page: title line, tabs, toolbar and chat ──
  const [titleFocus, setTitleFocus] = useState(0);
  /** The title line is the doc's name: the header's title goes there. */
  const focusDocTitle = () => {
    docScroller.current?.scrollTo({ top: 0, behavior: 'smooth' });
    setTitleFocus((n) => n + 1);
  };
  /** "Describe a change" from the toolbar: the chat opens and sends it. */
  const [askRequest, setAskRequest] = useState<AskRequest | null>(null);
  const askKortix = (text: string) => {
    setAsking(true);
    // Unique across mounts: ask-agent-sheet remembers sent ids for the page's life.
    setAskRequest({ id: Date.now() + Math.random(), text });
  };
  // A PowerPoint file: Kortix rebuilds it as a deck the editor opens (the kortix-slides skill).
  const canMakeEditable = editorsOn && isFile && !!artifact && /\.pptx$/i.test(artifact.entry) && canAsk;
  const makeEditable = () => {
    if (artifact) askKortix(t('makeEditablePrompt', { path: `${artifact.path.replace(/\/+$/, '')}/${artifact.entry}`, title: artifact.title }));
  };
  /** Asks whose turn the deck follows: each resolves with the answer's words when its turn ends. */
  const turns = useRef(new Map<number, (reply: string | null) => void>());
  const askTurn = (request: Required<AskRequest>) =>
    new Promise<string | null>((resolve) => {
      turns.current.set(request.id, resolve);
      setAsking(true);
      setAskRequest(request);
    });
  const onTurnEnd = (id: number, reply: string | null) => {
    turns.current.get(id)?.(reply);
    turns.current.delete(id);
  };
  const docPage = {
    titleFocus,
  };
  /** A sheet's Ask: the words, then the selection they are about. */
  const askAboutSheet = ({ text, range }: SheetAskRequest) =>
    askKortix(range ? t('sheet.askSelection', { text, range }) : text);
  // A failed read with nothing to show. Only 403 and 404 mean the artifact is gone for this
  // viewer; anything else (a 5xx, the network) is worth another try.
  if (query.isError && !artifact) {
    const status = (query.error as { status?: number } | null)?.status;
    const gone = status === 403 || status === 404;
    return (
      <div className={embedded ? 'flex h-full min-h-0 flex-col' : 'mx-auto w-full max-w-3xl p-8'}>
        {/* Embedded in the session panel: its own Close, as the loaded header has. */}
        {embedded ? (
          <div className={cn(SESSION_BAR_CLASS, 'justify-end px-1')}>
            <Hint label={t('close')} side="bottom">
              <Button size="icon" variant="ghost" aria-label={t('close')} onClick={onClose}>
                <XIcon className="size-3.5" />
              </Button>
            </Hint>
          </div>
        ) : null}
        <div className={embedded ? 'p-6' : undefined}>
          <ErrorState
            title={t(gone ? 'notFoundTitle' : 'openError')}
            description={gone ? t('notFoundHint') : undefined}
            action={
              !gone ? (
                <Button
                  variant="outline"
                  disabled={query.isFetching}
                  onClick={() => void query.refetch()}
                >
                  {query.isFetching ? <Loading className="size-4 shrink-0" /> : null}
                  {t('retry')}
                </Button>
              ) : embedded ? undefined : (
                <Button variant="outline" asChild>
                  <Link href={libraryHref(projectId)}>{t('back')}</Link>
                </Button>
              )
            }
          />
        </div>
      </div>
    );
  }

  const KindGlyph = artifact ? KIND_GLYPH[artifactKind(artifact)] : null;
  // Share's glyph: who can see the doc or sheet now (a lock while it is private).
  const VisIcon = artifact ? VISIBILITY_ICON[artifact.visibility] : null;
  const statusText = isPage && canEdit && docStatus !== 'saved' ? t(`docStatus.${docStatus}`) : null;
  // A doc this viewer may read but not change looks editable unless the header says so.
  const viewOnly = isPage && !!artifact && !artifact.can_edit && !viewingOld;
  const folder = artifact
    ? artifact.path.endsWith(`/${artifact.entry}`)
      ? artifact.path.slice(0, -artifact.entry.length - 1)
      : artifact.path
    : '';
  const rows = historyRows(versions.data ?? []);
  const openedVersionAt = version
    ? versions.data?.find((entry) => entry.id === version)?.created_at
    : undefined;
  const people = artifact?.participants;

  const historyList = artifact ? (
    <>
      {versions.isLoading ? (
        <div className="flex flex-col gap-1 p-1">
          <Skeleton className="h-7 w-full" />
          <Skeleton className="h-7 w-full" />
        </div>
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground px-2 py-3 text-xs">{t('historyEmpty')}</p>
      ) : (
        historyDays(rows, locale).map(({ day, rows: dayRows }, d) => (
          <DropdownMenuGroup key={day}>
            {d > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuLabel>{day}</DropdownMenuLabel>
            {dayRows.map((v) => {
              const current = v.id === rows[0]?.id;
              const viewing = current ? !version : version === v.id;
              return (
                <DropdownMenuItem
                  key={v.id}
                  onSelect={() => openVersion(current ? undefined : v.id)}
                  aria-current={viewing || undefined}
                >
                  <span className="tabular-nums">
                    {new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(
                      new Date(v.created_at),
                    )}
                  </span>
                  {v.saves > 1 ? (
                    <span className="text-muted-foreground text-xs tabular-nums">
                      {t('saves', { count: v.saves })}
                    </span>
                  ) : null}
                  {current || viewing ? (
                    <span
                      className={`ml-auto text-xs ${viewing && !current ? 'text-foreground' : 'text-muted-foreground'}`}
                    >
                      {current ? t('current') : t('viewing')}
                    </span>
                  ) : null}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        ))
      )}
    </>
  ) : null;

  const moreMenu = artifact ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant={isPage ? 'ghost' : 'secondary'} aria-label={t('actions')}>
          <DotsThreeIcon className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        // A doc's menu sits right of its title: it opens under the title, not back over it.
        align={isPage ? 'start' : 'end'}
        onCloseAutoFocus={(e) => {
          if (!renameFromMenu.current) return;
          renameFromMenu.current = false;
          e.preventDefault();
          focusRename();
        }}
      >
        {isPage ? (
          <>
            <DropdownMenuSub onOpenChange={(open) => open && setHistoryOpen(true)}>
              <DropdownMenuSubTrigger>
                <ClockCounterClockwiseIcon /> {t('history')}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-96 w-64 overflow-y-auto">{historyList}</DropdownMenuSubContent>
            </DropdownMenuSub>
            {downloads.length ? (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <DownloadSimpleIcon /> {t('download')}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {downloads.map((choice) => {
                    const Glyph = DownloadGlyph(choice);
                    return (
                      <DropdownMenuItem
                        key={downloadKey(choice)}
                        disabled={downloadDisabled(choice)}
                        onSelect={() => runDownload(choice)}
                      >
                        <Glyph /> {downloadLabel(choice)}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : null}
            <DropdownMenuSeparator />
          </>
        ) : null}
        {canAsk && compact ? (
          <DropdownMenuItem onSelect={() => setAsking(true)}>
            <SparkleIcon weight="fill" /> {t('askAgent')}
          </DropdownMenuItem>
        ) : null}
        {canMakeEditable && compact ? (
          <DropdownMenuItem onSelect={makeEditable}>
            <PencilSimpleLineIcon /> {t('makeEditable')}
          </DropdownMenuItem>
        ) : null}
        {isPage ? null : (
          <DropdownMenuItem
            onSelect={() => {
              if (isFile) void fileBox.current?.requestFullscreen?.();
              else if (frame.current) void requestFrameFullscreen(frame.current);
            }}
          >
            <CornersOutIcon /> {t('fullScreen')}
          </DropdownMenuItem>
        )}
        {!isPage && !isFile && viewUrl && frameKey ? (
          <DropdownMenuItem onSelect={() => reloadFrame(frameKey, viewUrl)}>
            <ArrowClockwiseIcon /> {t('refresh')}
          </DropdownMenuItem>
        ) : null}
        {canExpand ? (
          // The header's expand fills the window; the Artifacts page stays one step away here.
          // `data-no-panel`: the session's link interceptor would reopen it in this panel.
          <DropdownMenuItem asChild>
            <Link href={`/workspaces/${projectId}/artifacts/${artifactId}`} data-no-panel>
              <AppWindowIcon /> {t('openFullPage')}
            </Link>
          </DropdownMenuItem>
        ) : null}
        {isFile ? null : (
          <DropdownMenuItem
            onSelect={() => window.open(artifact.version.view_url, '_blank', 'noopener')}
          >
            <ArrowSquareOutIcon /> {t('openNewTab')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem asChild>
          <Link
            href={`/workspaces/${projectId}/drive?path=${encodeURIComponent(drivePathToParam(folder, null))}`}
          >
            <FolderOpenIcon /> {t('openInFiles')}
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={() =>
            mutations.pin.mutate({
              artifactId: artifact.artifact_id,
              pinned: !artifact.pinned,
            })
          }
        >
          {artifact.pinned ? <PushPinSlashIcon /> : <PushPinIcon />}{' '}
          {artifact.pinned ? t('unpin') : t('pin')}
        </DropdownMenuItem>
        {artifact.can_manage ? (
          <>
            <DropdownMenuItem
              onSelect={() => {
                // A doc's name is its title line: rename there, or the next save would undo it.
                if (isDoc && canEdit) {
                  focusDocTitle();
                  return;
                }
                renameFromMenu.current = true;
                startRename();
              }}
            >
              <PencilSimpleIcon /> {t('rename')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>
              <XCircleIcon /> {t('delete')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  // A doc on the full page: its header sits over the doc column, beside the chat.
  const docColumn = isPage && !embedded;
  // The chat is open beside the doc: it is the page's first column, so it holds the sidebar toggle.
  const chatBeside = docColumn && asking && !!artifact;
  const crumbs = (
        <Breadcrumb
          className={cn(
            !embedded && 'kx-titlebar-tabs',
            embedded ? 'flex h-full min-w-0 flex-1 items-center px-3' : 'flex h-full min-w-0 flex-1 items-center',
          )}
        >
          <BreadcrumbList className="min-w-0 flex-nowrap gap-1.5 sm:gap-1.5">
            {embedded || isPage ? null : (
              <>
                <BreadcrumbItem className="shrink-0">
                  <BreadcrumbLink asChild>
                    <Link href={libraryHref(projectId)}>{libraryOn ? tApps('library') : t('title')}</Link>
                  </BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator>
                  <CaretRightIcon />
                </BreadcrumbSeparator>
                <ArtifactFolderPath projectId={projectId} folderId={artifact?.folder_id} />
              </>
            )}
            <BreadcrumbItem className={cn('min-w-0 gap-2', isPage ? 'shrink' : 'flex-1')}>
              {/* Every artifact leads with its kind (doc, sheet, slides, page, pdf), as in the library. */}
              {KindGlyph ? <KindGlyph /> : null}
              {artifact ? (
                renaming ? (
                  <input
                    ref={renameInput}
                    defaultValue={artifact.title}
                    aria-label={t('rename')}
                    className="text-foreground min-w-0 flex-1 bg-transparent font-medium outline-none"
                    // Clicking away keeps the new name, as the session title does. Escape cancels.
                    onBlur={(e) => finishRename(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        finishRename(null, true);
                      }
                      if (e.key === 'Enter') finishRename(e.currentTarget.value, true);
                    }}
                  />
                ) : (
                  <h1 className="text-foreground min-w-0 truncate font-medium">
                    {artifact.can_manage || (isDoc && canEdit) ? (
                      <Hint label={isDoc && canEdit ? t('docPage.editTitle') : t('rename')} side="bottom">
                        <button
                          ref={titleButton}
                          type="button"
                          className="max-w-full truncate"
                          onClick={isDoc && canEdit ? focusDocTitle : startRename}
                        >
                          {artifact.title}
                        </button>
                      </Hint>
                    ) : (
                      artifact.title
                    )}
                  </h1>
                )
              ) : null}
              {artifact?.pinned ? (
                <Hint label={t('pinned')} side="bottom">
                  <span role="img" tabIndex={0} className={HEADER_MARK} aria-label={t('pinned')}>
                    <PushPinIcon weight="fill" className="size-3.5" aria-hidden />
                  </span>
                </Hint>
              ) : null}
              {isPage && artifact ? (
                <span className="flex shrink-0 items-center">{moreMenu}</span>
              ) : null}
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
  );
  const headerEl = (
    <>
      {/* The project page header (`PROJECT_PAGE_HEADER_CLASS`): a breadcrumb, then quiet actions.
          Embedded in the session panel: the panel's own plain header row. */}
      <header
        ref={header}
        className={
          embedded
            ? // The session bar beside it: one height, so the two bottom rules meet as one line.
              // The close glyph ends as far from the right edge as the kind glyph starts from the left.
              cn(SESSION_BAR_CLASS, 'gap-1 pr-2.25 pl-1')
            : PROJECT_PAGE_HEADER_CLASS
        }
        data-sidebar-collapsed={embedded ? undefined : sidebar?.state === 'collapsed' || undefined}
      >
        {embedded || chatBeside ? null : <SidebarToggle />}
        {/* Full screen paints over the shell's floating sidebar toggle: this one takes its place,
            at the same spot (12.9px in), while the sidebar is collapsed. It renders nothing otherwise. */}
        {canExpand ? <DetailSidebarToggle className="ml-2.5" /> : null}
        {crumbs}

        {/* The doc's save state, or that it is view only. It gives way before the actions: it
            truncates, and the actions never leave the header. A conflict's choice is above the doc. */}
        {statusText ? (
          // Wide enough for the longest refusal ("Not saved. No edit access"); it shrinks first in a narrow header.
          <span
            title={statusText}
            className={cn(
              'max-w-56 min-w-0 shrink truncate px-2 text-xs',
              notSaved
                ? 'text-foreground'
                : 'text-muted-foreground',
            )}
          >
            {statusText}
          </span>
        ) : viewOnly ? (
          <span className="text-muted-foreground max-w-40 min-w-0 shrink truncate px-2 text-xs">
            {t('viewOnly')}
          </span>
        ) : null}
        {artifact && isPage ? (
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {isDeckEditor ? <div ref={setDeckSlot} className="flex items-center" /> : null}
            {people ? (
              <SessionParticipantStack
                participants={people}
                label={t('peopleWithAccess', {
                  names: people.participants.map(participantLabel).filter(Boolean).join(', '),
                })}
              />
            ) : null}
            <div className="flex items-center gap-1">
              {artifact.can_manage ? (
                // A doc's two header actions keep their labels at every width; the title truncates.
                // Its glyph says who can see the doc now: a lock while it is private.
                <Hint label={t(`visibility.${artifact.visibility}`)} side="bottom">
                  <Button variant="ghost" onClick={() => setSharing(true)}>
                    {VisIcon ? <VisIcon aria-hidden /> : <ShareNetworkIcon aria-hidden />}
                    {t('share')}
                  </Button>
                </Hint>
              ) : null}
              {canAsk ? (
                // One toggle: pressed while the chat is open beside the doc.
                <Button
                  variant="ghost"
                  aria-pressed={asking}
                  onClick={() => setAsking((open) => !open)}
                  className="aria-pressed:bg-accent"
                >
                  <ChatCircleIcon aria-hidden />
                  {t('docPage.chat')}
                </Button>
              ) : null}
            </div>
          </div>
        ) : artifact ? (
          <div className="flex shrink-0 items-center gap-2">
            {/* Who can open it, for every viewer, as the session header shows its people. */}
            {people ? (
              <SessionParticipantStack
                participants={people}
                label={t('peopleWithAccess', {
                  names: people.participants.map(participantLabel).filter(Boolean).join(', '),
                })}
              />
            ) : null}
            {/* Two groups: the artifact's history and Ask AI; then Share and More. */}
            <ButtonGroup>
              <DropdownMenu open={historyOpen} onOpenChange={setHistoryOpen}>
                <Hint label={`${t('history')} · ${t('editedAgo', { time: relativeTime(artifact.updated_at, locale) })}`} side="bottom">
                  <DropdownMenuTrigger asChild>
                    <Button size="icon" variant="secondary" aria-label={t('history')}>
                      <ClockCounterClockwiseIcon className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                </Hint>
                <DropdownMenuContent align="end" className="max-h-96 w-64 overflow-y-auto">
                  {historyList}
                </DropdownMenuContent>
              </DropdownMenu>
              {/* A narrow header (a small window, the session panel) moves Ask AI into ⋯. */}
              {canAsk && !compact ? (
                <Button
                  variant="secondary"
                  onClick={() => setAsking((open) => !open)}
                  aria-expanded={asking}
                  className="aria-expanded:bg-accent"
                >
                  <SparkleIcon weight="fill" className="size-3.5" aria-hidden /> {t('askAgent')}
                </Button>
              ) : null}
              {canMakeEditable && !compact ? (
                <Hint label={t('makeEditableHint')} side="bottom">
                  <Button variant="secondary" onClick={makeEditable}>
                    <PencilSimpleLineIcon className="size-3.5" aria-hidden /> {t('makeEditable')}
                  </Button>
                </Hint>
              ) : null}
            </ButtonGroup>
            <ButtonGroup>
              {downloads.length === 1 ? (
                <Hint label={downloadLabel(downloads[0]!)} side="bottom">
                  <Button
                    size={compact ? 'icon' : 'default'}
                    variant="secondary"
                    aria-label={compact ? t('download') : undefined}
                    onClick={() => runDownload(downloads[0]!)}
                  >
                    <DownloadSimpleIcon className="size-3.5" aria-hidden />
                    {compact ? null : t('download')}
                  </Button>
                </Hint>
              ) : downloads.length > 1 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size={compact ? 'icon' : 'default'}
                      variant="secondary"
                      aria-label={compact ? t('download') : undefined}
                    >
                      <DownloadSimpleIcon className="size-3.5" aria-hidden />
                      {compact ? null : t('download')}
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {downloads.map((choice) => {
                      const Glyph = DownloadGlyph(choice);
                      return (
                        <DropdownMenuItem
                          key={downloadKey(choice)}
                          disabled={downloadDisabled(choice)}
                          onSelect={() => runDownload(choice)}
                        >
                          <Glyph /> {downloadLabel(choice)}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              {artifact.can_manage ? (
                compact ? (
                  <Hint label={t('share')} side="bottom">
                    <Button
                      size="icon"
                      variant="secondary"
                      aria-label={t('share')}
                      onClick={() => setSharing(true)}
                    >
                      <ShareNetworkIcon className="size-3.5" aria-hidden />
                    </Button>
                  </Hint>
                ) : (
                  <Button
                    variant="secondary"
                    onClick={() => setSharing(true)}
                  >
                    <ShareNetworkIcon className="size-3.5" aria-hidden /> {t('share')}
                  </Button>
                )
              ) : null}
              {moreMenu}
            </ButtonGroup>
          </div>
        ) : null}
        {embedded ? (
          // Two separate ghost controls, not a group: full screen (or the full page) and close.
          <div className="flex shrink-0 items-center gap-0.5">
            {canExpand ? (
              // Full screen in place: the session stays open behind it, and Escape or this button
              // brings the chat back. The Artifacts page is in ⋯.
              <Hint label={panelExpanded ? t('exitFullScreen') : t('fullScreen')} side="bottom">
                <Button
                  size="icon"
                  variant="ghost"
                  aria-label={panelExpanded ? t('exitFullScreen') : t('fullScreen')}
                  aria-pressed={panelExpanded}
                  onClick={togglePanelExpanded}
                >
                  {panelExpanded ? (
                    <ArrowsInSimpleIcon className="size-3.5" />
                  ) : (
                    <ArrowsOutSimpleIcon className="size-3.5" />
                  )}
                </Button>
              </Hint>
            ) : (
              // A panel that cannot grow (the phone's drawer): the bigger view is the Artifacts page.
              // `data-no-panel`: the session's link interceptor would reopen it in this panel.
              <Hint label={t('openFullPage')} side="bottom">
                <Button size="icon" variant="ghost" aria-label={t('openFullPage')} asChild>
                  <Link href={`/workspaces/${projectId}/artifacts/${artifactId}`} data-no-panel>
                    <ArrowsOutSimpleIcon className="size-3.5" />
                  </Link>
                </Button>
              </Hint>
            )}
            <Hint label={t('close')} side="bottom">
              <Button size="icon" variant="ghost" aria-label={t('close')} onClick={onClose}>
                <XIcon className="size-3.5" />
              </Button>
            </Hint>
          </div>
        ) : null}
      </header>
    </>
  );
  const banners = (
    <>
      {artifact && viewingOld ? (
        <div className="bg-muted flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-xs">
          <span className="min-w-0 truncate">
            {/* The version's own time (every save, not only a burst's newest); until the history
                answers, no time rather than a wrong one. */}
            {openedVersionAt
              ? t('viewingOld', { time: relativeTime(openedVersionAt, locale) })
              : t('viewingOldUndated')}
          </span>
          <span className="flex shrink-0 gap-1">
            <Button variant="ghost" onClick={() => openVersion(undefined)}>
              {t('backToCurrent')}
            </Button>
            {artifact.can_edit ? (
              <Button
                variant="secondary"
                disabled={mutations.restore.isPending}
                aria-busy={mutations.restore.isPending}
                onClick={async () => {
                  await mutations.restore.mutateAsync({
                    artifactId: artifact.artifact_id,
                    version: version!,
                  });
                  openVersion(undefined);
                  successToast(t('restored'));
                }}
              >
                {mutations.restore.isPending ? (
                  <Loading className="size-3.5 shrink-0" />
                ) : (
                  <ArrowCounterClockwiseIcon />
                )}{' '}
                {t('restore')}
              </Button>
            ) : null}
          </span>
        </div>
      ) : null}
    </>
  );

  return (
    <div
      className={
        embedded
          ? 'flex h-full min-h-0 flex-col overflow-hidden'
          : 'flex h-svh flex-col overflow-hidden'
      }
    >
      {docColumn ? null : headerEl}

      {docColumn ? null : banners}

      {/* Ask agent: a column beside the artifact with one session's chat (covers it when narrow). */}
      <SplitSheet
        open={asking && !!artifact}
        onOpenChange={setAsking}
        size="lg"
        side={isPage ? 'start' : 'end'}
        className="h-auto min-h-0 flex-1"
      >
        <SplitSheetMain className={docColumn ? 'flex flex-col' : 'flex'}>
          {/* A doc's header and notices sit over the doc only: the chat beside it runs the full height. */}
          {docColumn ? (
            <>
              {headerEl}
              {banners}
            </>
          ) : null}
          <div className="flex min-h-0 min-w-0 flex-1">
            {/* Until the flag is read, neither the editor nor the read-only view flashes. */}
            {(!artifact && !preview && !isFile) || editorsFlag.isLoading || canvasFlag.isLoading || probing ? (
              <div className="grid flex-1 place-items-center">
                <Loading className="size-4" />
              </div>
            ) : isCanvas && artifact ? (
              <CanvasEditor
                key={docKey}
                projectId={projectId}
                artifact={artifact}
                editable={canEdit}
                onStatus={setDocStatus}
                onAsk={askKortix}
                chatOpen={asking}
              />
            ) : isDeckEditor && artifact ? (
              <DeckEditor
                key={docKey}
                projectId={projectId}
                artifact={artifact}
                editable={canEdit}
                onStatus={setDocStatus}
                onReload={reloadDoc}
                onAsk={canAsk ? askTurn : undefined}
                headerSlot={deckSlot}
                deepLink={!embedded}
                onExport={setDeckExport}
                followAgent={makingRunLive}
              />
            ) : isSheet ? (
              artifact ? (
                <SheetEditor
                  key={docKey}
                  projectId={projectId}
                  artifact={artifact}
                  editable={canEdit}
                  onStatus={setDocStatus}
                  onReload={reloadDoc}
                  onAsk={askAboutSheet}
                  chatOpen={asking}
                />
              ) : (
                <div className="grid flex-1 place-items-center">
                  <Loading className="size-4" />
                </div>
              )
            ) : isFile && fileViewUrl && fileItem ? (
              // `fileBox` is the full screen target: the viewer and its slide controls, together.
              <div ref={fileBox} className="bg-background relative min-w-0 flex-1">
                <div className="absolute inset-0">
                  <ArtifactFileView
                    viewUrl={fileViewUrl}
                    entry={fileItem.entry}
                    revision={fileItem.updated_at}
                  />
                </div>
              </div>
            ) : isDoc ? (
              <div
                ref={docScroller}
                className="bg-background min-w-0 flex-1 overflow-y-auto"
                onScroll={(event) => {
                  if (docScroll.current.ready) docScroll.current.top = event.currentTarget.scrollTop;
                }}
              >
                <DocEditor
                  // Read-only: a new file version opens a new editor (an editable one takes it in place).
                  key={docKey}
                  projectId={projectId}
                  artifact={artifact}
                  editable={canEdit}
                  onStatus={setDocStatus}
                  onReload={reloadDoc}
                  onReady={restoreDocScroll}
                  page={docPage}
                />
              </div>
            ) : (
              <div className="bg-muted relative min-w-0 flex-1">
                {viewUrl ? (
                  <ArtifactFrame
                    ref={frame}
                    frameKey={frameKey!}
                    src={viewUrl}
                    title={artifact?.title ?? preview?.title ?? ''}
                    stage={isDeck ? SLIDE_STAGE : undefined}
                    className="absolute inset-0 size-full border-0"
                  />
                ) : (
                  <div className="grid h-full place-items-center">
                    <Loading className="size-4" />
                  </div>
                )}
              </div>
            )}
          </div>
        </SplitSheetMain>
        {artifact ? (
          <AskAgentSheet
            projectId={projectId}
            artifact={artifact}
            request={askRequest}
            onAsk={isPage ? askKortix : undefined}
            leading={chatBeside ? <SidebarToggle /> : undefined}
            onAgentWork={() => void query.refetch()}
            open={asking}
            onTurnEnd={onTurnEnd}
          />
        ) : null}
      </SplitSheet>

      {artifact && sharing ? (
        <ShareArtifactDialog
          projectId={projectId}
          artifact={artifact}
          open
          onOpenChange={setSharing}
        />
      ) : null}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t('deleteTitle', { name: artifact?.title ?? '' })}
        description={t('deleteHint')}
        confirmLabel={t('delete')}
        confirmVariant="destructive"
        isPending={mutations.remove.isPending}
        onConfirm={async () => {
          await mutations.remove.mutateAsync(artifactId);
          pruneFrames(new Set(), (key) => key.startsWith(`artifact:${artifactId}:`), true);
          successToast(t('deleted'));
          if (onClose) onClose();
          else router.push(libraryHref(projectId, artifact?.folder_id));
        }}
      />
    </div>
  );
}
