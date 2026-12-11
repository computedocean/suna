# Layouts

Fourteen layouts. The editor offers the same ids in its "New slide" menu. A
slide uses one layout: put `l-<id>` on the `<section class="slide">`.

Rules for every layout:

- Copy the HTML, then replace the copy and the ids. Every `data-slide` and
  `data-el` in the deck is unique. Make each id 7 random characters of
  `a-z0-9` (`q7m2x9c`). The ids below are examples only.
- Keep the class names. The layout CSS and the editor read them.
- An image wrapper is `<div class="media" data-kind="image" data-el="…">`
  with one `<img>` inside. The `data-el` goes on the wrapper, not the `img`.
- Delete an element you do not need. Do not leave placeholder text.
- Every slide ends with `<aside class="notes">`.
- Vary the layouts. Do not use one layout three times in a row.

## Layout CSS

Paste this block first into `<style id="deck-theme">`. Paste the style from
`styles.md` after it. The block reads only the theme variables, so it works
with every style. A rule that changes a whole slide uses `.slide.l-<id>`, so
it beats the style's `.slide` rule; a style that changes a layout uses the
same selector and wins because it comes later.

```css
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
.chart{display:block;flex:none}
```

## The layouts

### `blank`

An empty slide. Use it for a full custom composition: a diagram, a chart
alone, or absolute elements.

```html
<section class="slide l-blank" data-slide="b4k8w2n" data-name="Blank">
  <aside class="notes">What this slide says, in two or three sentences.</aside>
</section>
```

### `title`

The cover. One per deck, first. Mark it with `data-thumbnail` on `<html>`.

```html
<section class="slide l-title" data-slide="t9c3m1x" data-name="Cover">
  <p class="ts-eyebrow" data-el="t9c3e01">Board review · Q3 2026</p>
  <h1 class="ts-title" data-el="t9c3e02">Retention, not acquisition, will carry next year's growth</h1>
  <p class="ts-subtitle" data-el="t9c3e03">What changed in Q3, what it costs, and the three decisions we need today</p>
  <aside class="notes">Open with the claim. Say the three decisions up front so the board listens for them.</aside>
</section>
```

### `section`

A divider between parts of a long deck (12+ slides). It uses the section
colors. Keep it to an eyebrow, a heading and at most one line under it.

```html
<section class="slide l-section" data-slide="s2v7p4q" data-name="Part 2">
  <p class="ts-eyebrow" data-el="s2v7e01">Part 2</p>
  <h2 class="ts-title" data-el="s2v7e02">Where the churn comes from</h2>
  <aside class="notes">Transition: we saw the size of the problem; now its cause.</aside>
</section>
```

### `title-body`

One assertion and one short paragraph. Use it when the point needs a sentence
of reasoning, not a list.

```html
<section class="slide l-title-body" data-slide="h5n2k8d" data-name="Context">
  <h2 class="ts-heading" data-el="h5n2e01">Small accounts churn three times faster than large ones</h2>
  <p class="ts-body" data-el="h5n2e02">Accounts under 10 seats left at 6.1% a month in Q3. Accounts over 50 seats left at 1.9%. The gap opened in May, when we removed onboarding calls for small plans.</p>
  <aside class="notes">Give the two numbers slowly. The May change is the cause we test on the next slide.</aside>
</section>
```

### `bullets`

Three to five parallel points. Each point is one line or two at most.

```html
<section class="slide l-bullets" data-slide="u8f3j6r" data-name="Causes">
  <h2 class="ts-heading" data-el="u8f3e01">Three causes explain 80% of small-account churn</h2>
  <ul class="list ts-body" data-el="u8f3e02">
    <li>No onboarding call: 41% of churned accounts never set up a second user</li>
    <li>Price step at seat 6: a 38% jump that small teams hit in month two</li>
    <li>No admin role: the buyer cannot hand the account to a teammate</li>
  </ul>
  <aside class="notes">Each cause has a fix on slide 9. Do not argue the fixes here.</aside>
</section>
```

### `two-columns`

Text beside text, or text beside a chart. Put the claim on the left and the
evidence on the right.

