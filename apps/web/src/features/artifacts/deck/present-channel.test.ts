import { describe, expect, test } from 'bun:test';

import {
  commitDigits,
  formatElapsed,
  initialPresent,
  isPresentMessage,
  presentableSlides,
  presentKey,
  pushDigit,
  rebasePresent,
  reducePresent,
  startIndex,
  stepIndex,
  type PresentState,
} from './present-channel';

const slides = [
  { id: 'a', skip: false },
  { id: 'b', skip: true },
  { id: 'c', skip: false },
  { id: 'd', skip: true },
  { id: 'e', skip: false },
];

describe('presentableSlides', () => {
  test('leaves skipped slides out, in deck order', () => {
    expect(presentableSlides(slides)).toEqual(['a', 'c', 'e']);
  });
  test('every slide skipped: nothing to present', () => {
    expect(presentableSlides([{ id: 'x', skip: true }])).toEqual([]);
  });
});

describe('startIndex', () => {
  const order = presentableSlides(slides);
  test('the current slide when it is shown', () => {
    expect(startIndex(slides, order, 'c')).toBe(1);
  });
  test('a skipped current slide starts at the next shown slide', () => {
    expect(startIndex(slides, order, 'b')).toBe(1);
    expect(startIndex(slides, order, 'd')).toBe(2);
  });
  test('a skipped last slide starts at the shown slide before it', () => {
    const s = [...slides, { id: 'f', skip: true }];
    expect(startIndex(s, presentableSlides(s), 'f')).toBe(2);
  });
  test('no current slide starts at the first', () => {
    expect(startIndex(slides, order, null)).toBe(0);
    expect(startIndex(slides, order, 'zz')).toBe(0);
  });
});

describe('stepIndex', () => {
  test('moves by one and stops at both ends', () => {
    expect(stepIndex(0, 1, 3)).toBe(1);
    expect(stepIndex(2, 1, 3)).toBe(2);
    expect(stepIndex(0, -1, 3)).toBe(0);
    expect(stepIndex(2, -1, 3)).toBe(1);
  });
  test('first and last', () => {
    expect(stepIndex(1, -Infinity, 3)).toBe(0);
    expect(stepIndex(1, Infinity, 3)).toBe(2);
  });
});

describe('digit buffer', () => {
  test('digits gather and Enter jumps to that slide number (1-based)', () => {
    let buf = pushDigit('', '1', 1000, 0);
    buf = pushDigit(buf, '2', 1100, 1000);
    expect(buf).toBe('12');
    expect(commitDigits(buf, 20)).toBe(11);
  });
  test('a number past the end jumps to the last slide; zero to the first', () => {
    expect(commitDigits('99', 5)).toBe(4);
    expect(commitDigits('0', 5)).toBe(0);
  });
  test('empty buffer commits nothing', () => {
    expect(commitDigits('', 5)).toBeNull();
  });
  test('a pause of more than 2 s starts a new number', () => {
    expect(pushDigit('3', '4', 5000, 2000)).toBe('4');
  });
  test('the buffer keeps at most 4 digits', () => {
    expect(pushDigit('1234', '5', 10, 9)).toBe('2345');
  });
});

