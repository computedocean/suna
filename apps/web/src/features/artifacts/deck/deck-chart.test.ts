import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  CHART_TYPES,
  chartPalette,
  niceScale,
  parseChartSpec,
  renderChart,
  sampleChart,
  setChartSpec,
  type ChartSpec,
} from './deck-chart';
import { elementKind, insertElement, parseDeck } from './deck-model';

let win: Window;
beforeAll(() => {
  win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', {
    value: win.DOMParser,
    configurable: true,
    writable: true,
  });
});

const svgOf = (markup: string) => {
  const doc = new win.DOMParser().parseFromString(`<body>${markup}</body>`, 'text/html');
  return doc.body.firstElementChild as unknown as Element;
};

const BARS: ChartSpec = {
  type: 'column',
  labels: ['Q1', 'Q2', 'Q3', 'Q4'],
  series: [
    { name: '2025', values: [12, 19, 15, 24] },
    { name: '2026', values: [16, 22, 21, 30] },
  ],
};

describe('niceScale', () => {
  test('round ticks from 0 that cover the maximum', () => {
    expect(niceScale(0, 30)).toEqual({ min: 0, max: 30, step: 5 });
    expect(niceScale(0, 24)).toEqual({ min: 0, max: 25, step: 5 });
    expect(niceScale(0, 0.8)).toEqual({ min: 0, max: 0.8, step: 0.2 });
    expect(niceScale(0, 0)).toEqual({ min: 0, max: 1, step: 0.2 });
  });
  test('a negative minimum gets ticks below zero', () => {
    const s = niceScale(-12, 30);
    expect(s.min).toBeLessThanOrEqual(-12);
    expect(s.max).toBeGreaterThanOrEqual(30);
    expect(s.min % s.step).toBeCloseTo(0);
  });
});

describe('renderChart', () => {
  test('column: one bar per value, data-chart holds the spec, axis labels in the body font', () => {
    const svg = svgOf(renderChart(BARS));
    expect(svg.localName).toBe('svg');
    expect(svg.getAttribute('data-kind')).toBe('chart');
    expect(JSON.parse(svg.getAttribute('data-chart')!)).toEqual(BARS);
    expect(svg.querySelectorAll('[data-part="bars"] rect')).toHaveLength(8);
    const text = svg.querySelector('text')!;
    expect(svg.querySelector('[data-part="labels"]')!.getAttribute('style')).toContain(
      'font-family:var(--font-body)',
    );
    expect(text).toBeTruthy();
    expect(svg.textContent).toContain('Q3');
  });
  test('series colors come from the theme: the accent first', () => {
    const svg = svgOf(renderChart(BARS));
    const bars = [...svg.querySelectorAll('[data-part="bars"] rect')];
    expect(bars[0].getAttribute('style')).toContain(chartPalette(0));
    expect(bars[1].getAttribute('style')).toContain(chartPalette(1));
    expect(chartPalette(0)).toContain('var(--accent)');
  });
  test('two or more series get a legend; one does not', () => {
    expect(svgOf(renderChart(BARS)).querySelector('[data-part="legend"]')).toBeTruthy();
    const one = { ...BARS, series: [BARS.series[0]] };
    expect(svgOf(renderChart(one)).querySelector('[data-part="legend"]')).toBeNull();
  });
  test('bar: horizontal bars, widths grow with the value', () => {
    const svg = svgOf(renderChart({ ...BARS, type: 'bar', series: [BARS.series[0]] }));
    const widths = [...svg.querySelectorAll('[data-part="bars"] rect')].map((r) =>
      Number(r.getAttribute('width')),
    );
    expect(widths).toHaveLength(4);
    expect(widths[3]).toBeGreaterThan(widths[0]);
    expect(widths[1]).toBeGreaterThan(widths[2]);
  });
  test('line: one polyline per series with a point per label', () => {
    const svg = svgOf(renderChart({ ...BARS, type: 'line' }));
    const lines = [...svg.querySelectorAll('[data-part="lines"] polyline')];
    expect(lines).toHaveLength(2);
    expect(lines[0].getAttribute('points')!.trim().split(/\s+/)).toHaveLength(4);
  });
  test('pie and donut: one slice per label of the first series', () => {
    const spec: ChartSpec = {
      type: 'pie',
      labels: ['A', 'B', 'C', 'D'],
      series: [{ name: 'Share', values: [40, 30, 20, 10] }],
    };
    expect(svgOf(renderChart(spec)).querySelectorAll('[data-part="slices"] path')).toHaveLength(4);
    const donut = svgOf(renderChart({ ...spec, type: 'donut' }));
    const d = donut.querySelector('[data-part="slices"] path')!.getAttribute('d')!;
    // An annulus slice: two arcs.
    expect(d.match(/A/g)).toHaveLength(2);
  });
  test('a single 100% slice still draws', () => {
    const svg = svgOf(
      renderChart({ type: 'pie', labels: ['All'], series: [{ name: 's', values: [5] }] }),
    );
    expect(svg.querySelectorAll('[data-part="slices"] path')).toHaveLength(1);
    expect(svg.innerHTML).not.toContain('NaN');
  });
  test('labels are escaped, and empty or bad data draws no NaN', () => {
    const svg = renderChart({
      type: 'column',
      labels: ['<b>&"x"'],
      series: [{ name: 'a<', values: [Number.NaN] }],
    });
    expect(svg).not.toContain('<b>');
    expect(svg).not.toContain('NaN');
    expect(renderChart({ type: 'line', labels: [], series: [] })).not.toContain('NaN');
    expect(renderChart({ type: 'donut', labels: ['a'], series: [{ name: 'x', values: [0] }] })).not.toContain('NaN');
  });
  test('every chart type renders', () => {
    for (const type of CHART_TYPES) expect(svgOf(renderChart(sampleChart(type))).localName).toBe('svg');
  });
});

