'use client';

/**
 * A `file` artifact (a .pptx, .xlsx, .csv, .pdf or .docx in Files) opened in
 * the Files viewer: the same renderers, over the artifact's signed content URL
 * instead of a Drive path. The URL is the credential (it carries a signed
 * token, valid 12 h), so the bytes come with no login: the app viewer, a
 * session card and the public page all read them the same way.
 */

import { artifactFileUrl } from '@kortix/sdk';
import { useQuery } from '@tanstack/react-query';
import type { PowerPointViewerHandle, ViewerMode } from 'pptx-react-viewer';
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';

import { cn } from '../lib/utils';
import { FileAnnotationsProvider } from '../files/viewer/file-annotations';
import { FileContentRenderer } from '../files/viewer/file-content-renderer';
import {
  FileSourceProvider,
  type BinaryBlobResult,
  type FileContentResult,
  type FileSource,
} from '../files/viewer/file-source';
import { useNearViewport } from '../hooks/use-near-viewport';
import { blobToFileContent, typedDriveBlob } from '../internal/files/session-drive-files';
import Loading from '../primitives/loading';

/**
 * The artifact's signed content URL (`version.view_url`, or a public
 * `content_url`) and the entry's revision. The current view URL stays the
 * same for hours across saves, so the revision keys the cached bytes.
 */
const ArtifactFilesContext = createContext<{ viewUrl: string; revision?: string } | null>(null);

/**
 * Save one file of the artifact. The server answers `?download=1` with an
 * attachment, so the browser saves it and stays on the page.
 */
export function downloadArtifactFile(viewUrl: string, path: string): void {
  const a = document.createElement('a');
  a.href = artifactFileUrl(viewUrl, path, { download: true });
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** One file's bytes, typed from its name (the viewer picks its renderer by type). */
function useArtifactBlob(path: string | null) {
  const files = useContext(ArtifactFilesContext);
  return useQuery({
    queryKey: ['artifact-file', files?.viewUrl, files?.revision, path],
    queryFn: async ({ signal }) => {
      const response = await fetch(artifactFileUrl(files!.viewUrl, path!), { signal, credentials: 'omit' });
      if (!response.ok) throw new Error(`Could not read ${path} (${response.status})`);
      return typedDriveBlob(await response.blob(), path!);
    },
    enabled: !!files && !!path,
    staleTime: Infinity,
    retry: 1,
  });
}

function useArtifactFileContent(path: string | null): FileContentResult {
  const files = useContext(ArtifactFilesContext);
  const blob = useArtifactBlob(path);
  // The text or data URL the renderer reads, made once from the bytes.
  const content = useQuery({
    queryKey: ['artifact-file-content', files?.viewUrl, files?.revision, path],
    queryFn: () => blobToFileContent(blob.data!),
    enabled: !!blob.data,
    staleTime: Infinity,
  });
  return {
    data: content.data,
    isLoading: blob.isLoading || (!!blob.data && content.isLoading),
    error: blob.error ?? content.error,
    refetch: blob.refetch,
    dataUpdatedAt: blob.dataUpdatedAt,
  };
}

function useArtifactBinaryBlob(path: string | null): BinaryBlobResult {
  const blob = useArtifactBlob(path);
  const bytes = blob.data ?? null;
  // Made in an effect, not a memo, as `useSvgObjectUrl` in the Files viewer
  // does: a memo may be recomputed and dropped, and StrictMode's second effect
  // run would revoke a memoized URL that is still on screen.
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!bytes) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the URL lives exactly as long as the effect
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(bytes);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [bytes]);
  return {
    blobUrl: url,
    blob: bytes,
    isLoading: blob.isLoading,
    error: blob.error ? (blob.error instanceof Error ? blob.error.message : String(blob.error)) : null,
  };
}

function ArtifactFilesProvider({ viewUrl, revision, children }: { viewUrl: string; revision?: string; children: ReactNode }) {
  const files = useMemo(() => ({ viewUrl, revision }), [viewUrl, revision]);
  const source = useMemo<FileSource>(
    () => ({
      id: 'artifact-file',
      bytesOnly: true,
      useFileContent: useArtifactFileContent,
      useBinaryBlob: useArtifactBinaryBlob,
      download: async (path) => downloadArtifactFile(viewUrl, path),
      upload: () => Promise.reject(new Error('An artifact is saved through Files')),
    }),
    [viewUrl],
  );
  return (
    <ArtifactFilesContext.Provider value={files}>
      <FileSourceProvider value={source}>{children}</FileSourceProvider>
    </ArtifactFilesContext.Provider>
  );
}

interface ArtifactFileProps {
  viewUrl: string;
  entry: string;
  /** The artifact's `updated_at`: a save shows the new bytes, and every surface shares one read. */
  revision?: string;
  className?: string;
}

/** The artifact's entry file, read-only, filling its box. */
export function ArtifactFileView({ viewUrl, entry, revision, className }: ArtifactFileProps) {
  return (
    <ArtifactFilesProvider viewUrl={viewUrl} revision={revision}>
      <FileContentRenderer
        filePath={entry}
        readOnly
        showHeader={false}
        fitOnOpen
        className={cn('bg-background h-full', className)}
      />
    </ArtifactFilesProvider>
  );
}

