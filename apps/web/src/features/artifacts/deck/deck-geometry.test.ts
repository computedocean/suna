import { describe, expect, test } from 'bun:test';

import {
  aabb,
  angleAt,
  boxCenter,
  constrainAxis,
  intersects,
  normalizeDeg,
  pickElement,
  rectFromPoints,
  resizeBox,
  resizeBoxes,
  rotateBoxes,
  rotationOfMatrix,
  snapAngle,
  toScreen,
  toSlide,
  unionRects,
} from './deck-geometry';

const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;
const expectBox = (got: Record<string, number>, want: Record<string, number>, eps = 1e-6) => {
  for (const k of Object.keys(want)) {
    if (!near(got[k], want[k], eps)) throw new Error(`${k}: got ${got[k]}, want ${want[k]}`);
  }
};

describe('rects', () => {
  test('aabb of an unrotated box is the box', () => {
    expect(aabb({ x: 10, y: 20, w: 100, h: 50, rotate: 0 })).toEqual({
      x: 10,
      y: 20,
      w: 100,
      h: 50,
    });
  });

  test('aabb of a box rotated 90deg swaps width and height around the center', () => {
    expectBox(aabb({ x: 0, y: 0, w: 100, h: 50, rotate: 90 }) as never, {
      x: 25,
      y: -25,
      w: 50,
      h: 100,
    });
  });

  test('aabb of a square rotated 45deg grows by sqrt 2', () => {
    const r = aabb({ x: 0, y: 0, w: 100, h: 100, rotate: 45 });
    expectBox(r as never, { w: 100 * Math.SQRT2, h: 100 * Math.SQRT2, x: 50 - 50 * Math.SQRT2 });
  });

  test('unionRects covers all rects, null for none', () => {
    expect(unionRects([])).toBeNull();
    expect(
      unionRects([
        { x: 10, y: 10, w: 10, h: 10 },
        { x: -5, y: 30, w: 5, h: 5 },
      ]),
    ).toEqual({ x: -5, y: 10, w: 25, h: 25 });
  });

  test('intersects: overlap and touch-free', () => {
    const a = { x: 0, y: 0, w: 10, h: 10 };
    expect(intersects(a, { x: 5, y: 5, w: 10, h: 10 })).toBe(true);
    expect(intersects(a, { x: 10, y: 0, w: 5, h: 5 })).toBe(false);
    expect(intersects(a, { x: 20, y: 20, w: 5, h: 5 })).toBe(false);
  });

  test('rectFromPoints normalizes a marquee dragged in any direction', () => {
    expect(rectFromPoints({ x: 50, y: 40 }, { x: 10, y: 60 })).toEqual({
      x: 10,
      y: 40,
      w: 40,
      h: 20,
    });
  });
});

describe('screen and slide coordinates', () => {
  test('toSlide and toScreen are inverse', () => {
    const origin = { x: 100, y: 50 };
    const p = toSlide({ x: 200, y: 150 }, origin, 0.5);
    expect(p).toEqual({ x: 200, y: 200 });
    expect(toScreen(p, origin, 0.5)).toEqual({ x: 200, y: 150 });
  });
});

describe('move', () => {
  test('constrainAxis keeps the larger axis', () => {
    expect(constrainAxis(30, 10)).toEqual({ dx: 30, dy: 0 });
    expect(constrainAxis(-3, -40)).toEqual({ dx: 0, dy: -40 });
  });
});

describe('resizeBox', () => {
  const box = { x: 100, y: 100, w: 200, h: 100, rotate: 0 };

  test('se handle grows right and down, nw corner fixed', () => {
    expect(resizeBox(box, 'se', 20, 10)).toEqual({ x: 100, y: 100, w: 220, h: 110, rotate: 0 });
  });

  test('nw handle moves the origin, se corner fixed', () => {
    expect(resizeBox(box, 'nw', 20, 10)).toEqual({ x: 120, y: 110, w: 180, h: 90, rotate: 0 });
  });

  test('edge handles change one axis only', () => {
    expect(resizeBox(box, 'e', 30, 99)).toEqual({ x: 100, y: 100, w: 230, h: 100, rotate: 0 });
    expect(resizeBox(box, 'n', 99, -20)).toEqual({ x: 100, y: 80, w: 200, h: 120, rotate: 0 });
  });

  test('aspect keeps the ratio on a corner (larger change wins)', () => {
    expect(resizeBox(box, 'se', 100, 0, { aspect: true })).toEqual({
      x: 100,
      y: 100,
      w: 300,
      h: 150,
      rotate: 0,
    });
  });

  test('aspect on an edge handle grows the other axis around the middle', () => {
    expect(resizeBox(box, 'e', 100, 0, { aspect: true })).toEqual({
      x: 100,
      y: 75,
      w: 300,
      h: 150,
      rotate: 0,
    });
  });

  test('center resizes symmetrically', () => {
    expect(resizeBox(box, 'e', 10, 0, { center: true })).toEqual({
      x: 90,
      y: 100,
      w: 220,
      h: 100,
      rotate: 0,
    });
  });

  test('never smaller than the minimum size', () => {
    const r = resizeBox(box, 'se', -500, -500);
    expect(r.w).toBe(1);
    expect(r.h).toBe(1);
    expect(r.x).toBe(100);
  });

  test('a rotated box resizes in its own frame and keeps the opposite corner in place', () => {
    const rot = { x: 0, y: 0, w: 100, h: 100, rotate: 90 };
    // Rotated 90deg: the local +x axis points down on screen. Dragging the e handle down by 20 widens it.
    const r = resizeBox(rot, 'e', 0, 20);
    expectBox(r as never, { w: 120, h: 100, rotate: 90 });
    // The w edge (local -x, on screen the top edge) stays at y = 0.
    expectBox(aabb(r) as never, { y: 0, h: 120 });
  });
});

