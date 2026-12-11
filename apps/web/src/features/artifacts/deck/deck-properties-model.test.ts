import { describe, expect, test } from 'bun:test';

import {
  fieldNumber,
  fillPatch,
  nextValues,
  opacityPatch,
  familyOf,
  fontChoice,
  googleFontHref,
  blurOf,
  colorField,
  fitFromCss,
  fitToCss,
  formatCorners,
  formatNumber,
  formatShadows,
  formatSides,
  isColorInput,
  lineHeightRatio,
  merge,
  MIXED,
  normalizeColorInput,
  parseCorners,
  parseNumber,
  parseShadows,
  parseSides,
  resizeMode,
  resizePatch,
  scrubValue,
  stepValue,
  toHex,
  withBlur,
} from './deck-properties-model';

describe('numbers', () => {
  test('parseNumber reads a value and its unit', () => {
    expect(parseNumber('12px')).toEqual({ n: 12, unit: 'px' });
    expect(parseNumber('-3.5deg')).toEqual({ n: -3.5, unit: 'deg' });
    expect(parseNumber('1.2')).toEqual({ n: 1.2, unit: '' });
    expect(parseNumber(' .5em ')).toEqual({ n: 0.5, unit: 'em' });
    expect(parseNumber('auto')).toBeNull();
    expect(parseNumber('')).toBeNull();
  });

  test('formatNumber rounds to two decimals and drops trailing zeros', () => {
    expect(formatNumber(12.3456)).toBe('12.35');
    expect(formatNumber(4)).toBe('4');
    expect(formatNumber(-0)).toBe('0');
    expect(formatNumber(0.1 + 0.2)).toBe('0.3');
  });

  test('stepValue: arrows ±1, shift ±10, alt ±0.1', () => {
    expect(stepValue(10, 1, {})).toBe(11);
    expect(stepValue(10, -1, { shift: true })).toBe(0);
    expect(stepValue(10, 1, { alt: true })).toBe(10.1);
    expect(stepValue(0.2, 1, { alt: true })).toBe(0.3);
    expect(stepValue(5, -1, {}, { min: 5 })).toBe(5);
    expect(stepValue(99, 1, { shift: true }, { max: 100 })).toBe(100);
  });

  test('scrubValue: 1 unit per px, shift ×10, alt ×0.1, clamped', () => {
    expect(scrubValue(100, 7, {})).toBe(107);
    expect(scrubValue(100, -3, { shift: true })).toBe(70);
    expect(scrubValue(1, 4, { alt: true })).toBe(1.4);
    expect(scrubValue(10, -50, {}, { min: 0 })).toBe(0);
  });
});

describe('sides and corners', () => {
  test('parseSides expands 1–4 values (top right bottom left)', () => {
    expect(parseSides('8px')).toEqual(['8px', '8px', '8px', '8px']);
    expect(parseSides('8px 16px')).toEqual(['8px', '16px', '8px', '16px']);
    expect(parseSides('1px 2px 3px')).toEqual(['1px', '2px', '3px', '2px']);
    expect(parseSides('1px 2px 3px 4px')).toEqual(['1px', '2px', '3px', '4px']);
    expect(parseSides('')).toEqual(['0px', '0px', '0px', '0px']);
  });

  test('formatSides writes the shortest shorthand', () => {
    expect(formatSides(['8px', '8px', '8px', '8px'])).toBe('8px');
    expect(formatSides(['8px', '16px', '8px', '16px'])).toBe('8px 16px');
    expect(formatSides(['1px', '2px', '3px', '2px'])).toBe('1px 2px 3px');
    expect(formatSides(['1px', '2px', '3px', '4px'])).toBe('1px 2px 3px 4px');
    expect(formatSides(['0', '0px', '0px', '0px'])).toBe('0px');
  });

  test('parseCorners reads border-radius (top-left, top-right, bottom-right, bottom-left)', () => {
    expect(parseCorners('12px')).toEqual(['12px', '12px', '12px', '12px']);
    expect(parseCorners('4px 8px')).toEqual(['4px', '8px', '4px', '8px']);
    // An elliptical radius keeps its horizontal part.
    expect(parseCorners('10px 20px / 5px')).toEqual(['10px', '20px', '10px', '20px']);
    expect(formatCorners(['4px', '8px', '4px', '8px'])).toBe('4px 8px');
  });
});

