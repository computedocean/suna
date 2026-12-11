/**
 * The built-in slide layouts of a `kortix-deck` v1 document. Framework-free.
 *
 * The ids, class names and structure match the kortix-slides skill
 * (`references/layouts.md`), so a deck the agent writes and a deck made in the editor use one
 * rule set. A layout is a `section.slide` with an `l-<id>` class. Its elements are in flow and
 * use the `.ts-*` text styles plus the skill's structural classes (`cols`, `col`, `media`,
 * `overlay`, `list`, `data`, `steps`, `step`). `html()` calls `newId()` for every `data-el`, so
 * two inserts never share an id.
 */

import { newId } from './deck-ids';

export type LayoutId =
  | 'blank'
  | 'title'
  | 'section'
  | 'title-body'
  | 'bullets'
  | 'two-columns'
  | 'comparison'
  | 'big-number'
  | 'quote'
  | 'image-left'
  | 'image-full'
  | 'summary-table'
  | 'timeline'
  | 'closing';

export interface SlideLayout {
  id: LayoutId;
  /** English display name; the UI translates it by id. */
  label: string;
  /** The class on `section.slide`, always `l-<id>`. */
  className: string;
  /** The slide's children with fresh `data-el` ids. */
  body(): string;
  /** A whole `<section class="slide l-<id>">` with fresh ids. Pass it to `addSlide`. */
  html(): string;
}

/**
 * Image placeholders are an `<img>` with a data: SVG inside `div.media[data-kind=image]`, the
 * skill's image markup. The wrapper is the selectable image element (the img has no id of its
 * own), so "Replace image" swaps the inner `src` and the frame and `object-fit:cover` stay.
 * The square SVG covers any frame.
 */
