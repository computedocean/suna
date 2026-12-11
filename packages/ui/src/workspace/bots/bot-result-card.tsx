'use client';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { FileAnnotationsProvider } from '../../files/viewer/file-annotations';
// The runtime binding: the live workspace's files, the same reads the panel's preview makes.
import { FileContentRenderer } from '../../files/runtime/components/file-content-renderer';
import { getFileCategory, type FileCategory } from '../../files/viewer/preview-policy';
import { useNearViewport } from '../../hooks/use-near-viewport';
import { shownResultDetail, shownResultGlyph, type BotMediaItem } from './bot-media';

type FileResult = Extract<BotMediaItem, { kind: 'file' }>;

/**
 * The kinds whose first page reads at card size. Others show their type glyph.
 * Never `html`: its page is a live document that runs its own scripts, so it
 * runs only when the person opens the file.
 */
const PAGED: ReadonlySet<FileCategory> = new Set(['code', 'text', 'pdf', 'docx', 'pptx', 'xlsx', 'csv', 'image']);

/** The page is the document at this zoom: a 220px page lays it out at ~490px, like a narrow window. */
const PAGE_SCALE = 0.45;
const noAnnotations = () => [];

/**
 * A file the Bot made, as a card: its first page on a muted tile, then its
 * title and kind. The whole card opens the file in the right panel. Hover
 * lifts the page 4px; a press sinks the card. Every card has one size, so a
 * reply with three files reads as one row of equal tiles.
 */
export function BotFileCard({ result, shape, onOpen }: { result: FileResult; shape?: string; onOpen: (path: string) => void }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const paged = PAGED.has(getFileCategory(result.path));
  const open = () => onOpen(result.path);
  // A div, not a <button>: the page preview inside renders the file's own
  // controls (a checklist's checkboxes are buttons), and a button may not hold one.
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={open}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        open();
      }}
      aria-label={`${t.raw('text324b134f57c7')} ${result.name}`}
      className={cn(
        'group/file bg-background focus-visible:ring-ring flex w-full min-w-0 cursor-pointer flex-col overflow-hidden rounded-2xl border text-left outline-none focus-visible:ring-2',
        'transition-[background-color,transform] duration-(--duration-fast) ease-out hover:bg-hover motion-safe:active:scale-[0.98]',
        shape,
      )}
    >
      <div className="bg-muted relative aspect-[16/10] w-full overflow-hidden">
        {paged ? (
          <FilePage path={result.path} glyph={shownResultGlyph(result, 'size-6')} />
        ) : (
          <div className="text-muted-foreground grid h-full place-items-center">{shownResultGlyph(result, 'size-6')}</div>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2.5 border-t px-3 py-2.5">
        <span className="text-muted-foreground shrink-0">{shownResultGlyph(result)}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-foreground truncate text-sm">{result.name}</span>
          <span className="text-muted-foreground truncate text-xs">{shownResultDetail(result)}</span>
        </span>
      </div>
    </div>
  );
}

/**
 * The file's first page: the Files viewer's own renderer, zoomed out and inert.
 * It reads the file once the card nears the viewport. The page runs past the
 * tile's bottom edge, so lifting it on hover never shows a gap under it.
 */
function FilePage({ path, glyph }: { path: string; glyph: React.ReactNode }) {
  const [nearRef, near] = useNearViewport<HTMLDivElement>();
  return (
    <div
      ref={nearRef}
      className="bg-background absolute inset-x-[11%] top-[11%] -bottom-2 overflow-hidden rounded-t-lg border border-b-0 transition-transform duration-(--duration-fast) ease-out motion-safe:group-hover/file:-translate-y-1"
    >
      {near ? (
        <div
          // A picture, not a viewer: no toolbar, no keyboard stop, no pointer.
          className="pointer-events-none absolute top-0 left-0 origin-top-left select-none [&_[data-viewer-toolbar]]:hidden [&_[role=toolbar]]:hidden [&_aside]:hidden [&_button]:hidden"
          style={{ transform: `scale(${PAGE_SCALE})`, width: `${100 / PAGE_SCALE}%`, height: `${100 / PAGE_SCALE}%` }}
          inert
          aria-hidden
        >
          <FileAnnotationsProvider diagnosticsFor={noAnnotations}>
            <FileContentRenderer
              filePath={path}
              readOnly
              showHeader={false}
              fitOnOpen
              className="h-full"
              errorFallback={() => <div className="text-muted-foreground grid h-full place-items-center [&_svg]:size-16">{glyph}</div>}
            />
          </FileAnnotationsProvider>
        </div>
      ) : null}
    </div>
  );
}
