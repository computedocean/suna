'use client';

import { Button } from '@kortix/ui/button';
import {
  ArtifactFileView,
  ArtifactFrame,
  ArtifactPptxView,
  SLIDE_STAGE,
  artifactDownloads,
  downloadArtifactFile,
  type ArtifactPptxPresenter,
} from '@kortix/ui/artifacts';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { DownloadSimpleIcon, PlayIcon } from '@phosphor-icons/react';
import { createContext, useContext, useRef, type ReactNode, type RefObject } from 'react';

import { relativeTime } from '@/features/artifacts/artifact-meta';
import { DOWNLOAD_FORMAT_ICON } from '@/features/artifacts/download-format';
import { useLocale, useTranslations } from '@/i18n/use-translations';

/** "Updated 3 hours ago": the header's one line of meta. Read where it renders, so a cached page never lies. */
export function PublicArtifactUpdated({ at }: { at: string }) {
  const t = useTranslations('artifacts');
  const locale = useLocale();
  return <span suppressHydrationWarning>{t('updated', { time: relativeTime(at, locale) })}</span>;
}

/** A public file artifact (a deck, a sheet, a PDF): the Files viewer over its public content URL. */
export function PublicArtifactFile({ contentUrl, entry }: { contentUrl: string; entry: string }) {
  return (
    <div className="absolute inset-0">
      <ArtifactFileView viewUrl={contentUrl} entry={entry} />
    </div>
  );
}

const PptxPresenterContext = createContext<RefObject<ArtifactPptxPresenter | null> | null>(null);

/** A public `.pptx`: the header's Present and the slides below share one presenter. */
export function PublicPptxProvider({ children }: { children: ReactNode }) {
  const presenter = useRef<ArtifactPptxPresenter | null>(null);
  return <PptxPresenterContext.Provider value={presenter}>{children}</PptxPresenterContext.Provider>;
}

/** The header's Present for a `.pptx`: full screen, one slide at a time. */
export function PublicPptxPresent() {
  const t = useTranslations('artifacts.deck');
  const presenter = useContext(PptxPresenterContext);
  return (
    <Button onClick={() => presenter?.current?.present()} data-testid="pptx-present">
      <PlayIcon weight="fill" aria-hidden />
      <span className="max-sm:sr-only">{t('present')}</span>
    </Button>
  );
}

/** A public `.pptx` as slides: the PowerPoint viewer, presented from the header. */
export function PublicPptxView({ contentUrl, entry }: { contentUrl: string; entry: string }) {
  const presenter = useContext(PptxPresenterContext);
  return (
    <div className="absolute inset-0">
      <ArtifactPptxView viewUrl={contentUrl} entry={entry} presenterRef={presenter ?? undefined} />
    </div>
  );
}

/** A public HTML deck: laid out at 1920 × 1080 and scaled to fit, as in the app. */
export function PublicArtifactDeck({ contentUrl, title, frameKey }: { contentUrl: string; title: string; frameKey: string }) {
  return <ArtifactFrame frameKey={frameKey} src={contentUrl} title={title} className="absolute inset-0" stage={SLIDE_STAGE} referrerPolicy="no-referrer" />;
}

/**
 * The share bar's Download: each document as it is, in one click. A deck with
 * a PDF copy offers both, as the app's viewer does. A page bundle offers none:
 * its index.html alone opens broken.
 */
export function PublicArtifactDownload({
  contentUrl,
  entry,
  files,
}: {
  contentUrl: string;
  entry: string;
  /** The artifact's top-level file names; older servers send none. */
  files?: string[];
}) {
  const t = useTranslations('artifacts');
  const downloads = artifactDownloads({ entry, files: (files ?? [entry]).map((path) => ({ path })) });
  const button = (onClick?: () => void) => (
    <Button variant="secondary" onClick={onClick}>
      <DownloadSimpleIcon className="size-3.5" aria-hidden />
      {/* A phone keeps the title room: the glyph alone, the name for screen readers. */}
      <span className="max-sm:sr-only">{t('download')}</span>
    </Button>
  );
  const [only] = downloads;
  if (!only) return null;
  if (downloads.length === 1) {
    return (
      <Hint label={t(`downloadAs.${only.format}`)} side="bottom">
        {button(() => downloadArtifactFile(contentUrl, only.path))}
      </Hint>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button()}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {downloads.map((download) => {
          const Glyph = DOWNLOAD_FORMAT_ICON[download.format];
          return (
            <DropdownMenuItem key={download.path} onSelect={() => downloadArtifactFile(contentUrl, download.path)}>
              <Glyph /> {t(`downloadAs.${download.format}`)}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
