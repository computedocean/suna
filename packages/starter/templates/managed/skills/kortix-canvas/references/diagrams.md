# Diagrams on a canvas

Flowcharts, org charts, system maps, swimlanes, sequences and timelines.
Every box people may move or retype is its own element: never draw a
diagram as one `<svg>` or one image, which moves only as a block.

Two places to draw one:

- **On the plane** (the default): shapes and arrows are canvas notes.
  People drag a box and its arrows follow; they retype a label in place.
- **Inside a board**, when the diagram is part of a designed page (a
  product page's "how it works", a slide): separate placed elements in one
  host, below.

## On the plane

**Boxes.** `rect` (a step, a component; "(database)" in the label for a
store), `diamond` (a decision), `oval` (a start or end). 200 × 120 on a
grid; size every box of one kind for its longest label (about 9 px a
character at the default size, 24 px a line), in even numbers. Text sits
inside the shape (`text`). `fill` carries meaning, `color` the outline.

**Grid.** Boxes in a row share a centre y; in a column a centre x. 64
between two boxes an arrow joins, 144 when it carries a label, 96 where a
line runs along a gap. Main path on one row, left to right; branches below;
a loop back runs round the outside.

**Arrows.** `connect` (or `add` an `arrow` with `from`, `to`). Label = what
happens on that step: "approves", "retries after 30 s", "yes". An unlabelled
arrow means "related somehow". The canvas routes each arrow with right
angles around other items and keeps two arrows off one line; `fromSide` /
`toSide` (`top`, `right`, `bottom`, `left`) pin an end. `dash: true` for
"maybe" or async. A `line` is an arrow without a head.

**Lanes.** A `section` per lane (an owner, a system), its name as its
title; boxes inside, 24 clear of its edges. The name stands above the
section, so stacked lanes are 96 apart (64 side by side). Lanes side by
side for a swimlane, stacked for layers.

**Timeline.** x is time at a fixed scale; bars are `rect` with `w` =
duration; milestones small diamonds with a `text` beside; "Today" a dashed
vertical `line`.

Example, a three-step flow with a decision:

    kortix canvas ops <canvas> - <<'JSON'
    [
      {"op": "add", "item": {"type": "rect", "id": "d1", "x": 0, "y": 0, "w": 200, "h": 120, "text": "Draft the invoice"}},
      {"op": "add", "item": {"type": "diamond", "id": "d2", "x": 344, "y": -20, "w": 240, "h": 160, "text": "Over 10k?", "fill": "orange"}},
      {"op": "add", "item": {"type": "rect", "id": "d3", "x": 728, "y": 0, "w": 200, "h": 120, "text": "Finance approves"}},
      {"op": "add", "item": {"type": "rect", "id": "d4", "x": 364, "y": 264, "w": 200, "h": 120, "text": "Send"}},
      {"op": "connect", "from": "d1", "to": "d2"},
      {"op": "connect", "from": "d2", "to": "d3", "label": "yes"},
      {"op": "connect", "from": "d2", "to": "d4", "label": "no"},
      {"op": "connect", "from": "d3", "to": "d4", "label": "approved"}
    ]
    JSON

## Inside a board

**The host.** Everything sits in ONE `<div style="position: relative">`
with a px `width` and `height`; each element is placed in it with inline
`position: absolute; left; top` in px. When the diagram is the whole
board, the host is the board's root and the title is one more placed
element; keep everything 64 px inside the root's edges. Write each element
as literal markup, never in a loop or from script. File order is paint
order: bands first, then every arrow, then cards, then labels.

**Card.** A `<div>` with inline `width`, `height`, `box-sizing:
border-box`, `display: flex`, centred text. Its label is text and inline
tags only (`<b>`, `<span>`, `<br>`), in ONE `<span>`, never child divs:
then one click selects the card and a drag moves card and label together.
A decision is a card about twice its label's size with `clip-path:
polygon(50% 0, 100% 50%, 50% 100%, 0 50%)` and a fill (not a border).

**Arrow.** One small `<svg>` per STRAIGHT segment; a bent arrow is a chain
of segments, each starting where the last ended, the head on the last only.
Each svg is exactly as long as its segment and 8 px thick, the line along
its middle. Take (x, y) as the segment's LEFT end (TOP end if vertical), n
as its length, and h = 2 × `stroke-width` where it ends in a head, 0 where
it does not:

- horizontal: `left: x; top: y − 4`, `width="n" height="8"`, path
  `M 0 4 L n−h 4` pointing right, `M n 4 L h 4` pointing left;
- vertical: `left: x − 4; top: y`, `width="8" height="n"`, path
  `M 4 0 L 4 n−h` pointing down, `M 4 n L 4 h` pointing up.

An arrow leaves the middle of one card's edge (right edge: `left + width`,
`top + height / 2`) and its tip stops 1 px short of the middle of the
other's. Each arrow carries its own `<defs>` with a marker whose `id` no
other marker in the file has, and `role="img"` with an `aria-label` that
names what it joins ("From Quote back to Estimate, if the price changes");
plain connector segments get `aria-hidden="true"`.

**Label on an arrow.** Its own small div, `font-size: 13px; line-height:
16px`, no wider than its text (about 8 px a character), centred on the gap,
8 px or more clear of every line and card: above a line at y, `top: y −
28`; below it, `top: y + 12`.

**Arrows do not follow cards inside a board.** When you move or resize a
card, work out every arrow that touches it again. Keep bends few.

Example: two cards with arrows there and back on the thirds of their facing
edges.

```html
<div style="position: relative; width: 688px; height: 276px">
<svg role="img" aria-label="From Draft the invoice to Approve" width="159" height="8" viewBox="0 0 159 8" preserveAspectRatio="none" style="position: absolute; left: 264px; top: 156px; width: 159px; height: 8px; overflow: visible; fill: none; stroke: #8a8378; stroke-width: 2; stroke-linecap: round"><defs><marker id="head-1" orient="auto" markerWidth="5" markerHeight="5" refX="2" refY="2" overflow="visible"><path d="M0 0 L4 2 L0 4 Z" fill="#8a8378" stroke="none"/></marker></defs><path d="M 0 4 L 155 4" marker-end="url(#head-1)"></path></svg>
<svg role="img" aria-label="From Approve back to Draft the invoice, when sent back" width="159" height="8" viewBox="0 0 159 8" preserveAspectRatio="none" style="position: absolute; left: 265px; top: 180px; width: 159px; height: 8px; overflow: visible; fill: none; stroke: #8a8378; stroke-width: 2; stroke-linecap: round"><defs><marker id="head-2" orient="auto" markerWidth="5" markerHeight="5" refX="2" refY="2" overflow="visible"><path d="M0 0 L4 2 L0 4 Z" fill="#8a8378" stroke="none"/></marker></defs><path d="M 159 4 L 4 4" marker-end="url(#head-2)"></path></svg>
<div style="position: absolute; left: 64px; top: 64px; font-size: 24px; font-weight: 600">Invoices</div>
<div style="position: absolute; left: 64px; top: 136px; width: 200px; height: 72px; box-sizing: border-box; padding: 8px; display: flex; align-items: center; justify-content: center; text-align: center; background: #ffffff; border: 1px solid #d6d2c4; border-radius: 10px">Draft the invoice</div>
<div style="position: absolute; left: 424px; top: 136px; width: 200px; height: 72px; box-sizing: border-box; padding: 8px; display: flex; align-items: center; justify-content: center; text-align: center; background: #ffffff; border: 1px solid #d6d2c4; border-radius: 10px"><span><b>Approve</b><br>Finance signs off</span></div>
<div style="position: absolute; left: 304px; top: 196px; width: 80px; text-align: center; font-size: 13px; line-height: 16px; color: #6b6a65">sent back</div>
</div>
```
