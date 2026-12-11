import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { deckToPptxPlan, missingParts, type MeasuredText } from './deck-export-pptx';
import { ExportAborted, loadFrame, measureSlideElement, paragraphsOf, unrotateSnapshotClone, type AssetReader, type Snapshotter } from './deck-measure';
import { safeLink } from './deck-print';

const VIEW = 'https://files.example.test/v1/artifacts/s/TOKEN123/index.html';
let win: Window;
let restore: () => void;

beforeAll(() => {
  win = new Window({ url: VIEW, width: 1920, height: 1080 });
  // happy-dom lays nothing out: every box is 100 × 40.
  const proto = win.Element.prototype as unknown as { getBoundingClientRect: () => unknown };
  const orig = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function () {
    return { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40, x: 0, y: 0 };
  };
  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  g.document = win.document;
  restore = () => {
    proto.getBoundingClientRect = orig;
    g.document = prevDoc;
  };
});
afterAll(() => restore());

const noAssets: AssetReader = { dataUrl: async () => null, picture: async () => null, inlineCss: async (c) => c };
const noSnap: Snapshotter = {
  png: async () => { throw new Error('no snapshots here'); },
  jpeg: async () => { throw new Error('no snapshots here'); },
  canvas: async () => { throw new Error('no snapshots here'); },
};

function slideOf(body: string): HTMLElement {
  const doc = win.document as unknown as Document;
  doc.body.innerHTML = `<section class="slide" data-slide="s1aaaaa" style="width:1920px;height:1080px">${body}</section>`;
  return doc.querySelector('section') as HTMLElement;
}

describe('measure: opacity', () => {
  test('a half-transparent text element is faded once, by the plan', async () => {
    const slide = slideOf('<p data-el="e1aaaaa" style="position:absolute;opacity:0.5;color:rgb(10, 20, 30)">Half</p>');
    const m = await measureSlideElement(slide, { id: 's1aaaaa', skip: false, notes: '' }, noAssets, noSnap);
    const text = m.elements.find((e) => e.kind === 'text') as MeasuredText;
    expect(text.opacity).toBe(0.5);
    // The run keeps its own color; the plan applies the element's opacity.
    expect(text.paragraphs[0].runs[0].color).toBe('rgba(10, 20, 30, 1)');
    const plan = deckToPptxPlan({ title: 'T', slides: [m] });
    const item = plan.slides[0].items.find((i) => i.type === 'text')!;
    const run = (item as { runs: { options: { color?: string; transparency?: number } }[] }).runs[0];
    expect(run.options.transparency).toBe(50);
  });
});

describe('measure: links', () => {
  test('a link keeps its written href when it is absolute http(s) or mailto', () => {
    const slide = slideOf('<p data-el="e1aaaaa"><a href="https://example.com/r">a</a> <a href="mailto:x@example.com">b</a></p>');
    const runs = paragraphsOf(slide.querySelector('p')!)[0].runs;
    expect(runs.map((r) => r.link)).toEqual(['https://example.com/r', undefined, 'mailto:x@example.com']);
  });

  test('a relative or in-deck link never becomes a URL under the signed view', () => {
    const slide = slideOf('<p data-el="e1aaaaa"><a href="assets/a.pdf">a</a> <a href="#slide-s2aaaaa">b</a> <a href="/x">c</a></p>');
    const runs = paragraphsOf(slide.querySelector('p')!)[0].runs;
    for (const r of runs) expect(r.link ?? '').not.toContain('TOKEN123');
    expect(runs.find((r) => r.text === 'b')?.link).toBe('#slide-s2aaaaa');
    expect(runs.find((r) => r.text === 'a')?.link).toBeUndefined();
  });

  test('the view URL given to the measure wins over the frame base', () => {
    const slide = slideOf('<p data-el="e1aaaaa"><a href="https://cdn.example.test/x">a</a></p>');
    // The frame's own base is the view in this test; the caller names another view host.
    const runs = paragraphsOf(slide.querySelector('p')!, 'https://cdn.example.test/v1/artifacts/s/T/index.html')[0].runs;
    expect(runs[0].link).toBeUndefined();
  });

  test('safeLink drops an absolute URL under the view base', () => {
    expect(safeLink(`${VIEW.replace('index.html', '')}assets/a.pdf`, VIEW)).toBeUndefined();
    expect(safeLink('https://files.example.test/v1/artifacts/s/OTHER/x', VIEW)).toBeUndefined();
    expect(safeLink('https://example.com/a', VIEW)).toBe('https://example.com/a');
    expect(safeLink('javascript:alert(1)', VIEW)).toBeUndefined();
  });
});

describe('measure: paragraphs', () => {
  test('a block split by <br> keeps its top margin on its first line and its bottom margin on its last', () => {
    const slide = slideOf('<div data-el="e1aaaaa"><p style="margin:10px 0 20px">a<br>b<br>c</p></div>');
    const paras = paragraphsOf(slide.querySelector('div')!);
    expect(paras.map((p) => [p.spaceBefore, p.spaceAfter])).toEqual([[10, 0], [0, 0], [0, 20]]);
  });
});