describe('shadows', () => {
  test('parseShadows reads a list with colors that contain spaces and commas', () => {
    expect(parseShadows('0 4px 12px rgba(0, 0, 0, 0.25), inset 1px 2px 0 -1px #fff')).toEqual([
      { inset: false, x: 0, y: 4, blur: 12, spread: 0, color: 'rgba(0, 0, 0, 0.25)' },
      { inset: true, x: 1, y: 2, blur: 0, spread: -1, color: '#fff' },
    ]);
  });

  test('a color first and missing blur/spread read as 0', () => {
    expect(parseShadows('red 2px 3px')).toEqual([
      { inset: false, x: 2, y: 3, blur: 0, spread: 0, color: 'red' },
    ]);
    expect(parseShadows('none')).toEqual([]);
    expect(parseShadows('')).toEqual([]);
  });

  test('formatShadows writes px values and round-trips', () => {
    const list = [
      { inset: false, x: 0, y: 8, blur: 24, spread: 0, color: 'rgba(0,0,0,.2)' },
      { inset: true, x: 0, y: 1, blur: 2, spread: 0, color: 'var(--ink)' },
    ];
    const css = formatShadows(list);
    expect(css).toBe('0px 8px 24px 0px rgba(0,0,0,.2), inset 0px 1px 2px 0px var(--ink)');
    expect(parseShadows(css)).toEqual(list);
    expect(formatShadows([])).toBe('');
  });
});

describe('filters', () => {
  test('blurOf reads blur() from a filter list', () => {
    expect(blurOf('blur(4px)')).toBe(4);
    expect(blurOf('brightness(1.2) blur(10px)')).toBe(10);
    expect(blurOf('none')).toBeNull();
    expect(blurOf('')).toBeNull();
  });

  test('withBlur sets, replaces and removes blur() and keeps the other functions', () => {
    expect(withBlur('', 8)).toBe('blur(8px)');
    expect(withBlur('brightness(1.2) blur(10px)', 2)).toBe('brightness(1.2) blur(2px)');
    expect(withBlur('brightness(1.2) blur(10px)', null)).toBe('brightness(1.2)');
    expect(withBlur('blur(3px)', null)).toBe('');
    expect(withBlur('none', 5)).toBe('blur(5px)');
  });
});

describe('colors', () => {
  test('toHex converts rgb/rgba and short hex', () => {
    expect(toHex('rgb(59, 91, 253)')).toBe('#3b5bfd');
    expect(toHex('rgba(0, 0, 0, 0.5)')).toBe('#00000080');
    expect(toHex('rgba(255, 255, 255, 1)')).toBe('#ffffff');
    expect(toHex('#ABC')).toBe('#aabbcc');
    expect(toHex('#11223344')).toBe('#11223344');
    expect(toHex('var(--accent)')).toBeNull();
    expect(toHex('red')).toBeNull();
  });

  test('colorField shows an inline var or keyword as is, else the computed color as hex', () => {
    expect(colorField('var(--accent)', 'rgb(59, 91, 253)')).toBe('var(--accent)');
    expect(colorField('', 'rgb(59, 91, 253)')).toBe('#3b5bfd');
    expect(colorField('', 'rgba(0, 0, 0, 0)')).toBe('transparent');
    expect(colorField('#FF0000', '')).toBe('#ff0000');
  });

  test('normalizeColorInput accepts hex without #, vars, rgb() and names', () => {
    expect(normalizeColorInput('ff0000')).toBe('#ff0000');
    expect(normalizeColorInput('#AbC')).toBe('#abc');
    expect(normalizeColorInput('--accent')).toBe('var(--accent)');
    expect(normalizeColorInput('var(--ink)')).toBe('var(--ink)');
    expect(normalizeColorInput('rgba(0,0,0,.5)')).toBe('rgba(0,0,0,.5)');
    expect(normalizeColorInput('transparent')).toBe('transparent');
    expect(normalizeColorInput('url(x)')).toBeNull();
    expect(normalizeColorInput('red;x:y')).toBeNull();
    expect(isColorInput('zz')).toBe(false);
  });
});