```html
<section class="slide l-two-columns" data-slide="c6w1q9z" data-name="Trend">
  <h2 class="ts-heading" data-el="c6w1e01">Churn rose every month after May</h2>
  <div class="cols" data-el="c6w1g01">
    <div class="col" data-el="c6w1g02">
      <p class="ts-body" data-el="c6w1e02">Monthly churn for small accounts went from 3.8% in April to 6.1% in September.</p>
      <p class="ts-caption" data-el="c6w1e03">Source: billing events, accounts under 10 seats, Apr–Sep 2026</p>
    </div>
    <div class="col" data-el="c6w1g03">
      <svg class="chart" data-kind="chart" data-el="c6w1e04" width="772" height="480" viewBox="0 0 772 480" role="img" aria-label="Monthly churn, April to September">
        <line x1="0" y1="420" x2="772" y2="420" style="stroke:var(--line);stroke-width:2"/>
        <rect x="16" y="196" width="96" height="224" style="fill:var(--muted)"/>
        <rect x="144" y="178" width="96" height="242" style="fill:var(--muted)"/>
        <rect x="272" y="141" width="96" height="279" style="fill:var(--muted)"/>
        <rect x="400" y="111" width="96" height="309" style="fill:var(--muted)"/>
        <rect x="528" y="82" width="96" height="338" style="fill:var(--muted)"/>
        <rect x="656" y="62" width="96" height="358" style="fill:var(--accent)"/>
        <text x="704" y="44" text-anchor="middle" style="font:600 28px var(--font-body);fill:var(--ink)">6.1%</text>
        <g style="font:400 22px var(--font-body);fill:var(--muted)" text-anchor="middle">
          <text x="64" y="456">Apr</text><text x="192" y="456">May</text><text x="320" y="456">Jun</text>
          <text x="448" y="456">Jul</text><text x="576" y="456">Aug</text><text x="704" y="456">Sep</text>
        </g>
      </svg>
    </div>
  </div>
  <aside class="notes">Point at September. The bar height is to scale from zero.</aside>
</section>
```

### `comparison`

Two options side by side. Mark the recommended one with `is-pick`.

```html
<section class="slide l-comparison" data-slide="m3r8t5y" data-name="Options">
  <h2 class="ts-heading" data-el="m3r8e01">Bring back onboarding calls before we change price</h2>
  <div class="cols" data-el="m3r8g01">
    <div class="col" data-el="m3r8e02">
      <p class="ts-eyebrow" data-el="m3r8e03">Option A</p>
      <h3 class="ts-subtitle" data-el="m3r8e04">Change the seat-6 price step</h3>
      <p class="ts-body" data-el="m3r8e05">Fixes one cause. Costs revenue on every account.</p>
      <p class="ts-caption" data-el="m3r8e06">Effect in 2 months · revenue at risk</p>
    </div>
    <div class="col is-pick" data-el="m3r8e07">
      <p class="ts-eyebrow" data-el="m3r8e08">Option B · recommended</p>
      <h3 class="ts-subtitle" data-el="m3r8e09">Bring back onboarding calls</h3>
      <p class="ts-body" data-el="m3r8e10">Fixes the largest cause. Two hires.</p>
      <p class="ts-caption" data-el="m3r8e11">Effect in 1 month · cost known</p>
    </div>
  </div>
  <aside class="notes">Recommend B. A stays open for Q1 if churn does not drop.</aside>
</section>
```

### `big-number`

One number that carries the slide. The number, then one line of meaning.

```html
<section class="slide l-big-number" data-slide="n7d2g4w" data-name="Cost">
  <p class="ts-eyebrow" data-el="n7d2e01">Revenue lost to small-account churn, Q3</p>
  <p class="ts-stat" data-el="n7d2e02">$1.4M</p>
  <p class="ts-subtitle" data-el="n7d2e03">Twice the cost of the fix we propose</p>
  <aside class="notes">Pause after the number. The comparison to the fix is the point.</aside>
</section>
```

### `quote`

A customer or expert voice. Attribute it.

```html
<section class="slide l-quote" data-slide="q1x6v3s" data-name="Voice">
  <blockquote class="ts-quote" data-el="q1x6e01">"We never got past the first week. Nobody showed us how to add the team."</blockquote>
  <p class="ts-caption" data-el="q1x6e02">Operations lead, 7-seat account, exit survey, August 2026</p>
  <aside class="notes">One quote that stands for the 41%. Read it, then move on.</aside>
</section>
```

### `image-left`

A full-height picture on the left, the point on the right.

```html
<section class="slide l-image-left" data-slide="i4p9c7k" data-name="Setup">
  <div class="media" data-kind="image" data-el="i4p9e01"><img src="assets/setup.jpg" alt="A team setting up a shared workspace"></div>
  <div class="col" data-el="i4p9g01">
    <p class="ts-eyebrow" data-el="i4p9e02">What works</p>
    <h2 class="ts-heading" data-el="i4p9e03">Teams that invite a second user in week one stay</h2>
    <p class="ts-body" data-el="i4p9e04">Their 6-month retention is 88%, against 52% for teams that do not.</p>
  </div>
  <aside class="notes">This is the behavior the onboarding call produces.</aside>
</section>
```

### `image-full`

A full-bleed picture with a line of text over a dark fade. Use one or two
per deck at most.

```html
<section class="slide l-image-full" data-slide="f8g5n1m" data-name="Moment">
  <div class="media" data-kind="image" data-el="f8g5e01"><img src="assets/team.jpg" alt="A small team at work"></div>
  <div class="overlay" data-el="f8g5g01">
    <p class="ts-eyebrow" data-el="f8g5e02">The customer we lose</p>
    <h2 class="ts-title" data-el="f8g5e03">Small teams that never got started</h2>
  </div>
  <aside class="notes">Let the picture sit for a beat before you speak.</aside>
</section>
```

### `summary-table`

