import { describe, expect, test } from 'bun:test';

import { radioStep } from './radio-step';

describe('agent color radio group keys', () => {
  test('arrows move one swatch and wrap; Home and End jump; other keys do nothing', () => {
    expect(radioStep('ArrowRight', 0, 7)).toBe(1);
    expect(radioStep('ArrowDown', 6, 7)).toBe(0);
    expect(radioStep('ArrowLeft', 0, 7)).toBe(6);
    expect(radioStep('ArrowUp', 3, 7)).toBe(2);
    expect(radioStep('Home', 4, 7)).toBe(0);
    expect(radioStep('End', 1, 7)).toBe(6);
    expect(radioStep('Tab', 1, 7)).toBeNull();
    expect(radioStep('ArrowRight', 0, 0)).toBeNull();
  });

  test('right to left swaps the horizontal arrows', () => {
    expect(radioStep('ArrowLeft', 0, 7, true)).toBe(1);
    expect(radioStep('ArrowRight', 0, 7, true)).toBe(6);
  });
});