describe('fields', () => {
  test('merge gives the shared value, or MIXED', () => {
    expect(merge(['8px', '8px'])).toBe('8px');
    expect(merge(['8px', '9px'])).toBe(MIXED);
    expect(merge([])).toBe('');
  });

  test('lineHeightRatio: px over font size, normal as 1.2, unitless kept', () => {
    expect(lineHeightRatio('48px', 32)).toBe(1.5);
    expect(lineHeightRatio('normal', 32)).toBe(1.2);
    expect(lineHeightRatio('1.05', 96)).toBe(1.05);
  });

  test('resizeMode and resizePatch', () => {
    expect(resizeMode({ fit: true, height: '200px' })).toBe('shrink');
    expect(resizeMode({ fit: false, height: '200px' })).toBe('fixed');
    expect(resizeMode({ fit: false, height: '' })).toBe('auto');
    expect(resizeMode({ fit: false, height: 'auto' })).toBe('auto');
    expect(resizePatch('auto', 120)).toEqual({ style: { height: null }, fit: false });
    expect(resizePatch('fixed', 120.4)).toEqual({ style: { height: '120.4px' }, fit: false });
    expect(resizePatch('shrink', 120)).toEqual({ style: { height: '120px' }, fit: true });
  });

  test('object-fit names: Fill, Fit, Crop', () => {
    expect(fitFromCss('fill')).toBe('fill');
    expect(fitFromCss('contain')).toBe('fit');
    expect(fitFromCss('cover')).toBe('crop');
    expect(fitFromCss('none')).toBe('fill');
    expect(fitToCss('fit')).toBe('contain');
    expect(fitToCss('crop')).toBe('cover');
    expect(fitToCss('fill')).toBe('fill');
  });
});

describe('fonts', () => {
  test('familyOf reads the first family, unquoted', () => {
    expect(familyOf('"Space Grotesk", sans-serif')).toBe('Space Grotesk');
    expect(familyOf("'Inter',system-ui")).toBe('Inter');
    expect(familyOf('')).toBe('');
  });
  test('fontChoice matches by first family or by name', () => {
    expect(fontChoice('Georgia,serif')?.family).toBe('Georgia');
    expect(fontChoice('Helvetica,Arial,sans-serif')?.family).toBe('Helvetica');
    expect(fontChoice('"Inter",sans-serif')?.google).toBe(true);
    expect(fontChoice('Comic Neue')).toBeNull();
  });
  test('googleFontHref points at the allowed host with the text-style weights', () => {
    expect(googleFontHref('IBM Plex Sans')).toBe(
      'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&display=swap',
    );
  });
});

describe('fix round 1', () => {
  test('nextValues steps and scrubs each element from its own start', () => {
    expect(nextValues([10, 20], { kind: 'step', dir: 1, mods: {} })).toEqual([11, 21]);
    expect(nextValues([10, 20], { kind: 'step', dir: -1, mods: { shift: true } })).toEqual([0, 10]);
    expect(nextValues([10, 20], { kind: 'scrub', dx: 5, mods: {} })).toEqual([15, 25]);
    expect(nextValues([10, 20], { kind: 'set', n: 7 })).toEqual([7, 7]);
    expect(nextValues([1, 5], { kind: 'step', dir: -1, mods: { shift: true } }, { min: 0 })).toEqual([0, 0]);
  });

  test('fieldNumber refuses a unit the field does not take', () => {
    expect(fieldNumber('12', 'px')).toBe(12);
    expect(fieldNumber('12px', 'px')).toBe(12);
    expect(fieldNumber('2em', 'px')).toBeNull();
    expect(fieldNumber('50%', '%')).toBe(50);
    expect(fieldNumber('1.3', undefined)).toBe(1.3);
    expect(fieldNumber('1.3px', undefined)).toBeNull();
    expect(fieldNumber('abc', 'px')).toBeNull();
  });

  test('fillPatch clears a plain-color background but keeps a gradient or image', () => {
    expect(fillPatch('red', '#fff')).toEqual({ background: null, 'background-color': '#fff' });
    expect(fillPatch('', '#fff')).toEqual({ 'background-color': '#fff' });
    expect(fillPatch('linear-gradient(red, blue)', '#fff')).toEqual({ 'background-color': '#fff' });
    expect(fillPatch('url(a.png) center/cover', null)).toEqual({ 'background-color': null });
  });

  test('opacityPatch writes 1 at 100% only when a class would apply another value', () => {
    expect(opacityPatch(100, 1)).toBeNull();
    expect(opacityPatch(100, 0.5)).toBe('1');
    expect(opacityPatch(60, 1)).toBe('0.6');
    expect(opacityPatch(0, 1)).toBe('0');
  });
});
