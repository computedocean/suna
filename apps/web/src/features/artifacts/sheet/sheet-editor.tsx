'use client';

/**
 * A sheet artifact (`.xlsx`, `.csv`, `.tsv`) opened as an editable workbook.
 *
 * The file is the only source of truth. The grid is react-xlsx's controller
 * on the Duke Sheets engine; every edit bumps the controller's `revision`,
 * the editor reads the workbook's bytes once the edits settle, and the doc
 * autosave (`doc-autosave.ts`) writes them as the artifact's next version,
 * naming the version it edited (`base_version`). The saver compares files by a
 * fingerprint of their bytes (a CSV by its text), so its conflict rules hold
 * unchanged: an agent's write while nothing is unsaved loads in place, and a
 * write that meets unsaved edits asks Reload or Keep mine.
 *
 * A CSV or TSV opens as a one-sheet workbook and saves back as values only,
 * so formatting and extra sheets are off for it; Convert to .xlsx makes an
 * .xlsx copy beside it (an artifact keeps its file type).
 */

import {
  useXlsxViewerController,
  XlsxViewer,
  type XlsxViewerController,
} from '@extend-ai/react-xlsx';
import { getArtifact, readArtifactFile, type ArtifactDetail } from '@kortix/sdk';
import { useArtifactMutations } from '@kortix/sdk/react';
import { Alert, AlertActions, AlertDescription, AlertMedia, AlertTitle } from '@kortix/ui/alert';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { ErrorState } from '@kortix/ui/error-state';
import Loading from '@kortix/ui/loading';
import { errorToast } from '@kortix/ui/toast';
import { WarningIcon } from '@phosphor-icons/react';
import { useTheme } from 'next-themes';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { artifactHref } from '../artifact-meta';
import { useUpdatedElsewhere } from '../use-updated-elsewhere';
import {
  createDocSaver,
  pendingSave,
  saveOnLeave,
  type DocSaver,
  type DocSaveStatus,
  type Known,
} from '../doc-autosave';
import {
  SheetFormulaBar,
  SheetViewMenu,
  type ReplaceFile,
  type SheetFormat,
  type SheetTheme,
} from './sheet-chrome';
import { GoogleSheetImportDialog, SheetShortcutsDialog } from './sheet-dialogs';
import { loadSheetEngine } from './sheet-engine';
import { SheetFind } from './sheet-find';
import { SheetBlankActions, SheetTabsBar } from './sheet-tabs';
import { SheetAskBar, SheetToolbar } from './sheet-toolbar';
import { delimitedToXlsx, fingerprint, xlsxToDelimited, type SheetEngine } from './sheet-workbook';

const isConflict = (err: unknown) =>
  (err as { status?: number }).status === 409 &&
  (err as { code?: string }).code === 'version_conflict';

/** The edits settle this long before the editor reads the workbook's bytes. */
const CAPTURE_MS = 400;
/** Files this editor keeps in memory for the saver to compare and write (newest last). */
const MAX_PAYLOADS = 12;
const THEME_KEY = 'kortix:sheet-theme';

/** The entries the sheet editor opens: an Excel workbook, a CSV or a TSV. */
export const SHEET_ENTRY = /\.(xlsx|csv|tsv)$/i;

export function sheetFormat(entry: string): SheetFormat {
  const ext = entry.split('.').pop()?.toLowerCase();
  return ext === 'csv' ? 'csv' : ext === 'tsv' ? 'tsv' : 'xlsx';
}

const delimiterOf = (format: SheetFormat) => (format === 'tsv' ? '\t' : ',');

/** The bytes as their own ArrayBuffer: the controller keeps what it is given. */
const ownBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

type Payload = { bytes?: Uint8Array; text?: string };

export interface SheetAskRequest {
  /** What the person typed. */
  text: string;
  /** The selection it is about, e.g. `Budget!B2:D9`, or null for the whole workbook. */
  range: string | null;
}