describe('sampleChart and parseChartSpec', () => {
  test('sample data: 4 categories; bars and lines 2 series, pie and donut 1', () => {
    for (const type of CHART_TYPES) {
      const s = sampleChart(type);
      expect(s.type).toBe(type);
      expect(s.labels).toHaveLength(4);
      expect(s.series.length).toBe(type === 'pie' || type === 'donut' ? 1 : 2);
      for (const series of s.series) expect(series.values).toHaveLength(4);
    }
  });
  test('sample names can be translated', () => {
    const s = sampleChart('column', { series: (n) => `Reihe ${n}`, labels: ['A', 'B', 'C', 'D'] });
    expect(s.series[0].name).toBe('Reihe 1');
    expect(s.labels).toEqual(['A', 'B', 'C', 'D']);
  });
  test('parseChartSpec validates and normalizes', () => {
    expect(parseChartSpec(JSON.stringify(BARS))).toEqual(BARS);
    expect(parseChartSpec('nope')).toBeNull();
    expect(parseChartSpec(JSON.stringify({ type: 'radar', labels: [], series: [] }))).toBeNull();
    expect(
      parseChartSpec(JSON.stringify({ type: 'pie', labels: ['a', 2], series: [{ name: 1, values: ['3', 'x'] }] })),
    ).toEqual({ type: 'pie', labels: ['a', '2'], series: [{ name: '1', values: [3, 0] }] });
  });
});

describe('in a deck', () => {
  const DECK = `<!doctype html><html data-kortix-deck="1"><head><style id="deck-theme">:root{--accent:#3b5bfd}</style></head><body>
<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1">T</h1></section></body></html>`;

  test('an inserted chart is a chart element', () => {
    const r = insertElement(DECK, 's1aaaaa', renderChart(BARS, { style: 'position:absolute;left:0px;top:0px;width:1200px;height:675px' }));
    const el = parseDeck(r.html).element(r.elements![0])!;
    expect(elementKind(el)).toBe('chart');
    expect(el.getAttribute('style')).toContain('width:1200px');
  });
  test('setChartSpec writes the spec and draws it again, keeping the box', () => {
    const r = insertElement(DECK, 's1aaaaa', renderChart(BARS, { style: 'position:absolute;left:10px;top:20px;width:600px;height:400px' }));
    const id = r.elements![0];
    const next = setChartSpec(r.html, id, { ...BARS, type: 'line' });
    expect(next.slides).toEqual(['s1aaaaa']);
    const el = parseDeck(next.html).element(id)!;
    expect(JSON.parse(el.getAttribute('data-chart')!).type).toBe('line');
    expect(el.querySelectorAll('[data-part="lines"] polyline')).toHaveLength(2);
    expect(el.querySelector('[data-part="bars"]')).toBeNull();
    expect(el.getAttribute('style')).toContain('left:10px');
    expect(el.getAttribute('data-el')).toBe(id);
  });
  test('setChartSpec on an unknown id changes nothing', () => {
    expect(setChartSpec(DECK, 'nope', BARS).slides).toEqual([]);
  });
});

describe('parseChartSpec limits', () => {
  test('at most 50 labels and 12 series; values clamped to ±1e15', () => {
    const labels = Array.from({ length: 80 }, (_, i) => `L${i}`);
    const series = Array.from({ length: 20 }, (_, i) => ({ name: `S${i}`, values: labels.map(() => 1e300) }));
    const spec = parseChartSpec(JSON.stringify({ type: 'column', labels, series }))!;
    expect(spec.labels).toHaveLength(50);
    expect(spec.series).toHaveLength(12);
    expect(spec.series[0].values).toHaveLength(50);
    expect(Math.max(...spec.series[0].values)).toBe(1e15);
    const neg = parseChartSpec(JSON.stringify({ type: 'line', labels: ['a'], series: [{ name: 'x', values: [-1e300] }] }))!;
    expect(neg.series[0].values[0]).toBe(-1e15);
  });
  test('niceScale never returns a step of 0 or less, and huge ranges still render', () => {
    for (const [a, b] of [[0, 0], [5, 5], [-1e15, 1e15], [1e15, 1e15]] as const) {
      const s = niceScale(a, b);
      expect(s.step).toBeGreaterThan(0);
      expect(Number.isFinite(s.max)).toBe(true);
    }
    const svg = renderChart({ type: 'column', labels: ['a', 'b'], series: [{ name: 's', values: [1e15, -1e15] }] });
    expect(svg).not.toContain('NaN');
    expect(svg).not.toContain('Infinity');
  });
});
