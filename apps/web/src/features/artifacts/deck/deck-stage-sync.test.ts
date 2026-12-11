import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { addSlide, moveSlide, setElementHtml, setNotes, setSkip, setTheme } from './deck-model';
import {
  forgetStageSlide,
  presentCss,
  quietMedia,
  showPresentSlide,
  showStageSlide,
  STAGE_STYLE_ID,
  STAGE_STYLES_WAIT_MS,
  stageReady,
  stageSrcdoc,
  syncStage,
} from './deck-stage-sync';
import { deriveDeck, normalizeDeck } from './deck-store';

let win: Window;
beforeAll(() => {
  win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', {
    value: win.DOMParser,
    configurable: true,
    writable: true,
  });
  DECK = normalizeDeck(RAW);
});

const BASE = 'https://view.test/a/index.html';
let DECK = '';
const RAW = `<!doctype html><html data-kortix-deck="1"><head><style id="deck-theme">:root{--bg:#fff}</style></head><body>
<section class="slide" data-slide="aaaaaaa"><h1 data-el="e000001">A</h1></section>
<section class="slide" data-slide="bbbbbbb"><h1 data-el="e000002">B</h1></section>
</body></html>`;

function stageFor(html: string, current: string | null) {
  const d = deriveDeck(html);
  const doc = new win.DOMParser().parseFromString(
    stageSrcdoc(d.deck, BASE, current),
    'text/html',
  ) as unknown as Document;
  syncStage(doc, d.deck, d.slideHtml, BASE);
  return doc;
}

const ids = (doc: Document) =>
  [...doc.querySelectorAll('body > section.slide')].map((s) => s.getAttribute('data-slide'));

describe('stage document', () => {
  test('srcdoc carries <base href> and shows only the current slide', () => {
    const doc = stageFor(DECK, 'bbbbbbb');
    expect(doc.querySelector('base')?.getAttribute('href')).toBe('https://view.test/a/index.html');
    expect(doc.getElementById('kx-stage')?.textContent).toContain(
      'section.slide:not([data-slide="bbbbbbb"])',
    );
    showStageSlide(doc, 'aaaaaaa');
    expect(doc.getElementById('kx-stage')?.textContent).toContain('[data-slide="aaaaaaa"]');
  });

  test('an edit replaces only the changed slide and keeps the others', () => {
    const doc = stageFor(DECK, 'aaaaaaa');
    const keep = doc.querySelector('[data-slide="aaaaaaa"]');
    const next = deriveDeck(setSkip(DECK, 'bbbbbbb', true).html);
    expect(syncStage(doc, next.deck, next.slideHtml)).toEqual(['bbbbbbb']);
    expect(doc.querySelector('[data-slide="aaaaaaa"]')).toBe(keep);
    expect(doc.querySelector('[data-slide="bbbbbbb"]')?.hasAttribute('data-skip')).toBe(true);
  });

  test('the slide of the element being edited keeps its live nodes until the edit ends', () => {
    const doc = stageFor(DECK, 'aaaaaaa');
    const live = doc.querySelector('[data-el="e000001"]')!;
    live.setAttribute('contenteditable', 'true');
    live.textContent = 'typed';
    const next = deriveDeck(setElementHtml(DECK, 'e000001', 'typed').html);
    expect(syncStage(doc, next.deck, next.slideHtml, BASE, 'e000001')).toEqual([]);
    expect(doc.querySelector('[data-el="e000001"]')).toBe(live);
    // Done editing: the slide is written from the deck again.
    expect(syncStage(doc, next.deck, next.slideHtml, BASE)).toEqual(['aaaaaaa']);
    expect(doc.querySelector('[data-el="e000001"]')).not.toBe(live);
    expect(doc.querySelector('[data-el="e000001"]')?.textContent).toBe('typed');
  });

  test('a forgotten slide is written again even when its deck HTML did not change', () => {
    const doc = stageFor(DECK, 'aaaaaaa');
    const d = deriveDeck(setElementHtml(DECK, 'e000001', 'saved').html);
    expect(syncStage(doc, d.deck, d.slideHtml, BASE)).toEqual(['aaaaaaa']);
    const live = doc.querySelector('[data-el="e000001"]')!;
    live.textContent = 'typed, then undone';
    expect(syncStage(doc, d.deck, d.slideHtml, BASE)).toEqual([]);
    forgetStageSlide(live.closest('section.slide')!);
    expect(syncStage(doc, d.deck, d.slideHtml, BASE)).toEqual(['aaaaaaa']);
    expect(doc.querySelector('[data-el="e000001"]')?.textContent).toBe('saved');
  });

  test('a notes edit writes no slide: notes never show on the stage', () => {
    const doc = stageFor(DECK, 'bbbbbbb');
    const keep = doc.querySelector('[data-slide="bbbbbbb"]');
    const next = deriveDeck(setNotes(DECK, 'bbbbbbb', 'hello').html);
    expect(syncStage(doc, next.deck, next.slideHtml)).toEqual([]);
    expect(doc.querySelector('[data-slide="bbbbbbb"]')).toBe(keep);
  });

  test('added, moved and removed slides follow deck order', () => {
    const doc = stageFor(DECK, 'aaaaaaa');
    const added = addSlide(DECK, 'aaaaaaa', '<section class="slide"><p>new</p></section>');
    let d = deriveDeck(added.html);
    syncStage(doc, d.deck, d.slideHtml);
    expect(ids(doc)).toEqual(['aaaaaaa', added.slides[0], 'bbbbbbb']);
    d = deriveDeck(moveSlide(added.html, 'aaaaaaa', 2).html);
    syncStage(doc, d.deck, d.slideHtml);
    expect(ids(doc)).toEqual([added.slides[0], 'bbbbbbb', 'aaaaaaa']);
    d = deriveDeck(DECK);
    syncStage(doc, d.deck, d.slideHtml);
    expect(ids(doc)).toEqual(['aaaaaaa', 'bbbbbbb']);
  });

  test('a theme change rewrites the head styles and keeps the stage CSS last', () => {
    const doc = stageFor(DECK, 'aaaaaaa');
    const d = deriveDeck(setTheme(DECK, { bg: '#000' }).html);
    syncStage(doc, d.deck, d.slideHtml);
    const styles = [...doc.head.querySelectorAll('style')];
    expect(styles).toHaveLength(2);
    expect(styles[0].textContent).toContain('--bg:#000');
    expect(styles[1].id).toBe('kx-stage');
  });

  test('relative asset URLs resolve against the view URL; the saved HTML keeps them relative', () => {
    const html = addSlide(
      DECK,
      null,
      '<section class="slide"><img src="assets/a.png"><div style="background:url(assets/b.png)"></div></section>',
    ).html;
    const doc = stageFor(html, 'aaaaaaa');
    expect(doc.querySelector('img')?.getAttribute('src')).toBe('https://view.test/a/assets/a.png');
    expect(doc.querySelector('div[style]')?.getAttribute('style')).toContain(
      'url(https://view.test/a/assets/b.png)',
    );
    expect(html).toContain('src="assets/a.png"');
  });
});