describe('resizeBoxes', () => {
  test('scales every box inside the group bounds', () => {
    const boxes = [
      { x: 0, y: 0, w: 100, h: 100, rotate: 0 },
      { x: 100, y: 100, w: 100, h: 100, rotate: 30 },
    ];
    const out = resizeBoxes(
      boxes,
      { x: 0, y: 0, w: 200, h: 200 },
      { x: 10, y: 10, w: 400, h: 100 },
    );
    expect(out[0]).toEqual({ x: 10, y: 10, w: 200, h: 50, rotate: 0 });
    // Rotated: uniform factor sqrt(2 × 0.5) = 1, center (150,150) → (310,85).
    expect(out[1]).toEqual({ x: 260, y: 35, w: 100, h: 100, rotate: 30 });
  });
});

describe('resizeBoxes with rotated members', () => {
  test('a rotated member keeps its shape: uniform scale, center mapped', () => {
    const out = resizeBoxes(
      [{ x: 50, y: 50, w: 100, h: 50, rotate: 30 }],
      { x: 0, y: 0, w: 200, h: 200 },
      { x: 0, y: 0, w: 400, h: 100 },
    );
    // sx 2, sy 0.5: uniform factor sqrt(2 × 0.5) = 1; center (100,75) → (200,37.5).
    expect(out[0]).toEqual({ x: 150, y: 12.5, w: 100, h: 50, rotate: 30 });
  });
});

describe('rotate', () => {
  test('angleAt: 0 up, 90 right, clockwise', () => {
    const c = { x: 0, y: 0 };
    expect(near(angleAt(c, { x: 0, y: -10 }), 0)).toBe(true);
    expect(near(angleAt(c, { x: 10, y: 0 }), 90)).toBe(true);
    expect(near(angleAt(c, { x: 0, y: 10 }), 180)).toBe(true);
    expect(near(angleAt(c, { x: -10, y: 0 }), -90)).toBe(true);
  });

  test('normalizeDeg wraps into (-180, 180]', () => {
    expect(normalizeDeg(190)).toBe(-170);
    expect(normalizeDeg(-190)).toBe(170);
    expect(normalizeDeg(180)).toBe(180);
    expect(normalizeDeg(360)).toBe(0);
  });

  test('snapAngle rounds to 15deg steps', () => {
    expect(snapAngle(22)).toBe(15);
    expect(snapAngle(23)).toBe(30);
    expect(snapAngle(-8)).toBe(-15);
  });

  test('rotateBoxes turns each box about the shared center and adds the angle', () => {
    const out = rotateBoxes([{ x: 100, y: -5, w: 10, h: 10, rotate: 0 }], { x: 0, y: 0 }, 90);
    expectBox(out[0] as never, { x: -5, y: 100, rotate: 90 });
    expectBox(boxCenter(out[0]) as never, { x: 0, y: 105 });
  });

  test('rotationOfMatrix reads the angle of a computed transform', () => {
    expect(rotationOfMatrix('none')).toBe(0);
    const c = Math.cos(Math.PI / 6);
    const s = Math.sin(Math.PI / 6);
    expect(near(rotationOfMatrix(`matrix(${c}, ${s}, ${-s}, ${c}, 0, 0)`), 30)).toBe(true);
  });
});

describe('pickElement', () => {
  // chain: deepest first. g > a, g > b, top-level g and t.
  const parents: Record<string, string | null> = { a: 'g', b: 'g', g: null, t: null };
  const parentOf = (id: string) => parents[id] ?? null;

  test('a plain click selects the outermost element', () => {
    expect(pickElement(['a', 'g'], parentOf, [], false)).toBe('g');
  });

  test('⌘ (deep) selects the deepest element', () => {
    expect(pickElement(['a', 'g'], parentOf, [], true)).toBe('a');
  });

  test('a click inside a selected group selects its child', () => {
    expect(pickElement(['a', 'g'], parentOf, ['g'], false)).toBe('a');
  });

  test('with a child selected, a click on its sibling selects the sibling', () => {
    expect(pickElement(['b', 'g'], parentOf, ['a'], false)).toBe('b');
  });

  test('with a child selected, a click on another top-level element selects it', () => {
    expect(pickElement(['t'], parentOf, ['a'], false)).toBe('t');
  });

  test('no chain: null', () => {
    expect(pickElement([], parentOf, ['a'], false)).toBeNull();
  });
});
