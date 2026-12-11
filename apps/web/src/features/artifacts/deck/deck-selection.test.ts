import { describe, expect, test } from 'bun:test';

import {
  actionTargets,
  dropAt,
  dropLine,
  edgeScroll,
  insideRect,
  sameDrag,
  moveBlock,
  pickSlide,
  stepBlock,
  type Rect,
} from './deck-selection';

const ORDER = ['a', 'b', 'c', 'd', 'e'];

describe('pickSlide', () => {
  const base = { order: ORDER, current: 'b', selection: ['b'] };

  test('a plain click selects one slide and makes it current', () => {
    expect(pickSlide(base, 'd', {})).toEqual({ current: 'd', selection: ['d'] });
  });

  test('⇧-click selects the range from the current slide, either direction', () => {
    expect(pickSlide(base, 'd', { shift: true })).toEqual({ current: 'b', selection: ['b', 'c', 'd'] });
    expect(pickSlide({ ...base, current: 'd' }, 'a', { shift: true })).toEqual({
      current: 'd',
      selection: ['a', 'b', 'c', 'd'],
    });
  });

  test('⇧-click with no current slide acts as a plain click', () => {
    expect(pickSlide({ ...base, current: null }, 'c', { shift: true })).toEqual({ current: 'c', selection: ['c'] });
  });

  test('⌘-click adds or removes one slide, kept in deck order', () => {
    expect(pickSlide(base, 'e', { mod: true })).toEqual({ current: 'b', selection: ['b', 'e'] });
    expect(pickSlide({ ...base, selection: ['e', 'b'] }, 'a', { mod: true }).selection).toEqual(['a', 'b', 'e']);
    expect(pickSlide({ ...base, selection: ['b', 'e'] }, 'e', { mod: true }).selection).toEqual(['b']);
  });

  test('⌘-click with no selection starts from the current slide', () => {
    expect(pickSlide({ ...base, selection: [] }, 'c', { mod: true }).selection).toEqual(['b', 'c']);
  });
});

describe('actionTargets', () => {
  test('the whole selection, in deck order, when the menu slide is in it', () => {
    expect(actionTargets(ORDER, ['d', 'b'], 'b')).toEqual(['b', 'd']);
  });
  test('only the menu slide when it is outside the selection', () => {
    expect(actionTargets(ORDER, ['d', 'b'], 'a')).toEqual(['a']);
    expect(actionTargets(ORDER, [], 'c')).toEqual(['c']);
  });
  test('nothing without a slide', () => {
    expect(actionTargets(ORDER, ['a'], null)).toEqual([]);
  });
});

describe('moveBlock', () => {
  test('moves one slide to a gap', () => {
    expect(moveBlock(ORDER, ['a'], 3)).toEqual(['b', 'c', 'a', 'd', 'e']);
    expect(moveBlock(ORDER, ['e'], 0)).toEqual(['e', 'a', 'b', 'c', 'd']);
    expect(moveBlock(ORDER, ['b'], 5)).toEqual(['a', 'c', 'd', 'e', 'b']);
  });
  test('a gap next to the slide leaves the order as it is', () => {
    expect(moveBlock(ORDER, ['c'], 2)).toEqual(ORDER);
    expect(moveBlock(ORDER, ['c'], 3)).toEqual(ORDER);
  });
  test('moves several slides together, in deck order, closing their gaps', () => {
    expect(moveBlock(ORDER, ['d', 'a'], 3)).toEqual(['b', 'c', 'a', 'd', 'e']);
    expect(moveBlock(ORDER, ['b', 'e'], 0)).toEqual(['b', 'e', 'a', 'c', 'd']);
    expect(moveBlock(ORDER, ['a', 'c'], 5)).toEqual(['b', 'd', 'e', 'a', 'c']);
  });
  test('clamps the gap and ignores unknown ids', () => {
    expect(moveBlock(ORDER, ['a', 'zz'], 99)).toEqual(['b', 'c', 'd', 'e', 'a']);
    expect(moveBlock(ORDER, ['a'], -4)).toEqual(ORDER);
  });
});

describe('stepBlock', () => {
  test('moves one slide up or down by one', () => {
    expect(stepBlock(ORDER, ['c'], -1)).toEqual(['a', 'c', 'b', 'd', 'e']);
    expect(stepBlock(ORDER, ['c'], 1)).toEqual(['a', 'b', 'd', 'c', 'e']);
  });
  test('stops at the ends', () => {
    expect(stepBlock(ORDER, ['a'], -1)).toEqual(ORDER);
    expect(stepBlock(ORDER, ['e'], 1)).toEqual(ORDER);
  });
  test('moves a block and keeps scattered slides apart', () => {
    expect(stepBlock(ORDER, ['b', 'c'], 1)).toEqual(['a', 'd', 'b', 'c', 'e']);
    expect(stepBlock(ORDER, ['b', 'd'], -1)).toEqual(['b', 'a', 'd', 'c', 'e']);
    // A slide already at the top stays; the one under it stops below it.
    expect(stepBlock(ORDER, ['a', 'c'], -1)).toEqual(['a', 'c', 'b', 'd', 'e']);
  });
});

const r = (left: number, top: number, w = 100, h = 56): Rect => ({
  left,
  top,
  right: left + w,
  bottom: top + h,
});

