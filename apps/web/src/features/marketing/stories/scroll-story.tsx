'use client';

import { cn } from '@kortix/ui';
import { type CSSProperties, type ReactNode, type Ref, useEffect, useRef } from 'react';

import Link from '@/components/site-link';
import { track } from '@/lib/track';

import { STORY_PROGRESS_EVENT, type StoryProgressDetail } from './engine/scroll-story';
import { storyPrivacy, type StorySlug } from './registry';
import { StoryActions, StoryBar, type StoryLead } from './story-chrome';

export type StoryTheme = 'dark' | 'light';

/** The words every story carries. Each story keeps its own in `<slug>/content.ts`. */
export type StoryCopy = {
  /**
   * One small line above the first caption that names what the story is about
   * ("A short story about AI for the whole team."). It is server-rendered and
   * visible on the first screen, so a visitor from an ad, and the ad's crawler,
   * read the category before the story starts.
   */
  kicker: string;
  /**
   * One line per beat, in story order. The timeline says when each shows. The
   * first caption is visible in the server HTML, so its timeline entry must
   * cover t = 0 (start it at -1).
   */
  captions: readonly { line: string; sub?: string }[];
  /** The last frame: the title (the page's h1) and one line under it, above the actions. */
  final: { title: string; lead: string };
  hint: string;
};

/**
 * The frame every scroll story shares: a section `screens + 1` viewports tall
 * whose stage sticks to the viewport, the bar, the captions, the progress
 * dots, a status line (bottom left, the scene writes it), a quiet Privacy
 * link (bottom right), and the last frame with both actions. Nothing follows
 * the story: no site footer, so the last frame and its two actions are where
 * the page ends. The story puts its art in
 * `children`, under the captions, and mounts its scene on `ref` with
 * `mountScrollStory` (engine/scroll-story.ts), which looks these parts up by
 * `data-part`.
 *
 * `theme` paints the words and buttons: `dark` takes the dark tokens, `light`
 * the light ones, whatever the visitor's own theme.
 */
export function ScrollStory({
  ref,
  slug,
  label,
  screens,
  copy,
  theme,
  lead,
  finalBackdrop,
  className,
  children,
}: {
  ref: Ref<HTMLElement>;
  slug: StorySlug;
  /** The section's accessible name, e.g. "Tonight, go home: a short story". */
  label: string;
  /** Screens of scroll: the timeline's `screens`. */
  screens: number;
  copy: StoryCopy;
  theme: StoryTheme;
  /** The action the story leads with; "Sign up" when unset. */
  lead?: StoryLead;
  /** Drawn behind the last frame's words, so they read over the scene. */
  finalBackdrop?: ReactNode;
  /**
   * The story's backdrop color, e.g. `bg-[#1a1511]`: what shows before the
   * scene paints. The stage and the section behind it both take it.
   */
  className?: string;
  children: ReactNode;
}) {
  // The engine marks 25, 50, 75 and 100 percent on the section; it bubbles here.
  const frame = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const report = (e: Event) => {
      const { percent } = (e as CustomEvent<StoryProgressDetail>).detail;
      track('story_progress', { story: slug, percent });
    };
    el.addEventListener(STORY_PROGRESS_EVENT, report);
    return () => el.removeEventListener(STORY_PROGRESS_EVENT, report);
  }, [slug]);

  return (
    <div
      ref={frame}
      className={cn(theme === 'dark' && 'dark')}
      data-theme-preview={theme === 'light' ? 'pure-light' : undefined}
    >
      {/* The stage is one small viewport (svh) tall, so its bottom row stays
          above a phone's browser toolbar. When iOS Safari hides that toolbar
          on scroll, the screen grows to the large viewport and the strip
          under the stage shows this section. It takes the stage's backdrop,
          not the page's: a light-theme visitor saw a white bar there. */}
      <section
        ref={ref}
        aria-label={label}
        style={{ '--story-screens': screens + 1 } as CSSProperties}
        className={cn(
          'bg-background duration-slower relative h-[calc(var(--story-screens)*100vh)] transition-colors supports-[height:100svh]:h-[calc(var(--story-screens)*100svh)]',
          className,
        )}
      >
        <div
          data-part="stage"
          className={cn('bg-background sticky top-0 h-svh overflow-hidden', className)}
        >
          <StoryBar source={`story-${slug}`} lead={lead} />
          {children}

          <ol className="m-0 list-none p-0">
            {copy.captions.map((c, i) => (
              <li
                key={c.line}
                data-part="caption"
                className={cn(
                  'pointer-events-none absolute inset-x-4 bottom-20 mx-auto max-w-3xl text-center sm:bottom-24',
                  i > 0 && 'opacity-0',
                )}
              >
                {i === 0 ? (
                  <p className="text-muted-foreground duration-slower mb-3 text-sm text-balance transition-colors md:text-base">
                    {copy.kicker}
                  </p>
                ) : null}
                <p className="text-foreground duration-slower text-3xl font-medium tracking-tight text-balance transition-colors md:text-5xl">
                  {c.line}
                </p>
                {c.sub ? (
                  <p className="text-muted-foreground duration-slower mt-3 text-base text-balance transition-colors md:text-lg">
                    {c.sub}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>

          <div
            data-part="final"
            inert
            className="invisible absolute inset-x-4 top-1/3 isolate mx-auto max-w-3xl -translate-y-1/2 text-center opacity-0"
          >
            {finalBackdrop}
            <h1 className="text-foreground text-5xl font-medium tracking-tight text-balance md:text-7xl">
              {copy.final.title}
            </h1>
            <p className="text-muted-foreground mx-auto mt-4 max-w-md text-base text-balance md:text-lg">
              {copy.final.lead}
            </p>
            <StoryActions
              source={`story-${slug}`}
              place="end"
              lead={lead}
              className="mt-7 flex-col justify-center sm:flex-row"
            />
          </div>

          <span
            data-part="status"
            aria-hidden
            className="text-muted-foreground absolute bottom-5 left-4 text-sm whitespace-nowrap tabular-nums sm:left-6"
          />
          <Link
            href={storyPrivacy.href}
            className="text-muted-foreground hover:text-foreground duration-normal absolute right-4 bottom-5 text-sm transition-colors sm:right-6"
          >
            {storyPrivacy.label}
          </Link>
          <span
            data-part="hint"
            className="text-muted-foreground pointer-events-none absolute bottom-5 left-1/2 -translate-x-1/2 text-sm whitespace-nowrap"
          >
            {copy.hint}{' '}
            <span data-arrow className="inline-block">
              ↓
            </span>
          </span>
          <div
            aria-hidden
            className="absolute top-1/2 right-2 grid -translate-y-1/2 gap-2.5 sm:right-4"
          >
            {Array.from({ length: copy.captions.length + 1 }, (_, i) => (
              <i
                key={i}
                data-part="dot"
                className="bg-muted-foreground data-[on=true]:bg-foreground duration-normal block size-1.5 rounded-full opacity-40 transition-[opacity,background-color] data-[on=true]:opacity-100"
              />
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
