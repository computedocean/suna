import { describe, expect, test } from 'bun:test';

import {
  fitScale,
  MAX_ZOOM,
  MIN_ZOOM,
  parseSlideHash,
  slideHash,
  zoomIn,
  zoomLabel,
  zoomOut,
  swipeStep,
  SWIPE_MIN,
} from './deck-view';

describe('fitScale', () => {
  test('contains 1920 × 1080 with a 48px margin', () => {
    expect(fitScale(1920 + 96, 1080 + 96)).toBe(1);
    expect(fitScale(1056, 2000)).toBeCloseTo(0.5);
    expect(fitScale(4000, 636)).toBeCloseTo(0.5);
  });
  test('a stage with no room clamps to the minimum', () => {
    expect(fitScale(50, 50)).toBe(MIN_ZOOM);
    expect(fitScale(100000, 100000)).toBe(MAX_ZOOM);
  });
});

describe('zoom steps', () => {
  test('step from fit to the next fixed step', () => {
    expect(zoomIn('fit', 0.42)).toBe(0.5);
    expect(zoomOut('fit', 0.42)).toBe(0.25);
    expect(zoomIn(1, 0.42)).toBe(1.25);
    expect(zoomOut(1, 0.42)).toBe(0.75);
  });
  test('stop at the ends', () => {
    expect(zoomIn(4, 1)).toBe(MAX_ZOOM);
    expect(zoomOut(0.1, 1)).toBe(MIN_ZOOM);
  });
  test('label', () => expect(zoomLabel(0.746)).toBe('75%'));
});

describe('deep link', () => {
  test('parses #slide-<id>', () => {
    expect(parseSlideHash('#slide-abc1234')).toBe('abc1234');
    expect(parseSlideHash(slideHash('s1a2b3c'))).toBe('s1a2b3c');
  });
  test('refuses anything else', () => {
    expect(parseSlideHash('')).toBeNull();
    expect(parseSlideHash('#slide-ABC1234')).toBeNull();
    expect(parseSlideHash('#slide-ab')).toBeNull();
    expect(parseSlideHash('#other-abc1234')).toBeNull();
  });
});

describe('swipeStep', () => {
  test('a swipe to the left shows the next slide, to the right the previous one', () => {
    expect(swipeStep(-120, 10)).toBe(1);
    expect(swipeStep(120, -10)).toBe(-1);
  });
  test('a short move or a mostly vertical one turns nothing', () => {
    expect(swipeStep(-40, 0)).toBe(0);
    expect(swipeStep(-100, 80)).toBe(0);
    expect(swipeStep(0, 0)).toBe(0);
  });
  test('the threshold is inclusive', () => {
    expect(swipeStep(-SWIPE_MIN, 0)).toBe(1);
  });
});
