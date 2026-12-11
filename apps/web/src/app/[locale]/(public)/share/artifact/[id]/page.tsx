import { Button } from '@kortix/ui/button';
import { ButtonGroup } from '@kortix/ui/button-group';
import type { Metadata } from 'next';

import Link from '@/components/site-link';
import { getTranslations } from '@/i18n/get-translations';
import { ARTIFACT_FRAME_ALLOW, ARTIFACT_IFRAME_SANDBOX } from '@kortix/ui/artifacts';
import { KIND_GLYPH, artifactKindOf } from '@kortix/ui/kind-glyphs';

import { PublicDeckBody, PublicDeckControls, PublicDeckProvider } from '@/features/artifacts/deck/deck-public';

import { SHARE_FILE_IFRAME_CLASS } from '../../session/[token]/share-layout';
import { ShareChrome, ShareHeader, ShareUnavailable } from '../../share-chrome';

import { loadPublicArtifact } from './public-artifact';
import {
  PublicArtifactDeck,
  PublicArtifactDownload,
  PublicArtifactFile,
  PublicArtifactUpdated,
  PublicPptxPresent,
  PublicPptxProvider,
  PublicPptxView,
} from './public-artifact-file';

type PublicArtifactRouteProps = {
  params: Promise<{ locale: string; id: string }>;
};

// Anyone with the link, and only them: never in a search index.
const ROBOTS: Metadata['robots'] = { index: false, follow: false };

export async function generateMetadata({ params }: PublicArtifactRouteProps): Promise<Metadata> {
  const { id } = await params;
  const t = await getTranslations('artifacts');
  const result = await loadPublicArtifact(id);
  if (result.kind !== 'shared') return { title: t('notFoundTitle'), robots: ROBOTS };
  const { title, description } = result.artifact;
  return {
    title,
    description: description ?? undefined,
    robots: ROBOTS,
    openGraph: { title, description: description ?? undefined, type: 'article' },
  };
}

/**
 * /share/artifact/[id] — a public artifact: the Kortix bar (symbol, title, one
 * action) above the page. The content server's CSP sandbox isolates the page
 * (see ARTIFACT_IFRAME_SANDBOX); it never runs with this site's origin.
 */
export default async function PublicArtifactPage({ params }: PublicArtifactRouteProps) {
  const { id } = await params;
  const t = await getTranslations('artifacts');
  const result = await loadPublicArtifact(id);

  if (result.kind !== 'shared') {
    return (
      <ShareUnavailable
        title={result.kind === 'busy' ? t('busyTitle') : t('notFoundTitle')}
        description={result.kind === 'busy' ? t('busyHint') : t('notFoundHint')}
        cta={<Link href="/">{t('tryKortix')}</Link>}
      />
    );
  }

  const { artifact } = result;
  const kind = artifactKindOf(artifact);
  const Glyph = KIND_GLYPH[kind];
  // A real document (.pptx, .xlsx, .pdf, …) opens in the Files viewer, with its Download beside Try Kortix.
  const file = artifact.type === 'file' && artifact.entry ? artifact.entry : null;
  // An HTML deck opens in the deck viewer: one slide at a time, the grid, and Present.
  const deck = !file && artifact.kind === 'slides';
  // A PowerPoint file opens as slides too, with the same Present.
  const pptx = !!file && /\.pptx$/i.test(file);
  const page = (
    <ShareChrome
      header={
        <ShareHeader
          title={artifact.title}
          icon={<Glyph />}
          meta={<PublicArtifactUpdated at={artifact.updated_at} />}
          actions={
            <div className="flex items-center gap-2">
              {deck ? <PublicDeckControls /> : pptx ? <PublicPptxPresent /> : null}
              <ButtonGroup>
                {artifact.entry ? (
                  <PublicArtifactDownload contentUrl={artifact.content_url} entry={artifact.entry} files={artifact.files} />
                ) : null}
                <Button variant="secondary" asChild>
                  <Link href="/">{t('tryKortix')}</Link>
                </Button>
              </ButtonGroup>
            </div>
          }
        />
      }
      sheetClassName="bg-background border-border relative min-h-0 flex-1 overflow-hidden rounded-t-lg border-x border-t"
    >
      {pptx && file ? (
        <PublicPptxView contentUrl={artifact.content_url} entry={file} />
      ) : file ? (
        <PublicArtifactFile contentUrl={artifact.content_url} entry={file} />
      ) : deck ? (
        <PublicDeckBody
          artifactId={artifact.artifact_id}
          title={artifact.title}
          fallback={
            <PublicArtifactDeck
              contentUrl={artifact.content_url}
              title={artifact.title}
              frameKey={`public:${artifact.artifact_id}:${artifact.updated_at}`}
            />
          }
        />
      ) : (
        <iframe
          src={artifact.content_url}
          title={artifact.title}
          className={SHARE_FILE_IFRAME_CLASS}
          sandbox={ARTIFACT_IFRAME_SANDBOX}
          allow={ARTIFACT_FRAME_ALLOW}
          referrerPolicy="no-referrer"
        />
      )}
    </ShareChrome>
  );
  if (deck) return <PublicDeckProvider contentUrl={artifact.content_url}>{page}</PublicDeckProvider>;
  return pptx ? <PublicPptxProvider>{page}</PublicPptxProvider> : page;
}