describe('dropAt in a column (the rail)', () => {
  const rects = [r(0, 0), r(0, 66), r(0, 132)];
  test('the gap before the first slide whose middle is under the pointer', () => {
    expect(dropAt(rects, 10, -20, 'column')).toEqual({ gap: 0, index: 0, side: 'before' });
    expect(dropAt(rects, 10, 20, 'column')).toEqual({ gap: 0, index: 0, side: 'before' });
    expect(dropAt(rects, 10, 40, 'column')).toEqual({ gap: 1, index: 1, side: 'before' });
    expect(dropAt(rects, 10, 170, 'column')).toEqual({ gap: 3, index: 2, side: 'after' });
  });
  test('no slides: gap 0', () => {
    expect(dropAt([], 0, 0, 'column')).toEqual({ gap: 0, index: -1, side: 'before' });
  });
});

describe('dropAt in a grid', () => {
  // Three columns, two rows: a b c / d e
  const rects = [r(0, 0), r(120, 0), r(240, 0), r(0, 80), r(120, 80)];
  test('left half of a slide: before it; right half: after it', () => {
    expect(dropAt(rects, 30, 20, 'grid')).toEqual({ gap: 0, index: 0, side: 'before' });
    expect(dropAt(rects, 80, 20, 'grid')).toEqual({ gap: 1, index: 0, side: 'after' });
    expect(dropAt(rects, 300, 20, 'grid')).toEqual({ gap: 3, index: 2, side: 'after' });
    expect(dropAt(rects, 130, 100, 'grid')).toEqual({ gap: 4, index: 4, side: 'before' });
  });
  test('the pointer in a row gap or past a short row picks the nearest slide', () => {
    expect(dropAt(rects, 150, 70, 'grid')).toEqual({ gap: 4, index: 4, side: 'before' });
    expect(dropAt(rects, 400, 110, 'grid')).toEqual({ gap: 5, index: 4, side: 'after' });
    expect(dropAt(rects, 20, 400, 'grid')).toEqual({ gap: 3, index: 3, side: 'before' });
  });
});

describe('dropLine', () => {
  test('column: a horizontal line in the middle of the gap', () => {
    const rects = [r(0, 0), r(0, 66)];
    expect(dropLine(rects, { gap: 1, index: 1, side: 'before' }, 'column', 10)).toEqual({
      x: 0,
      y: 61,
      length: 100,
      vertical: false,
    });
    expect(dropLine(rects, { gap: 2, index: 1, side: 'after' }, 'column', 10)).toEqual({
      x: 0,
      y: 127,
      length: 100,
      vertical: false,
    });
  });
  test('grid: a vertical line beside the slide', () => {
    const rects = [r(0, 0), r(120, 0)];
    expect(dropLine(rects, { gap: 1, index: 1, side: 'before' }, 'grid', 20)).toEqual({
      x: 110,
      y: 0,
      length: 56,
      vertical: true,
    });
    expect(dropLine(rects, { gap: 2, index: 1, side: 'after' }, 'grid', 20)).toEqual({
      x: 230,
      y: 0,
      length: 56,
      vertical: true,
    });
  });
  test('no slide: no line', () => {
    expect(dropLine([], { gap: 0, index: -1, side: 'before' }, 'grid', 20)).toBeNull();
  });
});

describe('edgeScroll', () => {
  test('zero away from the edges', () => {
    expect(edgeScroll(200, 0, 400)).toBe(0);
  });
  test('negative near the start, positive near the end, faster closer to the edge', () => {
    expect(edgeScroll(10, 0, 400)).toBeLessThan(0);
    expect(edgeScroll(390, 0, 400)).toBeGreaterThan(0);
    expect(Math.abs(edgeScroll(2, 0, 400))).toBeGreaterThan(Math.abs(edgeScroll(30, 0, 400)));
  });
  test('capped past the edge', () => {
    expect(edgeScroll(-500, 0, 400)).toBe(-edgeScroll(900, 0, 400));
    expect(edgeScroll(900, 0, 400)).toBe(16);
  });
});

describe('insideRect', () => {
  const box = { left: 10, top: 20, right: 110, bottom: 220 };
  test('true inside and on the edge, false outside', () => {
    expect(insideRect(box, 50, 100)).toBe(true);
    expect(insideRect(box, 10, 220)).toBe(true);
    expect(insideRect(box, 111, 100)).toBe(false);
    expect(insideRect(box, 50, 19)).toBe(false);
  });
});

describe('sameDrag', () => {
  const line = { x: 1, y: 2, length: 3, vertical: false };
  const a = { ids: ['a'], line, x: 10, y: 10 };
  test('one slide: the pointer moving under one line is the same state', () => {
    expect(sameDrag(a, { ...a, x: 50, y: 60 })).toBe(true);
    expect(sameDrag(a, { ...a, line: { ...line, y: 9 } })).toBe(false);
    expect(sameDrag(a, { ...a, line: null })).toBe(false);
    expect(sameDrag(null, a)).toBe(false);
  });
  test('several slides: the count chip follows the pointer', () => {
    const m = { ...a, ids: ['a', 'b'] };
    expect(sameDrag(m, { ...m })).toBe(true);
    expect(sameDrag(m, { ...m, x: 11 })).toBe(false);
  });
});