function placeholderSvg(fill: string, glyph: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="${fill}"/>` +
    `<g fill="none" stroke="${glyph}" stroke-width="1.2" stroke-linejoin="round">` +
    `<rect x="44" y="45" width="12" height="10" rx="1"/><path d="M44 53l3.5-3.5 3 3 2-2 3.5 3.5"/></g>` +
    `<circle cx="53" cy="48" r="1" fill="${glyph}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const LIGHT_PLACEHOLDER = placeholderSvg('#eef0f4', '#9aa0ad');
const DARK_PLACEHOLDER = placeholderSvg('#3a3f4b', '#8a90a0');

function layout(id: LayoutId, label: string, body: (id: () => string) => string): SlideLayout {
  const className = `l-${id}`;
  const makeBody = () => body(newId);
  return {
    id,
    label,
    className,
    body: makeBody,
    html: () => {
      // Every slide carries its notes aside (empty until someone writes notes), as the skill's slides do.
      const inner = makeBody();
      return `<section class="slide ${className}">\n${inner ? `${inner}\n` : ''}  <aside class="notes"></aside>\n</section>`;
    },
  };
}

const lines = (...parts: string[]) => parts.map((p) => `  ${p}`).join('\n');

export const LAYOUTS: readonly SlideLayout[] = [
  layout('blank', 'Blank', () => ''),

  layout('title', 'Title', (id) =>
    lines(
      `<p class="ts-eyebrow" data-el="${id()}">Eyebrow</p>`,
      `<h1 class="ts-title" data-el="${id()}">Title</h1>`,
      `<p class="ts-subtitle" data-el="${id()}">Add a subtitle</p>`,
    ),
  ),

  layout('section', 'Section', (id) =>
    lines(`<p class="ts-eyebrow" data-el="${id()}">Part 1</p>`, `<h2 class="ts-title" data-el="${id()}">Section title</h2>`),
  ),

  layout('title-body', 'Title + body', (id) =>
    lines(
      `<h2 class="ts-heading" data-el="${id()}">Title</h2>`,
      `<p class="ts-body" data-el="${id()}">Add your point. Two or three sentences keep the slide readable from the back of the room.</p>`,
    ),
  ),

  layout('bullets', 'Bullets', (id) =>
    lines(
      `<h2 class="ts-heading" data-el="${id()}">Title</h2>`,
      `<ul class="list ts-body" data-el="${id()}">`,
      `  <li>Add your point</li>`,
      `  <li>Add your point</li>`,
      `  <li>Add your point</li>`,
      `</ul>`,
    ),
  ),

  layout('two-columns', 'Two columns', (id) =>
    lines(
      `<h2 class="ts-heading" data-el="${id()}">Title</h2>`,
      `<div class="cols" data-el="${id()}">`,
      ...['First column', 'Second column'].flatMap((name) => [
        `  <div class="col" data-el="${id()}">`,
        `    <h3 class="ts-subtitle" data-el="${id()}">${name}</h3>`,
        `    <p class="ts-body" data-el="${id()}">Add your point</p>`,
        `  </div>`,
      ]),
      `</div>`,
    ),
  ),

  layout('comparison', 'Comparison', (id) =>
    lines(
      `<h2 class="ts-heading" data-el="${id()}">Title</h2>`,
      `<div class="cols" data-el="${id()}">`,
      ...[
        ['col', 'Option A'],
        ['col is-pick', 'Option B · recommended'],
      ].flatMap(([cls, name]) => [
        `  <div class="${cls}" data-el="${id()}">`,
        `    <p class="ts-eyebrow" data-el="${id()}">${name}</p>`,
        `    <h3 class="ts-subtitle" data-el="${id()}">Name the option</h3>`,
        `    <p class="ts-body" data-el="${id()}">Add your point</p>`,
        `    <p class="ts-caption" data-el="${id()}">Cost · time to effect</p>`,
        `  </div>`,
      ]),
      `</div>`,
    ),
  ),

  layout('big-number', 'Big number', (id) =>
    lines(
      `<p class="ts-eyebrow" data-el="${id()}">What the number measures</p>`,
      `<p class="ts-stat" data-el="${id()}">87%</p>`,
      `<p class="ts-subtitle" data-el="${id()}">Say what the number means</p>`,
    ),
  ),

  layout('quote', 'Quote', (id) =>
    lines(
      `<blockquote class="ts-quote" data-el="${id()}">“Add a quote that makes the point in one sentence.”</blockquote>`,
      `<p class="ts-caption" data-el="${id()}">Name, role</p>`,
    ),
  ),

  layout('image-left', 'Image left', (id) =>
    lines(
      `<div class="media" data-kind="image" data-el="${id()}"><img src="${LIGHT_PLACEHOLDER}" alt=""></div>`,
      `<div class="col" data-el="${id()}">`,
      `  <p class="ts-eyebrow" data-el="${id()}">Eyebrow</p>`,
      `  <h2 class="ts-heading" data-el="${id()}">Title</h2>`,
      `  <p class="ts-body" data-el="${id()}">Add your point</p>`,
      `</div>`,
    ),
  ),

  layout('image-full', 'Full-bleed image', (id) =>
    lines(
      `<div class="media" data-kind="image" data-el="${id()}"><img src="${DARK_PLACEHOLDER}" alt=""></div>`,
      `<div class="overlay" data-el="${id()}">`,
      `  <p class="ts-eyebrow" data-el="${id()}">Eyebrow</p>`,
      `  <h2 class="ts-title" data-el="${id()}">Title</h2>`,
      `</div>`,
    ),
  ),

  layout('summary-table', 'Summary table', (id) =>
    lines(
      `<h2 class="ts-heading" data-el="${id()}">Title</h2>`,
      `<table class="data" data-el="${id()}">`,
      `  <thead><tr><th>Item</th><th class="num">Value</th><th>Owner</th></tr></thead>`,
      `  <tbody>`,
      `    <tr><td>Add an item</td><td class="num">0</td><td>Name</td></tr>`,
      `    <tr><td>Add an item</td><td class="num">0</td><td>Name</td></tr>`,
      `    <tr><td>Add an item</td><td class="num">0</td><td>Name</td></tr>`,
      `    <tr class="is-total"><td>Total</td><td class="num">0</td><td></td></tr>`,
      `  </tbody>`,
      `</table>`,
    ),
  ),

  layout('timeline', 'Timeline', (id) =>
    lines(
      `<h2 class="ts-heading" data-el="${id()}">Title</h2>`,
      `<div class="steps" data-el="${id()}">`,
      ...['Step 1', 'Step 2', 'Step 3', 'Step 4'].map(
        (when, i) =>
          `  <div class="${i === 0 ? 'step is-now' : 'step'}" data-el="${id()}"><p class="ts-caption" data-el="${id()}">${when}</p><p class="ts-body" data-el="${id()}">Add a milestone</p></div>`,
      ),
      `</div>`,
    ),
  ),

  layout('closing', 'Closing', (id) =>
    lines(
      `<p class="ts-eyebrow" data-el="${id()}">The decision</p>`,
      `<h2 class="ts-title" data-el="${id()}">The one line to remember</h2>`,
      `<p class="ts-subtitle" data-el="${id()}">Add the next step</p>`,
    ),
  ),
];

export function layoutById(id: string): SlideLayout | undefined {
  return LAYOUTS.find((l) => l.id === id);
}

/**
 * The layout CSS, first in `#deck-theme`. A verbatim copy of the "Layout CSS" block of the
 * kortix-slides skill (`references/layouts.md`); `deck-layouts.test.ts` fails when they differ.
 * It reads only theme variables, so it works with every style.
 */
export const LAYOUT_CSS = `
body{margin:0}
.slide>.notes{display:none}
.slide img{display:block;max-width:100%}
.media{overflow:hidden;border-radius:var(--radius)}
.media img{width:100%;height:100%;object-fit:cover}
.col{display:flex;flex-direction:column;gap:24px;min-width:0}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:96px;flex:1;min-height:0;align-items:start}
.slide.l-title{justify-content:center}
.l-title .ts-title{max-width:1500px}
.l-title .ts-subtitle{max-width:1200px}
.slide.l-section{justify-content:flex-end;background:var(--section-bg);color:var(--section-ink)}
.l-section .ts-eyebrow,.l-section .ts-subtitle{color:var(--section-ink)}
.l-title-body .ts-body{max-width:1240px}
.l-bullets .list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:36px;max-width:1400px}
.l-bullets .list li{position:relative;padding-left:52px}
.l-bullets .list li::before{content:"";position:absolute;left:0;top:.55em;width:18px;height:18px;border-radius:50%;background:var(--accent)}
.l-comparison .cols{flex:none;align-items:stretch}
.l-comparison .col{background:var(--surface);border-radius:var(--radius);padding:64px}
.l-comparison .col.is-pick{background:var(--accent);color:var(--accent-ink)}
.l-comparison .col.is-pick *{color:var(--accent-ink)}
.slide.l-big-number{justify-content:center}
.l-big-number .ts-subtitle{max-width:1100px}
.slide.l-quote{justify-content:center}
.l-quote .ts-quote{max-width:1500px;margin:0}
.slide.l-image-left{display:grid;grid-template-columns:820px 1fr;grid-template-rows:100%;gap:112px;padding:0 140px 0 0;align-items:center}
.l-image-left .media{height:100%;border-radius:0}
.slide.l-image-full{padding:0;justify-content:flex-end}
.l-image-full .media{position:absolute;inset:0;border-radius:0}
.l-image-full .overlay{position:relative;padding:280px 140px 120px;background:linear-gradient(180deg,rgba(0,0,0,0),rgba(0,0,0,.72));color:#fff;display:flex;flex-direction:column;gap:24px}
.l-image-full .overlay .ts-eyebrow,.l-image-full .overlay .ts-caption{color:#fff}
table.data{width:100%;border-collapse:collapse;font:400 30px/1.35 var(--font-body)}
table.data th{text-align:left;font:600 22px/1.3 var(--font-body);letter-spacing:.06em;text-transform:uppercase;color:var(--muted);padding:0 32px 20px 0;border-bottom:2px solid var(--ink)}
table.data td{padding:22px 32px 22px 0;border-bottom:1px solid var(--line);vertical-align:top}
table.data .num{text-align:right;font-variant-numeric:tabular-nums}
table.data tr.is-total td{font-weight:600;border-bottom:none}
.l-timeline .steps{display:grid;grid-template-columns:repeat(4,1fr);gap:48px;margin:auto 0}
.l-timeline .step{display:flex;flex-direction:column;gap:16px;padding-top:40px;border-top:4px solid var(--line);min-width:0}
.l-timeline .step.is-now{border-top-color:var(--accent)}
.slide.l-closing{justify-content:center}
.chart{display:block;flex:none}`.trim();
