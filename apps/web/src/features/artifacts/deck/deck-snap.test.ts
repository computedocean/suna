import { describe, expect, test } from 'bun:test';

import { distances, snapMove, snapResize, snapTargets } from './deck-snap';

const SLIDE = { w: 1920, h: 1080 };

describe('snapTargets', () => {
  test('lists slide edges and centers and every other rect edge and center', () => {
    const t = snapTargets(SLIDE, [{ x: 100, y: 200, w: 300, h: 100 }]);
    expect(t.x.map((l) => l.pos)).toEqual([0, 960, 1920, 100, 250, 400]);
    expect(t.y.map((l) => l.pos)).toEqual([0, 540, 1080, 200, 250, 300]);
    expect(t.x[0]).toMatchObject({ from: 0, to: 1080 });
    expect(t.x[3]).toMatchObject({ from: 200, to: 300 });
  });
});

describe('snapMove', () => {
  test('snaps the left edge to the slide edge within the threshold', () => {
    const t = snapTargets(SLIDE, []);
    const r = snapMove({ x: 4, y: 300, w: 100, h: 100 }, t, 6);
    expect(r.dx).toBe(-4);
    expect(r.dy).toBe(0);
    expect(r.guides).toEqual([{ axis: 'x', pos: 0, from: 0, to: 1080 }]);
  });

  test('snaps the center to the slide center on both axes', () => {
    const t = snapTargets(SLIDE, []);
    const r = snapMove({ x: 912, y: 487, w: 100, h: 100 }, t, 6);
    expect(r.dx).toBe(-2);
    expect(r.dy).toBe(3);
    expect(r.guides.map((g) => `${g.axis}${g.pos}`).sort()).toEqual(['x960', 'y540']);
  });

  test('nothing within the threshold: no correction, no guides', () => {
    const t = snapTargets(SLIDE, []);
    const r = snapMove({ x: 300, y: 300, w: 100, h: 100 }, t, 6);
    expect(r).toEqual({ dx: 0, dy: 0, guides: [], spacing: [] });
  });

  test('snaps to another element edge; the guide spans both rects', () => {
    const other = { x: 500, y: 100, w: 200, h: 50 };
    const t = snapTargets(SLIDE, [other]);
    const r = snapMove({ x: 503, y: 400, w: 80, h: 80 }, t, 6);
    expect(r.dx).toBe(-3);
    expect(r.guides).toContainEqual({ axis: 'x', pos: 500, from: 100, to: 480 });
  });

  test('the closest candidate wins', () => {
    const t = snapTargets(SLIDE, [{ x: 205, y: 0, w: 10, h: 10 }]);
    // right edge 202 → 205 is 3 away; left edge 102 has nothing; center 152 nothing.
    const r = snapMove({ x: 102, y: 600, w: 100, h: 20 }, t, 6);
    expect(r.dx).toBe(3);
  });

  test('equal spacing: centers the rect between two aligned neighbors', () => {
    const a = { x: 100, y: 500, w: 100, h: 100 };
    const b = { x: 700, y: 500, w: 100, h: 100 };
    const t = snapTargets(SLIDE, [a, b]);
    // gap between: 200..700 = 500; a 100-wide rect centered leaves 200 each side: x = 400.
    const r = snapMove({ x: 404, y: 530, w: 100, h: 40 }, t, 6);
    expect(r.dx).toBe(-4);
    expect(r.spacing).toHaveLength(1);
    expect(r.spacing[0].axis).toBe('x');
    expect(r.spacing[0].gaps.map((g) => [g.from, g.to])).toEqual([
      [200, 400],
      [500, 700],
    ]);
  });

  test('equal spacing: repeats the gap of an existing pair', () => {
    const a = { x: 100, y: 0, w: 100, h: 100 };
    const b = { x: 300, y: 0, w: 100, h: 100 };
    const t = snapTargets(SLIDE, [a, b]);
    // a→b gap is 100; the next spot after b is x = 500.
    const r = snapMove({ x: 497, y: 10, w: 100, h: 50 }, t, 2.5 + 1);
    expect(r.dx).toBe(3);
    expect(r.spacing[0].gaps.map((g) => [g.from, g.to])).toEqual([
      [200, 300],
      [400, 500],
    ]);
  });
});

describe('snapResize', () => {
  test('snaps only the moving edges', () => {
    const t = snapTargets(SLIDE, [{ x: 600, y: 0, w: 10, h: 10 }]);
    const r = snapResize({ x: 100, y: 100, w: 497, h: 100 }, { right: true }, t, 6);
    expect(r.rect).toEqual({ x: 100, y: 100, w: 500, h: 100 });
    expect(r.guides.map((g) => g.pos)).toEqual([600]);
  });

  test('a fixed edge never moves even when near a line', () => {
    const t = snapTargets(SLIDE, []);
    const r = snapResize({ x: 2, y: 100, w: 300, h: 100 }, { bottom: true }, t, 6);
    expect(r.rect.x).toBe(2);
  });
});

describe('distances', () => {
  test('measures to the nearest neighbor or the slide edge in each direction', () => {
    const t = snapTargets(SLIDE, [{ x: 0, y: 0, w: 100, h: 1080 }]);
    const d = distances({ x: 300, y: 200, w: 100, h: 100 }, t);
    const by = Object.fromEntries(d.map((m) => [m.side, m.value]));
    expect(by).toEqual({ left: 200, right: 1520, top: 200, bottom: 780 });
  });
});