A small table: at most 6 rows and 5 columns. Right-align numbers with `num`.

```html
<section class="slide l-summary-table" data-slide="r2k7w8e" data-name="Plan">
  <h2 class="ts-heading" data-el="r2k7e01">The plan pays back in five months</h2>
  <table class="data" data-el="r2k7e02">
    <thead><tr><th>Item</th><th class="num">Cost / quarter</th><th class="num">Churn saved</th><th>Owner</th></tr></thead>
    <tbody>
      <tr><td>Onboarding calls</td><td class="num">$180k</td><td class="num">1.6 pts</td><td>Success</td></tr>
      <tr><td>Admin role</td><td class="num">$90k</td><td class="num">0.7 pts</td><td>Product</td></tr>
      <tr><td>Seat-6 price review</td><td class="num">$0</td><td class="num">0.4 pts</td><td>Finance</td></tr>
      <tr class="is-total"><td>Total</td><td class="num">$270k</td><td class="num">2.7 pts</td><td></td></tr>
    </tbody>
  </table>
  <aside class="notes">The total row is the ask. Owners are confirmed.</aside>
</section>
```

### `timeline`

Three or four steps in time. Mark the current step with `is-now`.

```html
<section class="slide l-timeline" data-slide="l9s4b6h" data-name="Timeline">
  <h2 class="ts-heading" data-el="l9s4e01">Calls start in October; results show by December</h2>
  <div class="steps" data-el="l9s4g01">
    <div class="step is-now" data-el="l9s4e02"><p class="ts-caption" data-el="l9s4e03">October</p><p class="ts-body" data-el="l9s4e04">Hire two onboarding leads</p></div>
    <div class="step" data-el="l9s4e05"><p class="ts-caption" data-el="l9s4e06">November</p><p class="ts-body" data-el="l9s4e07">Call every new small account</p></div>
    <div class="step" data-el="l9s4e08"><p class="ts-caption" data-el="l9s4e09">December</p><p class="ts-body" data-el="l9s4e10">First cohort reaches day 30</p></div>
    <div class="step" data-el="l9s4e11"><p class="ts-caption" data-el="l9s4e12">January</p><p class="ts-body" data-el="l9s4e13">Decide on the price step</p></div>
  </div>
  <aside class="notes">December is the first read. January is the next decision.</aside>
</section>
```

### `closing`

The last slide: the decision you need, or the one line to remember. Not
"Thank you" or "Questions?".

```html
<section class="slide l-closing" data-slide="z5j1y8p" data-name="Ask">
  <p class="ts-eyebrow" data-el="z5j1e01">The decision</p>
  <h2 class="ts-title" data-el="z5j1e02">Approve $270k a quarter to bring back onboarding</h2>
  <p class="ts-subtitle" data-el="z5j1e03">We report the first cohort in December</p>
  <aside class="notes">Stop talking after the ask. Wait for the answer.</aside>
</section>
```

## Charts

Draw every chart as inline SVG with `data-kind="chart"`. No chart library, no
script, no screenshot of a chart.

- Give the `<svg>` `width` and `height` in px and a `viewBox` of the same
  size. Then one unit is one pixel, and the 18px text rule holds. Size it to
  its slot: a `two-columns` column is 772px wide; the full content width is
  1640px; the content height is 840px less the heading.
- Color with `style="fill:var(--accent)"`, `var(--muted)`, `var(--ink)`,
  `var(--line)`, and `var(--c1)`…`var(--c4)` for series. Put the accent on
  the one bar or line the slide is about. Keep the rest neutral.
- Start bar charts at zero. Compute each bar from the data:
  `height = value / max * plot_height`. Label the value on the key bar, not
  on every bar. No legend when a direct label works. No grid lines unless the
  reader must read values off them.
- Label axes in the caption style (22px, muted) and name the source and date
  in a `ts-caption` under the chart.

A line chart (two series, direct labels, 1640x520):

```html
<svg class="chart" data-kind="chart" data-el="g3h8e01" width="1640" height="520" viewBox="0 0 1640 520" role="img" aria-label="Retention by cohort">
  <line x1="0" y1="460" x2="1640" y2="460" style="stroke:var(--line);stroke-width:2"/>
  <polyline points="0,80 240,120 480,150 720,170 960,178 1200,182" style="fill:none;stroke:var(--accent);stroke-width:6"/>
  <polyline points="0,80 240,190 480,270 720,320 960,350 1200,362" style="fill:none;stroke:var(--muted);stroke-width:4"/>
  <text x="1230" y="190" style="font:600 26px var(--font-body);fill:var(--ink)">Invited a 2nd user: 88%</text>
  <text x="1230" y="370" style="font:400 26px var(--font-body);fill:var(--muted)">Did not: 52%</text>
  <g style="font:400 22px var(--font-body);fill:var(--muted)">
    <text x="0" y="500">Month 0</text><text x="1110" y="500">Month 6</text>
  </g>
</svg>
```

Use the `blank` layout with a heading for a full-width chart, or
`two-columns` with the claim on the left.