describe('reducePresent', () => {
  const order = ['a', 'c', 'e'];
  const s0: PresentState = initialPresent(order, 0);
  test('goto clamps and shows the slide', () => {
    expect(reducePresent(s0, { type: 'goto', index: 2 }, order)).toEqual({
      index: 2,
      id: 'e',
      screen: 'slide',
      ended: false,
    });
    expect(reducePresent(s0, { type: 'goto', index: 9 }, order).index).toBe(2);
    expect(reducePresent(s0, { type: 'goto', index: -3 }, order).index).toBe(0);
  });
  test('goto by id wins over a stale index', () => {
    expect(reducePresent(s0, { type: 'goto', index: 0, id: 'e' }, order).index).toBe(2);
  });
  test('black and white toggle the screen; goto shows the slide again', () => {
    const black = reducePresent(s0, { type: 'black', on: true }, order);
    expect(black.screen).toBe('black');
    const white = reducePresent(black, { type: 'white', on: true }, order);
    expect(white.screen).toBe('white');
    expect(reducePresent(white, { type: 'white', on: false }, order).screen).toBe('slide');
    expect(reducePresent(black, { type: 'goto', index: 1 }, order).screen).toBe('slide');
  });
  test('end marks the session ended and keeps the slide', () => {
    const s = reducePresent(reducePresent(s0, { type: 'goto', index: 1 }, order), { type: 'end' }, order);
    expect(s.ended).toBe(true);
    expect(s.id).toBe('c');
  });
  test('an unknown message changes nothing', () => {
    expect(reducePresent(s0, { type: 'nope' } as never, order)).toBe(s0);
  });
});

describe('rebasePresent', () => {
  test('keeps the same slide when the order changes', () => {
    const s = initialPresent(['a', 'c', 'e'], 1);
    expect(rebasePresent(s, ['x', 'a', 'c', 'e']).index).toBe(2);
  });
  test('a removed slide keeps the place, clamped', () => {
    const s = initialPresent(['a', 'c', 'e'], 2);
    expect(rebasePresent(s, ['a', 'c'])).toMatchObject({ index: 1, id: 'c' });
  });
});

describe('presentKey', () => {
  const k = (key: string, mods: Partial<KeyboardEvent> = {}) =>
    presentKey({ key, metaKey: false, ctrlKey: false, altKey: false, ...mods });
  test('next keys', () => {
    for (const key of ['ArrowRight', 'ArrowDown', ' ', 'PageDown', 'n']) expect(k(key)).toBe('next');
  });
  test('previous keys', () => {
    for (const key of ['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'p']) expect(k(key)).toBe('prev');
  });
  test('the rest', () => {
    expect(k('Home')).toBe('first');
    expect(k('End')).toBe('last');
    expect(k('Enter')).toBe('enter');
    expect(k('Escape')).toBe('exit');
    expect(k('b')).toBe('black');
    expect(k('B')).toBe('black');
    expect(k('w')).toBe('white');
    expect(k('.')).toBe('white');
    expect(k('7')).toBe('digit');
  });
  test('modified keys are left to the browser', () => {
    expect(k('ArrowRight', { metaKey: true })).toBeNull();
    expect(k('b', { ctrlKey: true })).toBeNull();
    expect(k('q')).toBeNull();
  });
});

describe('formatElapsed', () => {
  test('mm:ss, minutes past 59 keep counting', () => {
    expect(formatElapsed(0)).toBe('00:00');
    expect(formatElapsed(61_900)).toBe('01:01');
    expect(formatElapsed(75 * 60_000 + 3000)).toBe('75:03');
  });
});

describe('isPresentMessage', () => {
  const sid = 'session-a';
  test('accepts well-formed messages of this session only', () => {
    expect(isPresentMessage({ sid, type: 'goto', index: 2 }, sid)).toBe(true);
    expect(isPresentMessage({ sid, type: 'black', on: true }, sid)).toBe(true);
    expect(isPresentMessage({ sid, type: 'end' }, sid)).toBe(true);
  });
  test('another session, no session, or a bad shape is ignored', () => {
    expect(isPresentMessage({ sid: 'session-b', type: 'goto', index: 2 }, sid)).toBe(false);
    expect(isPresentMessage({ type: 'goto', index: 2 }, sid)).toBe(false);
    expect(isPresentMessage({ sid, type: 'goto', index: 2 }, '')).toBe(false);
    expect(isPresentMessage({ sid, type: 'goto', index: 'x' }, sid)).toBe(false);
    expect(isPresentMessage({ sid, type: 'white' }, sid)).toBe(false);
    expect(isPresentMessage({ sid, type: 'bogus' }, sid)).toBe(false);
    expect(isPresentMessage(null, sid)).toBe(false);
  });
});