function readTheme(): SheetTheme {
  if (typeof window === 'undefined') return 'system';
  const stored = window.localStorage.getItem(THEME_KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'system';
}

export function SheetEditor({
  projectId,
  artifact,
  editable,
  onStatus,
  onReload,
  onAsk,
  chatOpen,
}: {
  projectId: string;
  artifact: ArtifactDetail;
  editable: boolean;
  onStatus: (status: DocSaveStatus) => void;
  /** Open the sheet again at its current version (the conflict's Reload). */
  onReload: () => void;
  /** Ask Kortix about the sheet: the chat opens beside it and sends the request. */
  onAsk: (request: SheetAskRequest) => void;
  /** The chat is open beside the sheet: requests go there, so the sheet shows no Ask of its own. */
  chatOpen: boolean;
}) {
  const t = useTranslations('artifacts.sheet');
  const { resolvedTheme } = useTheme();
  const router = useRouter();
  const format = sheetFormat(artifact.entry);
  /** A CSV's one sheet is named after its file (`regional-sales.csv` → "regional-sales"). */
  const sheetLabel = artifact.entry
    .split('/')
    .pop()!
    .replace(/\.[^.]+$/, '');
  const { save: saveMutation, create } = useArtifactMutations(projectId);

  const latest = useRef({ save: saveMutation, onStatus, artifact });
  useEffect(() => {
    latest.current = { save: saveMutation, onStatus, artifact };
  });

  const engine = useRef<SheetEngine | null>(null);
  /** The engine once loaded, for the parts that render with it (imports, the blank-sheet actions). */
  const [loadedEngine, setLoadedEngine] = useState<SheetEngine | null>(null);
  const payloads = useRef(new Map<string, Payload>());
  const keep = (key: string, payload: Payload) => {
    const map = payloads.current;
    map.delete(key);
    map.set(key, payload);
    while (map.size > MAX_PAYLOADS) map.delete(map.keys().next().value!);
  };

  /** A file's key for the saver: its text (CSV, TSV) or a fingerprint of its bytes. */
  const keyOf = useCallback(
    async (bytes: Uint8Array, text?: string): Promise<string> =>
      format === 'xlsx' ? fingerprint(bytes) : text!,
    [format],
  );

  /** The file as the grid opens it: a CSV or TSV becomes a one-sheet workbook. */
  const gridBytes = useCallback(
    (payload: Payload): Uint8Array =>
      format === 'xlsx'
        ? payload.bytes!
        : delimitedToXlsx(engine.current!, payload.text!, delimiterOf(format), sheetLabel),
    [format, sheetLabel],
  );

  const oldVersion = artifact.version.id ?? undefined;
  const readNow = useCallback(async (): Promise<Known> => {
    const { artifact: current } = latest.current;
    const [detail, blob] = await Promise.all([
      getArtifact(projectId, current.artifact_id),
      readArtifactFile(projectId, current.artifact_id, oldVersion ? { version: oldVersion } : {}),
    ]);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const text = format === 'xlsx' ? undefined : new TextDecoder().decode(bytes);
    const key = await keyOf(bytes, text);
    keep(key, format === 'xlsx' ? { bytes } : { text });
    return { version: detail.entry_version, text: key };
  }, [format, keyOf, projectId, oldVersion]);
  // The saver reads through this ref: a new `readNow` (a new version after each save) must not
  // rebuild the saver from the version it opened with.
  const readNowRef = useRef(readNow);
  useEffect(() => {
    readNowRef.current = readNow;
  }, [readNow]);

  // ── Load ─────────────────────────────────────────────────────────────────
  const [file, setFile] = useState<ArrayBuffer | null>(null);
  const [start, setStart] = useState<Known | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        await pendingSave(artifact.artifact_id);
        engine.current = await loadSheetEngine();
        const known = await readNow();
        if (!live) return;
        setLoadedEngine(engine.current);
        setStart(known);
        setFile(ownBuffer(gridBytes(payloads.current.get(known.text)!)));
      } catch {
        if (live) setLoadError(true);
      }
    })();
    return () => {
      live = false;
    };
    // The editor opens once per artifact; a new version reaches it through `refresh` below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifact.artifact_id, attempt]);

  const controller = useXlsxViewerController({
    file: file ?? undefined,
    fileName: artifact.entry,
    readOnly: !editable,
    useWorker: false,
  });
  const controllerRef = useRef<XlsxViewerController>(controller);
  useEffect(() => {
    controllerRef.current = controller;
  });

  // Ready: the grid shows the file this editor gave it (not the one before a reload).
  const ready =
    !!file &&
    controller.file === file &&
    !controller.isLoading &&
    !controller.error &&
    controller.sheets.length > 0;

  // The revision the grid had when its file finished loading: only a later one is an edit.
  const baseline = useRef<number | null>(null);
  useEffect(() => {
    if (ready && baseline.current === null) baseline.current = controller.revision;
  }, [ready, controller.revision]);

  // The sheet opens on A1, so the name box and formula bar show a cell from the start.
  const { activeCell, selectCell } = controller;
  useEffect(() => {
    if (ready && !activeCell) selectCell({ row: 0, col: 0 });
  }, [ready, activeCell, selectCell]);

  // The tab to open once a replaced file is in the grid (a new sheet, a renamed one).
  // The grid picks the workbook's own active tab after it loads, so the choice is applied until it
  // holds, a few renders at most.
  const openTab = useRef<{ want: number | 'last'; tries: number } | null>(null);
  useEffect(() => {
    const open = openTab.current;
    if (!ready || !open) return;
    const last = controller.tabs.length - 1;
    const index = open.want === 'last' ? last : Math.min(open.want, last);
    if (controller.activeTabIndex === index || open.tries >= 5) {
      openTab.current = null;
      return;
    }
    open.tries += 1;
    controller.setActiveTabIndex(index);
  }, [ready, controller]);

  /** Load new bytes into the grid (an agent's version, an import, a rename): undo starts over. */
  const showBytes = useCallback((bytes: Uint8Array) => {
    baseline.current = null;
    setFile(ownBuffer(bytes));
  }, []);

  // ── Save ─────────────────────────────────────────────────────────────────
  const saver = useRef<DocSaver | null>(null);
  // "Updated elsewhere" after an outside change loads; any edit ends it.
  const updatedElsewhere = useUpdatedElsewhere(artifact.artifact_id);
  const latestKey = useRef<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);

  useEffect(() => {
    if (!editable || !start) return;
    latestKey.current = start.text;
    const { artifact: current } = latest.current;
    const sheetSaver = createDocSaver(start, {
      artifactId: current.artifact_id,
      write: async (key, base, options) => {
        const payload = payloads.current.get(key);
        if (!payload) throw new Error('The sheet to save is gone');
        const next = await latest.current.save.mutateAsync({
          artifactId: current.artifact_id,
          ...(base ? { base_version: base } : {}),
          ...(options?.keepalive ? { keepalive: true } : {}),
          files: {
            [current.entry]:
              format === 'xlsx'
                ? { content_base64: base64(payload.bytes!) }
                : { content: payload.text! },
          },
        });
        return next.entry_version;
      },
      read: () => readNowRef.current(),
      text: () => latestKey.current ?? start.text,
      onStatus: (status) => latest.current.onStatus(status),
      onConflict: () => setConflict(true),
      isConflict,
    });
    saver.current = sheetSaver;
    const onLeave = (e: BeforeUnloadEvent) => {
      if (sheetSaver.busy()) e.preventDefault();
    };
    window.addEventListener('beforeunload', onLeave);
    const stopLeave = saveOnLeave(sheetSaver);
    return () => {
      stopLeave();
      window.removeEventListener('beforeunload', onLeave);
      setConflict(false);
      sheetSaver.close();
      if (saver.current === sheetSaver) saver.current = null;
    };
  }, [editable, start, format]);

  /** Read the grid's file now and hand it to the saver. */
  const captureNow = useCallback(async () => {
    const bytes = await controllerRef.current.getXlsxBytes();
    if (!bytes || !engine.current) return;
    const text =
      format === 'xlsx' ? undefined : xlsxToDelimited(engine.current, bytes, delimiterOf(format));
    const key = await keyOf(bytes, text);
    keep(key, format === 'xlsx' ? { bytes } : { text });
    latestKey.current = key;
    saver.current?.edited();
  }, [format, keyOf]);

  const capture = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (
      !editable ||
      !ready ||
      baseline.current === null ||
      controller.revision === baseline.current
    )
      return;
    latest.current.onStatus('unsaved');
    updatedElsewhere.edited();
    if (capture.current) clearTimeout(capture.current);
    capture.current = setTimeout(() => {
      capture.current = null;
      void captureNow();
    }, CAPTURE_MS);
  }, [controller.revision, editable, ready, captureNow, updatedElsewhere]);
  useEffect(
    () => () => {
      if (capture.current) clearTimeout(capture.current);
    },
    [],
  );

  // The file moved (an agent wrote it): an editor with nothing unsaved shows the new version,
  // with a notice whose Undo puts the sheet back and saves it.
  const fileVersion = artifact.entry_version;
  useEffect(() => {
    const sheetSaver = saver.current;
    if (!sheetSaver || capture.current) return;
    let live = true;
    void sheetSaver.refresh(fileVersion).then((now) => {
      if (!live || !now) return;
      const payload = payloads.current.get(now.text);
      if (!payload || !engine.current) return;
      latestKey.current = now.text;
      showBytes(gridBytes(payload));
      // Pinned here until the notice ends: the payload map may drop it meanwhile.
      const before = payloads.current.get(now.previous);
      if (!before) return;
      updatedElsewhere.announce({
        text: now.text,
        current: () => latestKey.current === now.text && capture.current === null,
        restore: () => {
          keep(now.previous, before);
          latestKey.current = now.previous;
          showBytes(gridBytes(before));
          saver.current?.edited('structural');
        },
      });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileVersion]);

  /**
   * Replace the whole file at once (a sheet renamed, duplicated or imported):
   * the grid loads it, and it saves as the next version at once.
   */
  const replaceFile: ReplaceFile = useCallback(
    async (bytes, open) => {
      if (!engine.current) return;
      const text =
        format === 'xlsx' ? undefined : xlsxToDelimited(engine.current, bytes, delimiterOf(format));
      const key = await keyOf(bytes, text);
      keep(key, format === 'xlsx' ? { bytes } : { text });
      latestKey.current = key;
      openTab.current = open ? { want: open.tab, tries: 0 } : null;
      showBytes(
        format === 'xlsx'
          ? bytes
          : delimitedToXlsx(engine.current, text!, delimiterOf(format), sheetLabel),
      );
      saver.current?.edited();
      saver.current?.flush();
    },
    [format, keyOf, showBytes, sheetLabel],
  );

  // ⌘S saves now: a pending capture is read first.
  useEffect(() => {
    if (!editable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 's' || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      if (capture.current) {
        clearTimeout(capture.current);
        capture.current = null;
        void captureNow().then(() => saver.current?.flush());
      } else saver.current?.flush();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editable, captureNow]);

  const keepMine = () => {
    setConflict(false);
    saver.current?.keepMine();
  };

  /** A CSV keeps its type: Convert makes an .xlsx copy beside it and opens that. */
  const [converting, setConverting] = useState(false);
  const convert = async () => {
    if (converting) return;
    setConverting(true);
    try {
      const bytes = await controllerRef.current.getXlsxBytes();
      if (!bytes) throw new Error('No workbook');
      const name = `${artifact.entry.replace(/\.[^.]+$/, '') || 'Sheet'}.xlsx`;
      const copy = await create.mutateAsync({
        title: artifact.title,
        folder_id: artifact.folder_id ?? null,
        files: { [name]: { content_base64: base64(bytes) } },
      });
      router.push(artifactHref(projectId, copy.artifact_id));
    } catch {
      errorToast(t('convertFailed'));
    } finally {
      setConverting(false);
    }
  };

  // ── View ─────────────────────────────────────────────────────────────────
  const [theme, setTheme] = useState<SheetTheme>(readTheme);
  const pickTheme = (next: SheetTheme) => {
    setTheme(next);
    window.localStorage.setItem(THEME_KEY, next);
  };
  const root = useRef<HTMLDivElement>(null);
  const [findKey, setFindKey] = useState<number | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const [google, setGoogle] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      // Only while the keyboard is in the sheet (or nowhere): ⌘F in the chat beside it is the browser's own find.
      const focused = document.activeElement;
      if (focused && focused !== document.body && !root.current?.contains(focused)) return;
      if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setFindKey((n) => (n ?? 0) + 1);
      }
      if (e.key === '/') {
        e.preventDefault();
        setShortcuts(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ── Render ───────────────────────────────────────────────────────────────
  if (loadError) {
    return (
      <div className="grid flex-1 place-items-center p-6">
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button
              variant="outline"
              onClick={() => {
                setLoadError(false);
                setAttempt((n) => n + 1);
              }}
            >
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }
  const isDark = theme === 'system' ? resolvedTheme === 'dark' : theme === 'dark';
  return (
    <div
      ref={root}
      className="bg-background flex min-h-0 min-w-0 flex-1 flex-col"
      data-testid="sheet-editor"
      data-sheet-root
    >
      {editable && conflict ? (
        <div className="border-b px-3 py-2">
          <Alert variant="warning">
            <AlertMedia>
              <WarningIcon />
            </AlertMedia>
            <AlertTitle>{t('conflictTitle')}</AlertTitle>
            <AlertDescription>{t('conflict')}</AlertDescription>
            <AlertActions>
              <Button variant="outline" onClick={keepMine}>
                {t('conflictKeepMine')}
              </Button>
              <Button variant="outline" onClick={() => setConfirmReload(true)}>
                {t('conflictReload')}
              </Button>
            </AlertActions>
          </Alert>
        </div>
      ) : null}
      <SheetFormulaBar controller={controller} editable={editable} ready={ready}>
        <SheetViewMenu
          controller={controller}
          editable={editable}
          theme={theme}
          onTheme={pickTheme}
          onFind={() => setFindKey((n) => (n ?? 0) + 1)}
          onShortcuts={() => setShortcuts(true)}
        />
      </SheetFormulaBar>
      <div className="relative min-h-0 flex-1">
        {!file ? (
          <div className="grid h-full place-items-center">
            <Loading className="size-4" />
          </div>
        ) : (
          <XlsxViewer
            controller={controller}
            className="h-full min-h-0 min-w-0"
            height="100%"
            isDark={isDark}
            readOnly={!editable}
            rounded={false}
            showDefaultToolbar={false}
            showImages
            loadingState={
              <div className="grid h-full place-items-center">
                <Loading className="size-4" />
              </div>
            }
            errorState={
              <div className="grid h-full place-items-center p-6">
                <ErrorState
                  size="sm"
                  title={t('loadError')}
                  action={
                    <Button
                      variant="outline"
                      onClick={() => {
                        setLoadError(false);
                        setAttempt((n) => n + 1);
                      }}
                    >
                      {t('retry')}
                    </Button>
                  }
                />
              </div>
            }
          />
        )}
        {findKey !== null && ready ? (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex justify-end px-3">
            <SheetFind
              controller={controller}
              editable={editable}
              focusKey={findKey}
              onClose={() => setFindKey(null)}
            />
          </div>
        ) : null}
        {editable && ready ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex flex-col items-center gap-2 px-3 pb-3">
            <SheetBlankActions
              controller={controller}
              engine={loadedEngine}
              format={format}
              onReplace={replaceFile}
              onAskOpen={chatOpen ? null : () => setAskOpen(true)}
              onGoogle={() => setGoogle(true)}
            />
            {/* The prompt bar takes the toolbar's width: the column is as wide as its widest row. */}
            <div className="flex max-w-full flex-col items-stretch gap-2">
              {askOpen && !chatOpen ? (
                <SheetAskBar controller={controller} onAsk={onAsk} onClose={() => setAskOpen(false)} />
              ) : null}
              <SheetToolbar
                controller={controller}
                format={format}
                askOpen={askOpen && !chatOpen}
                onAskOpen={setAskOpen}
                chatOpen={chatOpen}
              />
            </div>
          </div>
        ) : null}
      </div>
      <SheetTabsBar
        controller={controller}
        editable={editable}
        format={format}
        ready={ready}
        engine={loadedEngine}
        onReplace={replaceFile}
        onGoogle={() => setGoogle(true)}
        onConvert={() => void convert()}
      />
      <GoogleSheetImportDialog
        open={google}
        onOpenChange={setGoogle}
        onImport={(url) => onAsk({ text: t('googlePrompt', { url }), range: null })}
      />
      <SheetShortcutsDialog open={shortcuts} onOpenChange={setShortcuts} />
      <ConfirmDialog
        open={confirmReload && conflict}
        onOpenChange={setConfirmReload}
        title={t('conflictReloadTitle')}
        description={t('conflictReloadHint')}
        confirmLabel={t('conflictReload')}
        onConfirm={() => {
          setConfirmReload(false);
          onReload();
        }}
      />
    </div>
  );
}
