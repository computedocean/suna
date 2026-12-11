'use client';

/**
 * Videos that play in Present. The slide runs in a frame without scripts, and a frame inside it
 * would inherit that sandbox, so the players sit over the slide in this page instead: a video
 * embed (`data-kind="video" data-src`) gets its YouTube or Vimeo player, and an uploaded
 * `<video>` gets a copy with controls. Only on the slide on screen; a new slide drops them.
 */

import { useEffect, useState, type RefObject } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useDeck } from './deck-context';
import { parseVideoUrl } from './deck-insert';
import { stageSlide } from './deck-stage-dom';

interface Media {
  key: string;
  kind: 'embed' | 'video';
  src: string;
  poster: string | null;
  box: { x: number; y: number; w: number; h: number };
}

/** The players of a slide's videos, in slide pixels. */
function readMedia(doc: Document, slideId: string): Media[] {
  const slide = stageSlide(doc, slideId);
  if (!slide) return [];
  const origin = slide.getBoundingClientRect();
  const out: Media[] = [];
  slide.querySelectorAll<HTMLElement>('video, [data-kind="video"]').forEach((el, i) => {
    if (el.closest('aside.notes')) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const box = { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
    const key = `${el.getAttribute('data-el') ?? i}`;
    const dataSrc = el.getAttribute('data-src');
    // Only a YouTube or Vimeo player, whatever the deck's own attribute says.
    const embed = dataSrc ? parseVideoUrl(dataSrc) : null;
    if (embed) {
      out.push({ key, kind: 'embed', src: `${embed.embed}?rel=0`, poster: null, box });
      return;
    }
    if (el.localName.toLowerCase() === 'video') {
      const src = (el as HTMLVideoElement).currentSrc || el.getAttribute('src');
      if (src) out.push({ key, kind: 'video', src, poster: el.getAttribute('poster'), box });
    }
  });
  return out;
}

export function PresentMedia({
  frame,
  loaded,
  slideId,
  scale,
}: {
  frame: RefObject<HTMLIFrameElement | null>;
  loaded: boolean;
  slideId: string | null;
  scale: number;
}) {
  const t = useTranslations('artifacts.deck.insert');
  const deck = useDeck((s) => s.deck);
  const [media, setMedia] = useState<Media[]>([]);

  useEffect(() => {
    const doc = loaded ? frame.current?.contentDocument : null;
    // After the frame has laid the slide out.
    const raf = requestAnimationFrame(() => setMedia(doc && slideId ? readMedia(doc, slideId) : []));
    return () => cancelAnimationFrame(raf);
  }, [frame, loaded, slideId, deck]);

  if (!scale) return null;
  return (
    <>
      {media.map((m) => (
        <div
          key={`${slideId}:${m.key}`}
          data-present-controls
          data-testid="present-media"
          className="absolute bg-black"
          style={{ left: m.box.x * scale, top: m.box.y * scale, width: m.box.w * scale, height: m.box.h * scale }}
        >
          {m.kind === 'embed' ? (
            <iframe
              src={m.src}
              title={t('videoTitle')}
              sandbox="allow-scripts allow-same-origin allow-presentation"
              allow="autoplay; fullscreen; picture-in-picture"
              allowFullScreen
              className="size-full border-0"
            />
          ) : (
            <video
              src={m.src}
              poster={m.poster ?? undefined}
              controls
              playsInline
              className="size-full object-contain"
            />
          )}
        </div>
      ))}
    </>
  );
}
