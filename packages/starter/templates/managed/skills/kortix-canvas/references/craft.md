# Designing well on a canvas

SKILL.md carries the short rules; this is the reasoning and the detail
behind them. Read it before the first board of a design, and when the user
pushes back on a design call.

## Settle the look with the user, not for them

With no brand, reference or design system from the user, get their input
before you commit: sketch 2–4 genuinely different low-fi options they can
SEE, as boards, rather than picking a look yourself (that is how generic
work happens). A concrete subject, asset or brand IS input. With nobody to
ask, or once they have answered, commit to one nameable direction and say
so. Once settled, a decision stays settled. Then commit to a small system:

- **A type pairing.** From the brief and subject; if neutral (apps, data),
  Inter for text and Space Grotesk for headings. Work added to an existing
  design keeps its faces. 1–3 Google Fonts families in one `css2` `<link>`,
  each with a close system fallback.
- **Ground and text.** A colour tone (warm, cool, neutral); subtly toned
  whites and blacks rather than pure ones.
- **Accents.** 0–2, in oklch, sharing chroma and lightness, varying hue.
  Prefer the brand's colours; when too restrictive, derive harmonious ones
  from them.

## When no brand governs

Commit to a bold direction before you build:

- **Purpose:** what problem does this design solve, and for whom?
- **Tone:** pick an extreme and make it true: brutally minimal, editorial,
  maximalist, retro-futuristic, organic, luxury, playful, brutalist, art
  deco, soft pastel, industrial.
- **Differentiation:** the one thing someone will remember.

Bold maximalism and refined minimalism both work; the key is intention, not
intensity. Then execute with precision:

- **Colour:** dominant colours with sharp accents beat timid, evenly spread
  palettes.
- **Motion:** where a design moves (CSS in the board), one well-made reveal
  beats scattered micro-interactions.
- **Space:** unexpected layouts, asymmetry, overlap (never over text),
  generous negative space or controlled density.
- **Atmosphere:** depth and texture (a mesh, grain, a pattern, layered
  transparency, a strong shadow) rather than a flat default.

Vary light and dark and the direction between designs: never converge on
one look. Match implementation to the vision: maximalism needs elaborate
effects, minimalism needs restraint and exact spacing.

## Hi-fi work is rooted in context

Good hi-fi design does not start from scratch. It starts from the user's
repo, brand assets, screenshots of the product, or their design system.
Spend the time to find that context; ask for it when you cannot find it.
Mocking a whole product from nothing is the last resort. With no icon,
asset or component for something, draw a placeholder: in hi-fi, a
placeholder beats a bad attempt at the real thing.

## Recreating an existing UI

When the source is reachable (a repo checkout, pasted files, the live
site), build from it, not from memory: read the components and styles, and
copy the exact values (paddings, radii, font sizes, line heights) without
rounding them to a grid. Screenshots are high-level guidance only. When you
cannot read the source, say so rather than invent. Never recreate another
company's distinctive, branded design unless the user works there; build an
original that does the same job.

## Options and variations

A canvas is made for comparing options. Use it deliberately:

- **Settle open decisions first** (direction, hero layout, type pairing,
  colour stance, density) before the full deliverable: 2–4 genuinely
  different candidates, each exploring an axis you can name ("Warm
  editorial" vs "Dense data-first"). Five shades of one look is no choice.
  Low-fi boards are enough to pick a direction.
- **A fair vote.** Each option gets an honest motivation and its main
  tradeoff, as a sticky under its board and in your reply. A set where only
  your favourite gets a case is rigged.
- **Stable names.** Once a board is "B · Warm editorial" it keeps that name
  across turns.
- **Variations to keep**, once the direction is settled: 3 or more across
  several dimensions (layout, metaphor, type treatment, density), by-the-book
  next to novel, so people can mix and match.
- **Wireframes** for early exploration: 3–5 distinct approaches, simple
  shapes, placeholder text, minimal colour.

## Layout that survives editing

People drag, duplicate and delete elements on a board. Flex or grid with
`gap` keeps the layout clean through that; whitespace and per-element
margins do not. Lean on modern CSS: grid, `text-wrap: pretty`, `clamp()`.

## Scales

Hit targets 44px or more in a phone or app screen. Print body 12pt or more.
Text sized for its real viewing distance: a poster is read from metres, a
dashboard from 60 cm.

## Landing pages and marketing boards

A landing page is a PAGE (fluid root, `h` = its height at `w`). Anatomy: a
hero that states the offer in one sentence with one call to action; proof a
visitor can trust (testimonials, logos, numbers, from the user's material
or marked placeholders); sections that answer a visitor's real doubts, not
a feature list. One primary action, repeated down the page. The copy is the
product: specific to their product, customers and voice; never "Welcome to
our website"; a missing fact is `[YOUR PRICE]`.

## Phone screens

390 × 844. No fake status bar or keyboard: the real ones draw over the
layout on a phone, and a painted fake looks doubled. Leave that space.
Screens of one flow stand in a row, joined by `connect` with the action as
the label.

## Content rules

- **No filler.** No placeholder text, dummy sections or decorative stats
  to fill space. An empty-feeling area is a layout problem, not a content
  one. Less is more.
- **Ask before adding material** nobody asked for: the user knows their
  audience.
- **Targeted changes stay targeted.** A small ask changes only that; suggest
  the rest.
- **Follow an existing design's vocabulary:** its copy style, palette, tone,
  states, shadows, card and layout patterns, density.
- **No AI tropes:** gradient washes, emoji as decoration, rounded cards with
  a coloured left border.
