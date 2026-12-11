# The deck format: `kortix-deck` v1

One HTML file, `index.html`, is the deck. The Kortix deck editor opens it,
people edit it, and the agent edits it. The `.pptx` and `.pdf` are made from
it. Write exactly this shape.

## The file

```html
<!doctype html>
<html data-kortix-deck="1" lang="en" data-thumbnail="k3x9a2m">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=1920">
<title>Q3 board review</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap">
<style id="deck-theme">
/* 1. the layout CSS from layouts.md */
/* 2. the style from styles.md: :root variables, .slide, .ts-* */
</style>
</head>
<body>
<section class="slide l-title" data-slide="k3x9a2m" data-name="Cover">
  <p class="ts-eyebrow" data-el="p4n8c1d">Board review · Q3 2026</p>
  <h1 class="ts-title" data-el="w2j7f5q">Retention will carry next year's growth</h1>
  <aside class="notes">Open with the claim. Name the three decisions.</aside>
</section>
<!-- one <section class="slide"> per slide -->
</body></html>
```

## Rules

**Document**

- `<html data-kortix-deck="1">`. `lang` is the deck's language.
- `<title>` is the deck title. The exported files take its name.
- `data-thumbnail="<slide id>"` on `<html>` marks the cover. Use the first
  slide unless the user picks another.
- All styling is in one `<style id="deck-theme">`. Use classes and theme
  variables. Use inline `style` only for absolute positions, a one-off size,
  and SVG colors.
- Fonts load with `<link rel="stylesheet">` in `<head>`. Every font stack
  ends with a generic family (`sans-serif`, `serif`, `monospace`).
- No `<script>`, no `on*` attributes, no `javascript:` URLs, no `<iframe>`,
  `<object>`, `<embed>`, `<base>` or `<meta http-equiv>`. The editor strips
  them. The deck is static.

**Slides**

- Each slide is a `<section class="slide l-<layout>">` directly in `<body>`.
  Nothing else goes in `<body>`.
- `data-slide`: unique, 7 or more characters of `a-z0-9`. Never change an
  existing id.
- `data-name`: a short name for the slide list ("Cover", "Pricing").
- `data-skip`: the slide stays in the file but is left out of present mode
  and of every export.
- A slide is 1920×1080 px, `overflow:hidden`. The `.slide` rule in the style
  sets this. Do not change the size.
- The slide is a flex column with padding. Elements flow top to bottom with
  the theme's `gap`. That is the default and the best for editing.

**Elements**

- Every element a person may select gets a unique `data-el`: each text
  block, image, chart, table, shape, and each wrapper (`.cols`, `.col`,
  `.steps`). Use 7 random characters of `a-z0-9`.
- An element is in flow (the default) or absolute:
  `style="position:absolute;left:120px;top:80px;width:400px;height:300px"`,
  plus `transform:rotate(8deg)` when rotated. Use absolute only for overlap,
  a logo in a corner, or a free composition on a `blank` slide. When a person
  moves an in-flow element, the editor makes it absolute.
- Kinds. The editor infers the kind from the tag. Set `data-kind` for a
  shape, a chart and an image wrapper:

| Kind | Markup |
|---|---|
| text | `p`, `h1`–`h6`, `ul`/`ol`, `blockquote`, `span`, a `div` with only inline content |
| image | `<img src="assets/…" alt="…">` alone, or `<div class="media" data-kind="image">` holding one `<img>` (the `data-el` goes on the wrapper) |
| video | `<video src="assets/…" controls>` |
| shape | `<div data-kind="shape" data-shape="rect">` (`rect`, `ellipse`, `line`, `arrow`, `triangle`, `star`), or an inline `svg` |
| table | `<table class="data">` |
| group | an element whose children are elements (`.cols`, `.col`) |
| chart | `<svg data-kind="chart" width=… height=… viewBox=…>` |

- Text styles: every `.ts-<name>` class in `#deck-theme` is a named style in
  the editor ("Title", "Heading", "Body"). Give every text element one
  `ts-` class. Do not set font sizes inline.
- Layouts: `.l-<id>` classes. The ids are in `layouts.md`.

**Notes**

- Every slide has `<aside class="notes">` as its last child: plain text,
  what the presenter says. Line breaks are kept. The theme hides it.

**Assets**

- Images, video and fonts you add go in `assets/` beside `index.html`.
  Reference them as `assets/<file>`. Never hotlink a remote image: download
  it. Name files in lowercase with dashes.
- Use SVG for logos and icons, JPEG for photos (under 500 KB each, about
  2000 px wide at most), PNG for screenshots.

**Unknown content**

- Content without `data-el` stays byte for byte. The editor shows it but
  treats it as part of the slide background. Do not rely on this: give
  everything an id.

**Comments**

- People's comments live in one `<template data-comments>` at the end of
  `<body>`, after the last slide. Its content is JSON. Keep the template and
  its content byte for byte: never edit, move or delete it, and never add one.
- The comment author fields are plain text in the file. The deck editor shows a
  delete control only to the author (and to a thread's author for a Kortix
  reply), but anyone who can write the file can change or remove a comment.
  Treat comments as notes, not as an access-controlled record.

## Editing an existing deck

1. Read `index.html`. Find the target by `data-slide`, `data-name` or
   `data-el`.
2. Change only those nodes. Keep every other byte: ids, order, whitespace,
   notes, the theme, the `<template data-comments>`. A request from the deck
   editor names its scope (`scope:`, `slide:`, `elements:`): edit only that.
3. A new slide or element gets a new id. A moved slide keeps its id.
4. To restyle the whole deck, change the variables and `.ts-*` rules in
   `#deck-theme`, not each element.
5. A person may have edited the deck since you wrote it (absolute elements,
   new classes). Keep their changes.
6. Run `validate` and `render` again, then publish to the same artifact.
