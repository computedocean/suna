'use client';

import { useEffect, useRef } from 'react';

import { ChatPhone, MeterCab, MeterNightGlow, MeterShades } from '../art/the-meter-props';
import {
  createTheMeterScene,
  THE_METER_STAGE,
  THE_METER_TIMELINE,
} from '../art/the-meter-scene';
import { mountScrollStory } from '../engine/scroll-story';
import { ScrollStory } from '../scroll-story';
import { theMeter } from './content';

/**
 * "The meter": the back seat of a night cab, where the AI bill is the taxi
 * meter, until a flat Claude or ChatGPT plan stops it. Night throughout: the
 * words take the dark tokens, and the stage starts on the night's color so
 * the first paint matches the scene.
 */
export function TheMeterStory() {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!ref.current) return;
    return mountScrollStory(ref.current, THE_METER_TIMELINE, (part, parts) =>
      createTheMeterScene(part, parts, { copy: theMeter }),
    );
  }, []);

  return (
    <ScrollStory
      ref={ref}
      slug="the-meter"
      label="The meter: a short story"
      screens={THE_METER_TIMELINE.screens}
      copy={theMeter}
      theme="dark"
      lead="start"
      finalBackdrop={<MeterNightGlow />}
      className={THE_METER_STAGE}
    >
      <MeterCab copy={theMeter} />
      <MeterShades />
      <ChatPhone copy={theMeter.phone} />
    </ScrollStory>
  );
}