const PptxRenderer = lazy(() => import('../files/renderers/pptx-renderer').then((m) => ({ default: m.PptxRenderer })));

/** Present a `.pptx` artifact: full screen, one slide at a time, Esc to leave. */
export interface ArtifactPptxPresenter {
  present(): void;
}

/**
 * A `.pptx` artifact as slides: the Files viewer's PowerPoint renderer (rail, slide, `n of N`),
 * plus `present()` for the host's Present button. Present asks for full screen on the viewer and
 * switches it to its present mode; leaving either one leaves both.
 */
export function ArtifactPptxView({
  viewUrl,
  entry,
  revision,
  className,
  presenterRef,
}: ArtifactFileProps & { presenterRef?: Ref<ArtifactPptxPresenter> }) {
  return (
    <ArtifactFilesProvider viewUrl={viewUrl} revision={revision}>
      <PptxSlides entry={entry} className={className} presenterRef={presenterRef} />
    </ArtifactFilesProvider>
  );
}

function PptxSlides({
  entry,
  className,
  presenterRef,
}: {
  entry: string;
  className?: string;
  presenterRef?: Ref<ArtifactPptxPresenter>;
}) {
  const { blob, blobUrl, error } = useArtifactBinaryBlob(entry);
  const box = useRef<HTMLDivElement>(null);
  const viewer = useRef<PowerPointViewerHandle>(null);
  // The mode to go back to when presenting ends.
  const before = useRef<ViewerMode>('preview');

  useImperativeHandle(
    presenterRef,
    () => ({
      present() {
        const v = viewer.current;
        const el = box.current;
        if (!v || !el) return;
        const mode = v.getMode();
        before.current = mode === 'present' ? 'preview' : mode;
        // Asked inside the click; a refusal keeps present mode in the page.
        void el.requestFullscreen?.().catch(() => {});
        v.setMode('present');
      },
    }),
    [],
  );

  // Esc (the browser's own) leaves full screen: leave present mode too.
  useEffect(() => {
    const onChange = () => {
      const v = viewer.current;
      if (document.fullscreenElement !== box.current && v?.getMode() === 'present') v.setMode(before.current);
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  // Present mode ended in the viewer (its own Esc): leave full screen too.
  const onModeChange = useCallback((mode: ViewerMode) => {
    if (mode !== 'present' && document.fullscreenElement && document.fullscreenElement === box.current) {
      void document.exitFullscreen().catch(() => {});
    }
  }, []);

  const name = entry.slice(entry.lastIndexOf('/') + 1);
  return (
    <div ref={box} className={cn('bg-background h-full', className)} data-testid="artifact-pptx">
      {blob ? (
        <Suspense fallback={<PptxLoading />}>
          <PptxRenderer
            blob={blob}
            binaryUrl={blobUrl}
            fileName={name}
            className="h-full"
            viewerRef={viewer}
            onModeChange={onModeChange}
          />
        </Suspense>
      ) : error ? (
        <div className="text-muted-foreground grid h-full place-items-center p-6 text-sm">{error}</div>
      ) : (
        <PptxLoading />
      )}
    </div>
  );
}

const PptxLoading = () => (
  <div className="grid h-full place-items-center">
    <Loading className="text-muted-foreground size-4" />
  </div>
);

const THUMB_SCALE = 0.25;
const noAnnotations = () => [];

/**
 * A Library card's picture of a file artifact: the same renderer, zoomed out.
 * It reads the file only once the card comes near the viewport (a Library
 * page holds hundreds of cards).
 */
export function ArtifactFileThumbnail({ viewUrl, entry, revision, className }: ArtifactFileProps) {
  const [nearRef, near] = useNearViewport<HTMLDivElement>();
  return (
    <div ref={nearRef} className={cn('bg-background relative overflow-hidden', className)}>
      {near ? (
        <div
          // The card shows the document alone: a viewer's rail and toolbar are chrome at this size.
          className="pointer-events-none absolute top-0 left-0 origin-top-left select-none [&_*]:!cursor-default [&_[role=toolbar]]:hidden [&_[data-viewer-toolbar]]:hidden [&_aside]:hidden [&_button]:hidden"
          style={{ transform: `scale(${THUMB_SCALE})`, width: `${100 / THUMB_SCALE}%`, height: `${100 / THUMB_SCALE}%` }}
          // A picture, not a viewer: no keyboard stop inside it, and the deck's thumbnail mode (pptx-viewer.css).
          inert
          data-pptx-thumb=""
          aria-hidden
        >
          <FileAnnotationsProvider diagnosticsFor={noAnnotations}>
            <ArtifactFilesProvider viewUrl={viewUrl} revision={revision}>
              <FileContentRenderer filePath={entry} readOnly showHeader={false} imageControls="none" fitOnOpen />
            </ArtifactFilesProvider>
          </FileAnnotationsProvider>
        </div>
      ) : (
        <div className="grid h-full place-items-center">
          <Loading className="text-muted-foreground size-4" />
        </div>
      )}
    </div>
  );
}
