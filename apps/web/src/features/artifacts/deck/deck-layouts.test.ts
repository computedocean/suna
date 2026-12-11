import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Window } from 'happy-dom';

import { LAYOUT_CSS, LAYOUTS, layoutById } from './deck-layouts';
import { addSlide, applyLayout, elementKind, inlineBox, parseDeck, setNotes } from './deck-model';
import { BLANK_DECK } from './deck-template';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const SKILL_LAYOUTS = join(
  import.meta.dir,
  '../../../../../../packages/starter/templates/managed/skills/kortix-slides/references/layouts.md',
);

const IDS = [
  'blank',
  'title',
  'section',
  'title-body',
  'bullets',
  'two-columns',
  'comparison',
  'big-number',
  'quote',
  'image-left',
  'image-full',
  'summary-table',
  'timeline',
  'closing',
];

const LABELS = [
  'Blank',
  'Title',
  'Section',
  'Title + body',
  'Bullets',
  'Two columns',
  'Comparison',
  'Big number',
  'Quote',
  'Image left',
  'Full-bleed image',
  'Summary table',
  'Timeline',
  'Closing',
];

function fragment(html: string): Element {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  return doc.body.firstElementChild!;
}

describe('LAYOUTS', () => {
  test('lists the 14 built-in layouts in order with their labels', () => {
    expect(LAYOUTS.map((l): string => l.id)).toEqual(IDS);
    expect(LAYOUTS.map((l) => l.label)).toEqual(LABELS);
    for (const l of LAYOUTS) expect(l.className).toBe(`l-${l.id}`);
  });

  test('layoutById finds a layout and returns undefined for an unknown id', () => {
    expect(layoutById('quote')?.label).toBe('Quote');
    expect(layoutById('nope')).toBeUndefined();
  });

  test('html() is one section.slide with the layout class', () => {
    for (const l of LAYOUTS) {
      const section = fragment(l.html());
      expect(section.localName).toBe('section');
      expect(section.classList.contains('slide')).toBe(true);
      expect(section.classList.contains(l.className)).toBe(true);
    }
  });

  test('html() ends with an empty speaker-notes aside, as every slide of the skill does', () => {
    for (const l of LAYOUTS) {
      const last = fragment(l.html()).lastElementChild;
      expect(last?.matches('aside.notes')).toBe(true);
      expect(last?.textContent).toBe('');
    }
  });

  test('every element carries a 7-char data-el, unique within the slide', () => {
    for (const l of LAYOUTS) {
      const section = fragment(l.html());
      const ids = [...section.querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el')!);
      if (l.id !== 'blank') expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) expect(id).toMatch(/^[a-z0-9]{7}$/);
      expect(new Set(ids).size).toBe(ids.length);
      // Every direct child is an element (or speaker notes), never loose background content.
      for (const child of section.children) {
        if (child.classList.contains('notes')) continue;
        expect(child.hasAttribute('data-el')).toBe(true);
      }
    }
  });

  test('ids are fresh per call, never shared constants', () => {
    for (const l of LAYOUTS.filter((x) => x.id !== 'blank')) {
      const a = [...fragment(l.html()).querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'));
      const b = [...fragment(l.html()).querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'));
      expect(a.some((id, i) => id === b[i])).toBe(false);
    }
  });

  test('bodies use only .ts-* classes and the skill structural classes', () => {
    const structural = new Set(['cols', 'col', 'media', 'overlay', 'list', 'data', 'steps', 'step', 'is-now', 'is-pick', 'num', 'is-total', 'notes']);
    for (const l of LAYOUTS) {
      for (const el of fragment(l.html()).querySelectorAll('[class]')) {
        for (const c of el.classList) expect(c.startsWith('ts-') || structural.has(c)).toBe(true);
      }
    }
  });

  test('LAYOUT_CSS is the Layout CSS block of the kortix-slides skill, byte for byte', () => {
    const md = readFileSync(SKILL_LAYOUTS, 'utf8');
    const block = md.match(/## Layout CSS[\s\S]*?```css\n([\s\S]*?)```/)![1].trim();
    expect(LAYOUT_CSS).toBe(block);
  });

  test('every layout id is documented in the skill', () => {
    const md = readFileSync(SKILL_LAYOUTS, 'utf8');
    const documented = [...md.matchAll(/^### `([a-z-]+)`$/gm)].map((m) => m[1]);
    expect(documented).toEqual(IDS);
  });

  test('every .ts-* class a layout uses exists in the blank deck theme', () => {
    const styles = new Set(parseDeck(BLANK_DECK('T')).theme().textStyles.map((s) => s.name));
    for (const l of LAYOUTS) {
      for (const el of fragment(l.html()).querySelectorAll('[class]')) {
        for (const c of el.classList) if (c.startsWith('ts-')) expect(styles.has(c.slice(3))).toBe(true);
      }
    }
  });

  test('every layout class in the blank deck theme is a built-in layout', () => {
    const ids = new Set(LAYOUTS.map((l) => l.id));
    for (const id of parseDeck(BLANK_DECK('T')).theme().layouts) expect(ids.has(id as never)).toBe(true);
  });

  test('image layouts use an <img> with a data: SVG placeholder', () => {
    for (const id of ['image-left', 'image-full']) {
      const media = fragment(layoutById(id)!.html()).querySelector('.media')!;
      expect(media.getAttribute('data-kind')).toBe('image');
      expect(media.getAttribute('data-el')).toMatch(/^[a-z0-9]{7}$/);
      expect(elementKind(media)).toBe('image');
      const img = media.querySelector(':scope > img')!;
      expect(img.getAttribute('src')!.startsWith('data:image/svg+xml')).toBe(true);
      expect(img.hasAttribute('data-el')).toBe(false);
    }
  });

  test('each layout parses through addSlide into a deck, keeping its class and text', () => {
    let html = BLANK_DECK('Layouts');
    for (const l of LAYOUTS) {
      const r = addSlide(html, null, l.html());
      html = r.html;
      const deck = parseDeck(html);
      const slide = deck.slide(r.slides[0])!;
      expect(slide.classList.contains(l.className)).toBe(true);
      expect(deck.slides().at(-1)!.layout).toBe(l.id);
      expect(slide.textContent).toBe(fragment(l.html()).textContent);
    }
    const deck = parseDeck(html);
    expect(deck.slides()).toHaveLength(LAYOUTS.length + 1);
    for (const img of deck.doc.querySelectorAll('.media > img')) expect(img.hasAttribute('data-el')).toBe(false);
    const all = [...deck.doc.querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'));
    expect(new Set(all).size).toBe(all.length);
  });

  test('no element has an inline box outside 1920x1080', () => {
    for (const l of LAYOUTS) {
      const deck = parseDeck(addSlide(BLANK_DECK('T'), null, l.html()).html);
      for (const el of deck.doc.querySelectorAll('[data-el]')) {
        const box = inlineBox(el);
        if (!box) continue;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.w).toBeLessThanOrEqual(1920);
        expect(box.y + box.h).toBeLessThanOrEqual(1080);
      }
    }
  });

  test('comparison marks the second column as the pick, as the skill does', () => {
    const cols = [...fragment(layoutById('comparison')!.html()).querySelectorAll('.cols > .col')];
    expect(cols.map((c) => c.classList.contains('is-pick'))).toEqual([false, true]);
    expect(cols[1].querySelector('.ts-eyebrow')!.textContent).toBe('Option B · recommended');
  });

  test('placeholder copy is plain English', () => {
    expect(fragment(layoutById('title')!.html()).textContent).toContain('Title');
    expect(fragment(layoutById('bullets')!.html()).textContent).toContain('Add your point');
  });
});

describe('applyLayout with layouts that carry a notes aside', () => {
  const src = `<!doctype html><html data-kortix-deck="1"><head><title>T</title></head><body>
<section class="slide l-title" data-slide="s1a2b3c"><h1 class="ts-title" data-el="e1aaaaa">Hi</h1><aside class="notes">Keep me</aside></section>
<section class="slide l-title" data-slide="s2b3c4d"><h1 class="ts-title" data-el="e2aaaaa">Yo</h1></section></body></html>`;
  const asides = (html: string, id: string) =>
    (html.split(`data-slide="${id}"`)[1]!.split('</section>')[0]!.match(/<aside[^>]*>/g) ?? []);

  test('a slide with notes keeps exactly one aside, with its text, never a layout placeholder', () => {
    for (const l of LAYOUTS.filter((x) => x.id !== 'title')) {
      const r = applyLayout(src, 's1a2b3c', l.html());
      const tags = asides(r.html, 's1a2b3c');
      expect(tags).toEqual(['<aside class="notes">']);
      expect(parseDeck(r.html).slides()[0]!.notes).toBe('Keep me');
    }
  });

  test('a slide without notes gets one empty notes aside', () => {
    const r = applyLayout(src, 's2b3c4d', layoutById('bullets')!.html());
    expect(asides(r.html, 's2b3c4d')).toEqual(['<aside class="notes">']);
    expect(parseDeck(r.html).slides()[1]!.notes).toBe('');
  });

  test('the same layout again is a no-op, with or without notes', () => {
    for (const id of ['s1a2b3c', 's2b3c4d']) {
      for (const l of LAYOUTS) {
        const once = applyLayout(src, id, l.html()).html;
        expect(applyLayout(once, id, l.html()).html).toBe(once);
      }
    }
  });
});

describe('setNotes', () => {
  test('clearing the text keeps an empty aside, as every layout slide has', () => {
    const src = `<!doctype html><html data-kortix-deck="1"><head><title>T</title></head><body>
<section class="slide l-title" data-slide="s1a2b3c"><h1 class="ts-title" data-el="e1aaaaa">Hi</h1><aside class="notes">Keep me</aside></section></body></html>`;
    const r = setNotes(src, 's1a2b3c', '');
    expect(r.html).toContain('<aside class="notes"></aside>');
    expect(parseDeck(r.html).slides()[0]!.notes).toBe('');
  });
});