describe('loadFrame', () => {
  const fakeSignal = (aborted: boolean) => {
    const listeners = new Set<() => void>();
    return {
      aborted,
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
      fire: () => [...listeners].forEach((fn) => fn()),
      listeners,
    };
  };

  test('an already-aborted export appends no frame', async () => {
    const doc = win.document as unknown as Document;
    const frame = doc.createElement('iframe');
    const signal = fakeSignal(true);
    await expect(loadFrame(frame, signal as unknown as AbortSignal, 'x')).rejects.toBeInstanceOf(ExportAborted);
    expect(frame.isConnected).toBe(false);
    expect(signal.listeners.size).toBe(0);
  });

  test('a loaded frame leaves no abort listener behind', async () => {
    const doc = win.document as unknown as Document;
    const frame = doc.createElement('iframe');
    const signal = fakeSignal(false);
    const p = loadFrame(frame, signal as unknown as AbortSignal, 'x');
    frame.dispatchEvent(new (win.Event as unknown as typeof Event)('load'));
    await p;
    expect(signal.listeners.size).toBe(0);
    frame.remove();
  });

  test('an abort while loading rejects and takes its listener off', async () => {
    const doc = win.document as unknown as Document;
    // A stand-in that never loads.
    const frame = doc.createElement('div') as unknown as HTMLIFrameElement;
    const signal = fakeSignal(false);
    const p = loadFrame(frame, signal as unknown as AbortSignal, 'x');
    expect(signal.listeners.size).toBe(1);
    signal.fire();
    await expect(p).rejects.toBeInstanceOf(ExportAborted);
    expect(signal.listeners.size).toBe(0);
    frame.remove();
  });
});

describe('measure: parts that cannot be drawn', () => {
  test('a failed snapshot is counted, not silently dropped', async () => {
    const slide = slideOf('<div data-el="e1aaaaa" data-kind="chart" style="position:absolute">x</div>');
    const m = await measureSlideElement(slide, { id: 's1aaaaa', skip: false, notes: '' }, noAssets, noSnap);
    expect(m.missing).toBeGreaterThanOrEqual(1);
    expect(missingParts({ title: 'T', slides: [m, { ...m, missing: 2 }] })).toBe((m.missing ?? 0) + 2);
  });
});

describe('measure: transforms', () => {
  test('a group child turns with its group: the rotations add', async () => {
    const slide = slideOf('<div data-el="g1aaaaa" data-kind="group" style="position:absolute;transform:matrix(0.984808, 0.173648, -0.173648, 0.984808, 0, 0)"><p data-el="e1aaaaa" style="position:absolute;transform:matrix(0.996195, 0.087156, -0.087156, 0.996195, 0, 0)">x</p></div>');
    const m = await measureSlideElement(slide, { id: 's1aaaaa', skip: false, notes: '' }, noAssets, noSnap);
    const text = m.elements.find((e) => e.kind === 'text')!;
    expect(text.box.rotate).toBeCloseTo(15, 1);
  });

  test('a snapshot crop puts every transform back with its !important', async () => {
    const slide = slideOf('<div data-el="g1aaaaa" data-kind="chart" style="position:absolute;transform:matrix(0.984808, 0.173648, -0.173648, 0.984808, 0, 0) !important">c</div>');
    await measureSlideElement(slide, { id: 's1aaaaa', skip: false, notes: '' }, noAssets, noSnap);
    const el = slide.querySelector('[data-el]') as HTMLElement;
    expect(el.style.getPropertyPriority('transform')).toBe('important');
    expect(el.style.getPropertyValue('transform')).toContain('matrix');
  });

  test('a snapshot clone draws its element unrotated: the pptx turns the picture once', () => {
    const slide = slideOf(
      '<div data-el="g1aaaaa" style="transform:rotate(10deg)"><svg data-el="c1aaaaa" data-kind="chart" data-kx-snap="on" style="transform:rotate(8deg)"><rect/></svg></div>',
    );
    slide.style.transform = 'scale(1)';
    slide.setAttribute('data-kx-snap', 'root');
    const clone = slide.cloneNode(true) as HTMLElement;
    unrotateSnapshotClone(clone);
    for (const sel of ['[data-el="c1aaaaa"]', '[data-el="g1aaaaa"]']) {
      const el = clone.querySelector(sel) as HTMLElement;
      expect(el.style.getPropertyValue('transform')).toBe('none');
      expect(el.style.getPropertyPriority('transform')).toBe('important');
    }
    // The slide itself and the live slide are left alone.
    expect(clone.style.getPropertyValue('transform')).toBe('scale(1)');
    expect((slide.querySelector('[data-el="c1aaaaa"]') as HTMLElement).style.getPropertyValue('transform')).toBe('rotate(8deg)');
  });

  test('a whole-slide or background clone keeps every transform', () => {
    const slide = slideOf('<div data-el="g1aaaaa" style="transform:rotate(10deg)">x</div>');
    slide.setAttribute('data-kx-snap', 'bg');
    const clone = slide.cloneNode(true) as HTMLElement;
    unrotateSnapshotClone(clone);
    expect((clone.querySelector('[data-el]') as HTMLElement).style.getPropertyValue('transform')).toBe('rotate(10deg)');
  });
});
