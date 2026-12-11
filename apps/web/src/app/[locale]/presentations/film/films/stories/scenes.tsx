import { createCloseTheLidScene } from '@/features/marketing/stories/art/close-the-lid-scene';
import { createGoHomeScene } from '@/features/marketing/stories/art/go-home-scene';
import {
  createHouseRecipesScene,
  HOUSE_RECIPES_STAGE,
} from '@/features/marketing/stories/art/house-recipes-scene';
import {
  createOneTableScene,
  ONE_TABLE_STAGE,
} from '@/features/marketing/stories/art/one-table-scene';
import { createOwnRoofScene } from '@/features/marketing/stories/art/own-roof-scene';
import { createSomedayScene } from '@/features/marketing/stories/art/someday-scene';
import {
  createTheMeterScene,
  THE_METER_STAGE,
} from '@/features/marketing/stories/art/the-meter-scene';
import { goHome } from '@/features/marketing/stories/go-home/content';
import { houseRecipes } from '@/features/marketing/stories/house-recipes/content';
import { oneTable } from '@/features/marketing/stories/one-table/content';
import { ownRoof } from '@/features/marketing/stories/own-roof/content';
import type { StorySlug } from '@/features/marketing/stories/registry';
import { someday } from '@/features/marketing/stories/someday/content';
import { theMeter } from '@/features/marketing/stories/the-meter/content';
import type { ReactNode } from 'react';

import {
  CloseTheLidArt,
  GoHomeArt,
  HouseRecipesArt,
  OneTableArt,
  OwnRoofArt,
  SomedayArt,
  TheMeterArt,
} from './story-art';
import type { MakeScene } from './story-scene';

/**
 * Each story's scene as the scroll page builds it: the factory, the stage
 * children and the stage class. The story films and the share cards
 * (`presentations/card`) both mount these, so every frame and every card is
 * the page's own picture.
 */
export type StorySceneDef = {
  make: MakeScene;
  art: () => ReactNode;
  stageClass?: string;
};

export const STORY_SCENES: Record<StorySlug, StorySceneDef> = {
  'go-home': {
    make: (part, parts, onTheme) =>
      createGoHomeScene(part, parts, { outcome: goHome.outcome, onTheme }),
    art: () => <GoHomeArt />,
  },
  'close-the-lid': {
    make: (part, parts, onTheme) => createCloseTheLidScene(part, parts, { onTheme }),
    art: () => <CloseTheLidArt />,
  },
  someday: {
    make: (part, parts, onTheme) => createSomedayScene(part, parts, { copy: someday, onTheme }),
    art: () => <SomedayArt />,
  },
  'one-table': {
    make: (part, parts, onTheme) =>
      createOneTableScene(part, parts, { copies: oneTable.copies, onTheme }),
    art: () => <OneTableArt />,
    stageClass: ONE_TABLE_STAGE,
  },
  'own-roof': {
    // The story is night throughout: its words take the dark tokens.
    make: (part, parts) => createOwnRoofScene(part, parts, { art: ownRoof.art }),
    art: () => <OwnRoofArt />,
  },
  'house-recipes': {
    make: (part, parts, onTheme) =>
      createHouseRecipesScene(part, parts, { copy: houseRecipes, onTheme }),
    art: () => <HouseRecipesArt />,
    stageClass: HOUSE_RECIPES_STAGE,
  },
  'the-meter': {
    // Night throughout: its words take the dark tokens.
    make: (part, parts) => createTheMeterScene(part, parts, { copy: theMeter }),
    art: () => <TheMeterArt />,
    stageClass: THE_METER_STAGE,
  },
};
