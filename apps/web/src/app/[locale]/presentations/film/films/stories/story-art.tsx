'use client';

/**
 * Each story's stage children, as its scroll page renders them: canvases and
 * props with their `data-part` names. They live in a client module because
 * the props import client-only code (icons); the film definitions in
 * `index.tsx` are read on the server too.
 */
import {
  ArrivalPhone,
  LaptopScreen,
  LidShades,
} from '@/features/marketing/stories/art/close-the-lid-props';
import {
  MorningPhone,
  OutcomePrompt,
  Spark,
  StageShades,
} from '@/features/marketing/stories/art/go-home-props';
import { GoHomeRoom } from '@/features/marketing/stories/art/go-home-room';
import { RecipeShades } from '@/features/marketing/stories/art/house-recipes-props';
import {
  ApprovalCard,
  FloorScrim,
  ReachingHand,
  TableMessages,
} from '@/features/marketing/stories/art/one-table-props';
import { RoofShades } from '@/features/marketing/stories/art/own-roof-props';
import { SomedayShades } from '@/features/marketing/stories/art/someday-props';
import {
  ChatPhone,
  MeterCab,
  MeterShades,
} from '@/features/marketing/stories/art/the-meter-props';
import { closeTheLid } from '@/features/marketing/stories/close-the-lid/content';
import { goHome } from '@/features/marketing/stories/go-home/content';
import { oneTable } from '@/features/marketing/stories/one-table/content';
import { theMeter } from '@/features/marketing/stories/the-meter/content';

export { DawnGlow } from '@/features/marketing/stories/art/close-the-lid-props';
export { MorningGlow } from '@/features/marketing/stories/art/go-home-props';
export { HearthShade } from '@/features/marketing/stories/art/house-recipes-props';
export { PaperGlow } from '@/features/marketing/stories/art/one-table-props';
export { RoofNightGlow } from '@/features/marketing/stories/art/own-roof-props';
export { SomedayGlow } from '@/features/marketing/stories/art/someday-props';
export { MeterNightGlow } from '@/features/marketing/stories/art/the-meter-props';

export function GoHomeArt() {
  return (
    <>
      <canvas data-part="city" aria-hidden className="absolute inset-0 block size-full" />
      <div data-part="room" aria-hidden className="invisible absolute inset-0 opacity-0">
        <GoHomeRoom cards={goHome.cards} />
      </div>
      <StageShades />
      <OutcomePrompt />
      <Spark />
      <MorningPhone copy={goHome.phone} />
    </>
  );
}

export function CloseTheLidArt() {
  return (
    <>
      <canvas data-part="night" aria-hidden className="absolute inset-0 block size-full" />
      <LidShades />
      <LaptopScreen copy={closeTheLid.run} />
      <ArrivalPhone copy={closeTheLid.phone} />
    </>
  );
}

export function SomedayArt() {
  return (
    <>
      <canvas data-part="kitchen" aria-hidden className="absolute inset-0 block size-full" />
      <SomedayShades />
    </>
  );
}

export function OneTableArt() {
  return (
    <>
      <canvas data-part="floor" aria-hidden className="absolute inset-0 block size-full" />
      <TableMessages messages={oneTable.messages} />
      <ApprovalCard copy={oneTable.approval} />
      <ReachingHand />
      <FloorScrim />
    </>
  );
}

export function OwnRoofArt() {
  return (
    <>
      <canvas data-part="house" aria-hidden className="absolute inset-0 block size-full" />
      <RoofShades />
    </>
  );
}

export function HouseRecipesArt() {
  return (
    <>
      <canvas data-part="table" aria-hidden className="absolute inset-0 block size-full" />
      <RecipeShades />
    </>
  );
}

export function TheMeterArt() {
  return (
    <>
      <MeterCab copy={theMeter} />
      <MeterShades />
      <ChatPhone copy={theMeter.phone} />
    </>
  );
}
