'use client';

import { cn } from '@kortix/ui';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import { useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';

import { closeTheLid } from '@/features/marketing/stories/close-the-lid/content';
import { goHome } from '@/features/marketing/stories/go-home/content';
import { houseRecipes } from '@/features/marketing/stories/house-recipes/content';
import { oneTable } from '@/features/marketing/stories/one-table/content';
import { ownRoof } from '@/features/marketing/stories/own-roof/content';
import {
  getStory,
  STORIES,
  storiesIndex,
  storyPoster,
  type StorySlug,
} from '@/features/marketing/stories/registry';
import { someday } from '@/features/marketing/stories/someday/content';
import { theMeter } from '@/features/marketing/stories/the-meter/content';

import { STORY_SCENES } from '../film/films/stories/scenes';
import { StoryScene } from '../film/films/stories/story-scene';
import { CARD_SIZE } from './registry';

type StoryCardDef = {
  /** The story time of the still. */
  t: number;
  /** The story's first two lines: the words that open the page. */
  lines: readonly [string, string];
  /** The theme the words take over this still. */
  theme: 'dark' | 'light';
  /**
   * The stage, in card px. A stage wider than the card moves the art right,
   * away from the words; `zoom` below 1 draws the scene on a larger stage and
   * scales it down, so the art takes less of the card.
   */
  stage?: { width?: number; zoom?: number };
  /** A shade of the stage's own background behind the words, where the art fills the frame. */
  shade?: boolean;
};

const opening = (c: { captions: readonly { line: string }[] }) =>
  [c.captions[0].line, c.captions[1].line] as const;

const STORY_CARDS: Record<StorySlug, StoryCardDef> = {
  'go-home': { t: 1.2, lines: opening(goHome), theme: 'dark', stage: { width: 1700 } },
  'close-the-lid': {
    t: 1.5,
    lines: opening(closeTheLid),
    theme: 'dark',
    stage: { width: 1800, zoom: 0.8 },
    shade: true,
  },
  someday: { t: 4.5, lines: opening(someday), theme: 'dark', stage: { width: 2000 }, shade: true },
  'one-table': {
    t: 0.3,
    lines: opening(oneTable),
    theme: 'light',
    stage: { width: 1800, zoom: 0.8 },
  },
  'own-roof': {
    t: 1.5,
    lines: opening(ownRoof),
    theme: 'dark',
    stage: { width: 2100 },
    shade: true,
  },
  'house-recipes': {
    t: 0.3,
    lines: opening(houseRecipes),
    theme: 'dark',
    stage: { width: 2340, zoom: 0.7 },
    shade: true,
  },
  'the-meter': {
    t: 2.45,
    lines: opening(theMeter),
    theme: 'dark',
    stage: { width: 1900 },
    shade: true,
  },
};

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="relative overflow-hidden" style={{ width: CARD_SIZE.w, height: CARD_SIZE.h }}>
      {children}
    </div>
  );
}

function StoryCard({ slug }: { slug: StorySlug }) {
  const params = useSearchParams();
  const def = STORY_CARDS[slug];
  const scene = STORY_SCENES[slug];
  const story = getStory(slug);
  const t = Number(params.get('t') ?? def.t);
  const width = Number(params.get('w') ?? def.stage?.width ?? CARD_SIZE.w);
  const zoom = Number(params.get('zoom') ?? def.stage?.zoom ?? 1);
  return (
    <Frame>
      <div
        className="absolute top-0 left-0 origin-top-left"
        style={{ width: width / zoom, height: CARD_SIZE.h / zoom, transform: `scale(${zoom})` }}
      >
        {/* The status line (clock, battery) is too small to read on a card. */}
        <StoryScene
          make={scene.make}
          t={t}
          art={scene.art()}
          stageClass={cn(scene.stageClass, '[&>[data-part=status]]:hidden')}
          captionTop={CARD_SIZE.h}
        />
      </div>
      <div className={cn('absolute inset-0 flex flex-col p-16', def.theme === 'dark' && 'dark')}>
        {def.shade ? (
          <div
            aria-hidden
            className="from-background via-background/75 absolute inset-y-0 left-0 w-3/5 bg-linear-to-r to-transparent"
          />
        ) : null}
        <KortixLogo variant="brandmark" size={26} className="text-foreground relative self-start" />
        <div className="relative mt-auto mb-20 max-w-[34rem]">
          <p className="text-foreground text-6xl font-medium tracking-tight text-balance">
            {def.lines[0]} <span className="text-muted-foreground">{def.lines[1]}</span>
          </p>
          <p className="text-muted-foreground mt-6 text-2xl">{story.title}</p>
        </div>
      </div>
    </Frame>
  );
}

/**
 * The index card: the page's heading, set as the story cards set their lines,
 * beside the stills the index shows, in the index's own bordered grid.
 */
function IndexCard() {
  const [lead, rest] = storiesIndex.heading.split(/(?<=,) /);
  return (
    <Frame>
      <div className="dark bg-background absolute inset-0">
        <div className="absolute inset-y-0 left-0 flex flex-col p-16">
          <KortixLogo variant="brandmark" size={26} className="text-foreground self-start" />
          <p className="text-foreground mt-auto mb-20 text-5xl font-medium tracking-tight">
            {lead}
            {rest ? <span className="text-muted-foreground block">{rest}</span> : null}
          </p>
        </div>
        <ul className="bg-border border-border absolute inset-y-12 right-12 grid aspect-[16/15] grid-cols-2 gap-px overflow-hidden rounded-lg border">
          {STORIES.map((s) => (
            <li key={s.slug} className="bg-background relative">
              {/* eslint-disable-next-line @next/next/no-img-element -- a fixed-size render, not a page image */}
              <img
                src={storyPoster(s.slug)}
                alt=""
                className="absolute inset-0 size-full object-cover"
              />
            </li>
          ))}
        </ul>
      </div>
    </Frame>
  );
}

export function Card({ slug }: { slug: string }) {
  if (slug === 'index') return <IndexCard />;
  return <StoryCard slug={slug as StorySlug} />;
}
