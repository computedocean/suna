import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PPTXGENJS_VERSION, SNAP_TOKEN } from '../../templates/managed/skills/kortix-slides/scripts/pptx-shared';
import {
  deckFilePath,
  fillSnapshots,
  padPlacement,
  screenshotClip,
  type SnapSlide,
} from '../../templates/managed/skills/kortix-slides/scripts/pptx-shots';

type TestSlide = Omit<SnapSlide, 'elements' | 'background'> & {
  id: string;
  skip: boolean;
  notes: string;
  background: { color?: string; image?: string };
  elements: (SnapSlide['elements'][number] & Record<string, unknown>)[];
};

const box = (x: number, y: number, w: number, h: number, rotate = 0) => ({ x, y, w, h, rotate });

function slide(): TestSlide {
  return {
    id: 's1',
    skip: false,
    notes: 'n',
    background: { color: 'rgba(255, 255, 255, 1)', image: `${SNAP_TOKEN}0` },
    elements: [
      { kind: 'snapshot', id: 'chart', box: box(100, 100, 400, 300), z: 0, order: 0, opacity: 1, src: `${SNAP_TOKEN}1` },
      { kind: 'snapshot', id: 'bleed', box: box(-50, 900, 300, 300), z: 0, order: 1, opacity: 1, src: `${SNAP_TOKEN}2` },
      { kind: 'snapshot', id: 'lost', box: box(10, 10, 10, 10), z: 0, order: 2, opacity: 1, src: `${SNAP_TOKEN}3` },
      { kind: 'shape', id: 'r', box: box(0, 0, 10, 10), z: 0, order: 3, opacity: 1, shape: 'rect', fill: 'rgba(0, 0, 0, 1)' },
    ],
  } as TestSlide;
}

describe('screenshotClip', () => {
  test('keeps a crop inside the slide', () => {
    expect(screenshotClip(box(100, 100, 400, 300))).toEqual({ x: 100, y: 100, width: 400, height: 300 });
  });
  test('cuts a crop to the slide', () => {
    expect(screenshotClip(box(-50, 900, 300, 300))).toEqual({ x: 0, y: 900, width: 250, height: 180 });
  });
  test('is null for a crop wholly off the slide', () => {
    expect(screenshotClip(box(2000, 0, 100, 100))).toBeNull();
    expect(screenshotClip(box(10, 10, 0, 50))).toBeNull();
  });
});

describe('padPlacement', () => {
  test('a shot cut at the slide edge goes back into a transparent canvas the size of the crop', () => {
    expect(padPlacement(box(-50, 900, 300, 300), { x: 0, y: 900, width: 250, height: 180 }, 2)).toEqual({ width: 600, height: 600, dx: 100, dy: 0 });
  });
  test('a shot inside the slide needs no padding', () => {
    expect(padPlacement(box(100, 100, 400, 300), { x: 100, y: 100, width: 400, height: 300 }, 2)).toBeNull();
  });
});

describe('fillSnapshots', () => {
  test('puts each shot in place, keeps every measured box and drops failed parts', () => {
    const s = slide();
    const missing = fillSnapshots(
      s,
      new Map([
        [0, { src: 'data:image/jpeg;base64,BG' }],
        [1, { src: 'data:image/png;base64,C' }],
        [2, { src: 'data:image/png;base64,B' }],
        [3, null],
      ]),
    );
    expect(missing).toBe(1);
    expect(s.missing).toBe(1);
    expect(s.background.image).toBe('data:image/jpeg;base64,BG');
    expect(s.elements.map((e) => e.id)).toEqual(['chart', 'bleed', 'r']);
    expect(s.elements[0]).toMatchObject({ src: 'data:image/png;base64,C', box: box(100, 100, 400, 300) });
    expect(s.elements[1]).toMatchObject({ src: 'data:image/png;base64,B', box: box(-50, 900, 300, 300) });
  });

  test('a failed background falls back to the color and counts as missing', () => {
    const s = slide();
    s.elements = [];
    expect(fillSnapshots(s, new Map())).toBe(1);
    expect(s.background.image).toBeUndefined();
    expect(s.background.color).toBe('rgba(255, 255, 255, 1)');
  });
});

describe('pinned versions', () => {
  test('pptxgenjs is the deck editor\'s version', () => {
    const web = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', '..', 'apps', 'web', 'package.json'), 'utf8'));
    expect(PPTXGENJS_VERSION).toBe(web.dependencies.pptxgenjs);
  });
});

describe('deckFilePath', () => {
  const root = '/decks/q3';
  test('maps a URL path to a file in the deck folder', () => {
    expect(deckFilePath(root, '/index.html')).toBe(join(root, 'index.html'));
    expect(deckFilePath(root, '/assets/my%20photo.png')).toBe(join(root, 'assets', 'my photo.png'));
  });
  test('refuses a path outside the deck folder', () => {
    expect(deckFilePath(root, '/../secret.txt')).toBeNull();
    expect(deckFilePath(root, '/assets/%2e%2e/%2e%2e/secret.txt')).toBeNull();
    expect(deckFilePath(root, '/assets/..%2F..%2Fsecret.txt')).toBeNull();
  });
  test('refuses dot-files and bad escapes', () => {
    expect(deckFilePath(root, '/.render/01.png')).toBeNull();
    expect(deckFilePath(root, '/%E0%A4%A')).toBeNull();
  });
});