describe('present document', () => {
  test('stacks every slide and shows the current one on top, with a 200 ms fade in', () => {
    const css = presentCss('bbbbbbb', 'aaaaaaa', true);
    expect(css).toContain('body>section.slide{position:absolute!important');
    expect(css).toContain('[data-slide="bbbbbbb"]{opacity:1!important;visibility:visible!important;z-index:2');
    expect(css).toContain('transition:opacity 200ms');
    // The slide it leaves stays under the new one until the fade ends.
    expect(css).toContain('[data-slide="aaaaaaa"]{opacity:1!important;visibility:visible!important;z-index:1');
  });
  test('no fade: no transition, and the old slide is not kept', () => {
    const css = presentCss('bbbbbbb', 'aaaaaaa', false);
    expect(css).not.toContain('transition:opacity');
    expect(css).not.toContain('aaaaaaa');
  });
  test('showPresentSlide writes the stage style of a stage document', () => {
    const doc = stageFor(DECK, null);
    showPresentSlide(doc, 'aaaaaaa', null, false);
    expect(doc.getElementById(STAGE_STYLE_ID)?.textContent).toBe(presentCss('aaaaaaa', null, false));
    expect(ids(doc)).toEqual(['aaaaaaa', 'bbbbbbb']);
  });
});

describe('quietMedia', () => {
  const MEDIA = `<!doctype html><html data-kortix-deck="1"><head></head><body>
<section class="slide" data-slide="aaaaaaa"><video data-el="v000001" src="a.mp4"></video></section>
<section class="slide" data-slide="bbbbbbb"><video data-el="v000002" src="b.mp4"></video><audio data-el="a000003" src="c.mp3"></audio></section>
</body></html>`;
  const setup = () => {
    const doc = new win.DOMParser().parseFromString(MEDIA, 'text/html') as unknown as Document;
    const paused: string[] = [];
    for (const el of doc.querySelectorAll<HTMLMediaElement>('video, audio')) {
      el.pause = () => void paused.push(el.getAttribute('data-el')!);
      el.muted = false;
    }
    return { doc, paused };
  };
  test('pauses media of the slides not shown and keeps the shown slide playing', () => {
    const { doc, paused } = setup();
    quietMedia(doc, 'aaaaaaa', false);
    expect(paused).toEqual(['v000002', 'a000003']);
    expect(doc.querySelector<HTMLMediaElement>('video')!.muted).toBe(false);
  });
  test('mute: every media element is muted (the presenter window)', () => {
    const { doc } = setup();
    quietMedia(doc, 'bbbbbbb', true);
    expect([...doc.querySelectorAll<HTMLMediaElement>('video, audio')].every((m) => m.muted)).toBe(true);
  });
});

describe('stageReady', () => {
  const doc = (url: string, readyState: string, sheets: (object | null)[] = []) =>
    ({ URL: url, readyState, querySelectorAll: () => sheets.map((sheet) => ({ sheet })) }) as unknown as Document;

  test('is true once the srcdoc page is parsed, before its images and fonts load', () => {
    expect(stageReady(doc('about:srcdoc', 'interactive'))).toBe(true);
    expect(stageReady(doc('about:srcdoc', 'complete'))).toBe(true);
  });

  test('waits for every linked stylesheet, up to a time box', () => {
    const pending = doc('about:srcdoc', 'interactive', [{}, null]);
    expect(stageReady(pending)).toBe(false);
    expect(stageReady(pending, 2999)).toBe(false);
    expect(stageReady(pending, STAGE_STYLES_WAIT_MS)).toBe(true);
    expect(stageReady(doc('about:srcdoc', 'interactive', [{}, {}]))).toBe(true);
    // The time box never shows a page still parsing.
    expect(stageReady(doc('about:srcdoc', 'loading'), 60_000)).toBe(false);
  });

  test('is false while the srcdoc page parses, for the first blank page, and with no document', () => {
    expect(stageReady(doc('about:srcdoc', 'loading'))).toBe(false);
    expect(stageReady(doc('about:blank', 'complete'))).toBe(false);
    expect(stageReady(null)).toBe(false);
  });
});
