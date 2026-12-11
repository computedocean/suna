# Styles

A style is the `#deck-theme` block: variables, the slide box and eight text
styles. Ten named looks follow. Each one is complete: copy its fonts line into
`<head>`. In `<style id="deck-theme">`, paste the layout CSS from
`layouts.md` first, then the style's CSS. A style rule that changes one
layout uses `.slide.l-<id>` (see Bold color block).

## Pick a style

1. The user names a look ("editorial", "dark", "like a Swiss poster"): take
   the closest style below. Then change what they asked for and nothing else.
2. The user gives a brand (a guide, a deck, a site, a logo): derive a style
   from it (see "Derive a new style"). The brand wins over every style here.
3. The user names nothing: pick from the audience and the subject.

| Style | For |
|---|---|
| Clean | product, team updates, most work decks |
| Editorial serif | strategy, research, long-form argument, culture |
| Swiss grid | design, architecture, data-heavy reviews |
| Bold color block | launches, marketing, all-hands |
| Dark technical | engineering, infrastructure, security, AI |
| Minimal mono | developer tools, technical notes, minimal decks |
| Warm paper | food, travel, education, nonprofit, personal stories |
| Gradient pop | consumer launches, events, creative pitches |
| Corporate blue | finance, board, sales, enterprise clients |
| Brutalist | manifestos, art, fashion, provocative pitches |

## The variables

Every style sets all of these. The layout CSS reads them.

| Variable | Use | Rule |
|---|---|---|
| `--bg` | slide background | |
| `--ink` | text | 7:1 or more on `--bg` |
| `--muted` | captions, secondary text | 4.5:1 or more on `--bg` and on `--surface` |
| `--accent` | eyebrows, the key number, the key bar, bullets | 4.5:1 or more on `--bg` |
| `--accent-ink` | text on an `--accent` fill | 4.5:1 or more on `--accent` |
| `--surface` | cards and panels | a step off `--bg` |
| `--line` | rules, axes, table lines | decorative, no contrast rule |
| `--section-bg`, `--section-ink` | the `section` layout | 4.5:1 or more |
| `--c1`…`--c4` | chart series | `--c1` is the accent |
| `--radius` | cards and images | 0 for sharp styles |
| `--font-display`, `--font-body`, `--font-mono` | type | always end with a generic family |

The validator checks contrast on every slide. Fix a failure in the variables,
not on one element.

## Clean

Neutral, white, one blue accent. Sans throughout.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap">
```

```css
:root{--bg:#ffffff;--ink:#14161f;--muted:#5b6070;--accent:#3355e8;--accent-ink:#ffffff;--surface:#f3f4f7;--line:#e1e3ea;--section-bg:#14161f;--section-ink:#ffffff;--c1:#3355e8;--c2:#8a93a8;--c3:#c4c9d6;--c4:#14161f;--radius:20px;--font-display:"Inter",system-ui,sans-serif;--font-body:"Inter",system-ui,sans-serif;--font-mono:ui-monospace,"SF Mono",monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 140px;display:flex;flex-direction:column;gap:32px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:600 24px/1.2 var(--font-body);letter-spacing:.08em;text-transform:uppercase;color:var(--accent)}
.ts-title{font:700 96px/1.04 var(--font-display);letter-spacing:-.03em}
.ts-heading{font:600 64px/1.1 var(--font-display);letter-spacing:-.02em}
.ts-subtitle{font:400 40px/1.3 var(--font-body);color:var(--muted)}
.ts-body{font:400 32px/1.45 var(--font-body)}
.ts-caption{font:400 22px/1.4 var(--font-body);color:var(--muted)}
.ts-quote{font:500 64px/1.2 var(--font-display);letter-spacing:-.02em}
.ts-stat{font:700 260px/.9 var(--font-display);letter-spacing:-.05em;color:var(--accent)}
```

## Editorial serif

A magazine page. Serif display, generous leading, a deep red accent, warm
white.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@400;500;600&family=Source+Serif+4:opsz,wght@8..60,400;8..60,600&display=swap">
```

```css
:root{--bg:#fbfaf6;--ink:#1b1a17;--muted:#5d5950;--accent:#9a2a1c;--accent-ink:#ffffff;--surface:#f1ede3;--line:#dcd5c6;--section-bg:#1b1a17;--section-ink:#fbfaf6;--c1:#9a2a1c;--c2:#8c857a;--c3:#c9c1b2;--c4:#1b1a17;--radius:0px;--font-display:"Playfair Display",Georgia,serif;--font-body:"Source Serif 4",Georgia,serif;--font-mono:ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:128px 160px;display:flex;flex-direction:column;gap:36px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:600 24px/1.2 var(--font-body);letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
.ts-title{font:500 104px/1.02 var(--font-display);letter-spacing:-.015em}
.ts-heading{font:500 68px/1.08 var(--font-display);letter-spacing:-.01em}
.ts-subtitle{font:400 40px/1.35 var(--font-body);font-style:italic;color:var(--muted)}
.ts-body{font:400 34px/1.5 var(--font-body)}
.ts-caption{font:400 22px/1.4 var(--font-body);color:var(--muted)}
.ts-quote{font:400 72px/1.15 var(--font-display);font-style:italic}
.ts-stat{font:500 280px/.85 var(--font-display);letter-spacing:-.03em;color:var(--accent)}
```

## Swiss grid

International style. Black on white, one red, tight grotesk, flush left, no
radius. Structure comes from the grid and the type weight.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@400;500;700;800&display=swap">
```

```css
:root{--bg:#ffffff;--ink:#000000;--muted:#545454;--accent:#d40b12;--accent-ink:#ffffff;--surface:#f0f0f0;--line:#000000;--section-bg:#d40b12;--section-ink:#ffffff;--c1:#d40b12;--c2:#000000;--c3:#9a9a9a;--c4:#d0d0d0;--radius:0px;--font-display:"Inter Tight","Helvetica Neue",Arial,sans-serif;--font-body:"Inter Tight","Helvetica Neue",Arial,sans-serif;--font-mono:ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:96px 120px;display:flex;flex-direction:column;gap:40px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:700 24px/1.2 var(--font-body);color:var(--accent)}
.ts-title{font:800 120px/.95 var(--font-display);letter-spacing:-.045em}
.ts-heading{font:700 72px/1 var(--font-display);letter-spacing:-.035em}
.ts-subtitle{font:500 40px/1.25 var(--font-body);color:var(--muted)}
.ts-body{font:400 32px/1.4 var(--font-body)}
.ts-caption{font:500 22px/1.35 var(--font-body);color:var(--muted)}
.ts-quote{font:700 72px/1.05 var(--font-display);letter-spacing:-.03em}
.ts-stat{font:800 300px/.85 var(--font-display);letter-spacing:-.06em;color:var(--accent)}
.l-bullets .list li::before{border-radius:0}
```

## Bold color block

Big fields of color. The cover and the dividers are solid violet; panels are
yellow. Heavy geometric sans.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;700&display=swap">
```

```css
:root{--bg:#ffffff;--ink:#120d26;--muted:#4b4660;--accent:#5a2ee6;--accent-ink:#ffffff;--surface:#ffe14a;--line:#120d26;--section-bg:#5a2ee6;--section-ink:#ffffff;--c1:#5a2ee6;--c2:#ffb800;--c3:#120d26;--c4:#b9b3cc;--radius:32px;--font-display:"Space Grotesk",system-ui,sans-serif;--font-body:"Space Grotesk",system-ui,sans-serif;--font-mono:ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 140px;display:flex;flex-direction:column;gap:32px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:700 24px/1.2 var(--font-body);letter-spacing:.06em;text-transform:uppercase;color:var(--accent)}
.ts-title{font:700 112px/.98 var(--font-display);letter-spacing:-.035em}
.ts-heading{font:700 68px/1.05 var(--font-display);letter-spacing:-.025em}
.ts-subtitle{font:500 40px/1.3 var(--font-body);color:var(--muted)}
.ts-body{font:400 32px/1.45 var(--font-body)}
.ts-caption{font:500 22px/1.4 var(--font-body);color:var(--muted)}
.ts-quote{font:700 68px/1.1 var(--font-display);letter-spacing:-.02em}
.ts-stat{font:700 280px/.88 var(--font-display);letter-spacing:-.05em;color:var(--accent)}
.slide.l-title,.slide.l-closing{background:var(--accent);color:var(--accent-ink)}
.l-title .ts-eyebrow,.l-title .ts-subtitle,.l-closing .ts-eyebrow,.l-closing .ts-subtitle{color:var(--accent-ink)}
```

## Dark technical

Near-black, cool grays, one mint accent, mono eyebrows. Reads like a good
terminal.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@400;500&display=swap">
```

```css
:root{--bg:#0b0d12;--ink:#e8ebf2;--muted:#9ba4b6;--accent:#5eead4;--accent-ink:#0b0d12;--surface:#161a23;--line:#2a303d;--section-bg:#161a23;--section-ink:#e8ebf2;--c1:#5eead4;--c2:#7c8aa5;--c3:#3b4456;--c4:#e8ebf2;--radius:16px;--font-display:"IBM Plex Sans",system-ui,sans-serif;--font-body:"IBM Plex Sans",system-ui,sans-serif;--font-mono:"IBM Plex Mono",ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 140px;display:flex;flex-direction:column;gap:32px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:500 24px/1.2 var(--font-mono);letter-spacing:.02em;color:var(--accent)}
.ts-title{font:600 96px/1.04 var(--font-display);letter-spacing:-.025em}
.ts-heading{font:600 64px/1.1 var(--font-display);letter-spacing:-.02em}
.ts-subtitle{font:400 40px/1.3 var(--font-body);color:var(--muted)}
.ts-body{font:400 32px/1.45 var(--font-body)}
.ts-caption{font:400 22px/1.4 var(--font-mono);color:var(--muted)}
.ts-quote{font:500 60px/1.2 var(--font-display);letter-spacing:-.015em}
.ts-stat{font:600 260px/.9 var(--font-display);letter-spacing:-.05em;color:var(--accent)}
.slide.l-section{border-left:8px solid var(--accent)}
```

## Minimal mono

One monospace family, off-white, black accent. Hierarchy from size and
weight only. Keep titles short: the face is wide.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700&display=swap">
```

```css
:root{--bg:#f6f6f3;--ink:#111111;--muted:#595955;--accent:#111111;--accent-ink:#f6f6f3;--surface:#ebebe6;--line:#cfcfc8;--section-bg:#111111;--section-ink:#f6f6f3;--c1:#111111;--c2:#7a7a74;--c3:#b4b4ad;--c4:#d9d9d2;--radius:0px;--font-display:"JetBrains Mono",ui-monospace,monospace;--font-body:"JetBrains Mono",ui-monospace,monospace;--font-mono:"JetBrains Mono",ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 140px;display:flex;flex-direction:column;gap:32px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:500 24px/1.2 var(--font-body);color:var(--muted)}
.ts-title{font:700 80px/1.1 var(--font-display);letter-spacing:-.03em}
.ts-heading{font:700 56px/1.15 var(--font-display);letter-spacing:-.02em}
.ts-subtitle{font:400 34px/1.35 var(--font-body);color:var(--muted)}
.ts-body{font:400 28px/1.55 var(--font-body)}
.ts-caption{font:400 20px/1.45 var(--font-body);color:var(--muted)}
.ts-quote{font:500 52px/1.25 var(--font-display);letter-spacing:-.02em}
.ts-stat{font:700 240px/.9 var(--font-display);letter-spacing:-.06em;color:var(--accent)}
.l-bullets .list li::before{content:"–";background:none;width:auto;height:auto;top:0;color:var(--muted)}
```

## Warm paper

Cream paper, brown ink, a terracotta accent, a soft serif display. Friendly
and human.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,600&family=Work+Sans:wght@400;500;600&display=swap">
```

```css
:root{--bg:#f5ede0;--ink:#2b2118;--muted:#66543f;--accent:#a3441d;--accent-ink:#ffffff;--surface:#ece1cf;--line:#d6c6ad;--section-bg:#2b2118;--section-ink:#f5ede0;--c1:#a3441d;--c2:#c99b62;--c3:#8a7a66;--c4:#2b2118;--radius:28px;--font-display:"Fraunces",Georgia,serif;--font-body:"Work Sans",system-ui,sans-serif;--font-mono:ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 150px;display:flex;flex-direction:column;gap:34px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:600 24px/1.2 var(--font-body);letter-spacing:.06em;text-transform:uppercase;color:var(--accent)}
.ts-title{font:600 100px/1.02 var(--font-display);letter-spacing:-.02em}
.ts-heading{font:600 64px/1.1 var(--font-display);letter-spacing:-.01em}
.ts-subtitle{font:400 40px/1.35 var(--font-body);color:var(--muted)}
.ts-body{font:400 32px/1.5 var(--font-body)}
.ts-caption{font:400 22px/1.4 var(--font-body);color:var(--muted)}
.ts-quote{font:400 64px/1.18 var(--font-display);font-style:italic}
.ts-stat{font:600 270px/.88 var(--font-display);letter-spacing:-.03em;color:var(--accent)}
```

## Gradient pop

Bright and energetic. The cover, the dividers and the close use a violet to
coral gradient; content slides stay white so the data reads.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;700;800&display=swap">
```

```css
:root{--bg:#ffffff;--ink:#180f33;--muted:#57506b;--accent:#7a2ee8;--accent-ink:#ffffff;--surface:#f4f0fd;--line:#e2dcf2;--section-bg:#7a2ee8;--section-ink:#ffffff;--c1:#7a2ee8;--c2:#e8457c;--c3:#f59e0b;--c4:#b9b0d0;--radius:28px;--font-display:"Plus Jakarta Sans",system-ui,sans-serif;--font-body:"Plus Jakarta Sans",system-ui,sans-serif;--font-mono:ui-monospace,monospace;--pop:linear-gradient(130deg,#5b21d6 0%,#a21caf 52%,#e8456b 100%)}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 140px;display:flex;flex-direction:column;gap:32px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:700 24px/1.2 var(--font-body);letter-spacing:.06em;text-transform:uppercase;color:var(--accent)}
.ts-title{font:800 104px/1 var(--font-display);letter-spacing:-.035em}
.ts-heading{font:700 64px/1.08 var(--font-display);letter-spacing:-.025em}
.ts-subtitle{font:500 40px/1.3 var(--font-body);color:var(--muted)}
.ts-body{font:400 32px/1.45 var(--font-body)}
.ts-caption{font:500 22px/1.4 var(--font-body);color:var(--muted)}
.ts-quote{font:700 64px/1.15 var(--font-display);letter-spacing:-.02em}
.ts-stat{font:800 270px/.88 var(--font-display);letter-spacing:-.05em;color:var(--accent)}
.slide.l-title,.slide.l-section,.slide.l-closing{background:var(--pop);color:#ffffff}
.l-title .ts-eyebrow,.l-title .ts-subtitle,.l-closing .ts-eyebrow,.l-closing .ts-subtitle{color:#ffffff}
```

## Corporate blue

Calm, trusted, dense enough for numbers. Navy dividers, a blue accent, a
humanist sans.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Source+Sans+3:wght@400;600;700&display=swap">
```

```css
:root{--bg:#ffffff;--ink:#0f1f3d;--muted:#4f5d78;--accent:#0b4fa8;--accent-ink:#ffffff;--surface:#eef3fa;--line:#d3dcea;--section-bg:#0a2a5e;--section-ink:#ffffff;--c1:#0b4fa8;--c2:#5d8fd1;--c3:#a9c1e3;--c4:#0f1f3d;--radius:12px;--font-display:"Source Sans 3",Arial,sans-serif;--font-body:"Source Sans 3",Arial,sans-serif;--font-mono:ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:112px 140px;display:flex;flex-direction:column;gap:32px}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:600 24px/1.2 var(--font-body);letter-spacing:.08em;text-transform:uppercase;color:var(--accent)}
.ts-title{font:700 92px/1.05 var(--font-display);letter-spacing:-.02em}
.ts-heading{font:600 62px/1.1 var(--font-display);letter-spacing:-.015em}
.ts-subtitle{font:400 40px/1.3 var(--font-body);color:var(--muted)}
.ts-body{font:400 33px/1.45 var(--font-body)}
.ts-caption{font:400 22px/1.4 var(--font-body);color:var(--muted)}
.ts-quote{font:600 58px/1.2 var(--font-display)}
.ts-stat{font:700 250px/.9 var(--font-display);letter-spacing:-.04em;color:var(--accent)}
.slide.l-title{border-top:16px solid var(--accent)}
```

## Brutalist

Raw and loud. Black borders, pure blue, a yellow panel, uppercase display
type, no radius, no softness.

```html
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;600;900&family=Space+Mono:wght@400;700&display=swap">
```

```css
:root{--bg:#ffffff;--ink:#000000;--muted:#3d3d3d;--accent:#0018f0;--accent-ink:#ffffff;--surface:#fff200;--line:#000000;--section-bg:#000000;--section-ink:#fff200;--c1:#0018f0;--c2:#000000;--c3:#fff200;--c4:#8c8c8c;--radius:0px;--font-display:"Archivo",Arial,sans-serif;--font-body:"Space Mono",ui-monospace,monospace;--font-mono:"Space Mono",ui-monospace,monospace}
.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:100px 120px;display:flex;flex-direction:column;gap:32px;border:12px solid #000000}
.slide *{box-sizing:border-box;margin:0}
.ts-eyebrow{font:700 24px/1.2 var(--font-mono);text-transform:uppercase;color:var(--accent)}
.ts-title{font:900 128px/.92 var(--font-display);text-transform:uppercase;letter-spacing:-.03em}
.ts-heading{font:900 72px/.98 var(--font-display);text-transform:uppercase;letter-spacing:-.02em}
.ts-subtitle{font:400 34px/1.3 var(--font-body);color:var(--muted)}
.ts-body{font:400 28px/1.5 var(--font-body)}
.ts-caption{font:400 20px/1.4 var(--font-body);color:var(--muted)}
.ts-quote{font:900 68px/1 var(--font-display);text-transform:uppercase}
.ts-stat{font:900 300px/.82 var(--font-display);letter-spacing:-.04em;color:var(--accent)}
.l-comparison .col{border:6px solid #000000}
.l-bullets .list li::before{border-radius:0}
```

## Derive a new style

Use this for a brand, a reference deck, or a described mood ("calm and
Scandinavian", "like a 1970s NASA report").

1. **Collect.** From a brand guide, deck or site: the background, the text
   color, one or two brand colors, the display and body fonts, and the logo
   file. Read colors from the CSS or the file, not from a screenshot guess.
   Save the logo to `assets/` (SVG when there is one).
2. **Start from the nearest style above.** Copy it whole. Change values;
   keep every variable and every `.ts-*` class.
3. **Map the colors.** The brand's main color becomes `--accent`. Text on it
   becomes `--accent-ink`. Pick `--muted` by darkening (light themes) or
   lightening (dark themes) `--ink` toward `--bg` until it is still 4.5:1. A
   light brand color (yellow, mint, pink) fails 4.5:1 on white: use it as
   `--surface` or `--section-bg` instead, and darken it for `--accent`.
4. **Map the type.** Use the brand fonts when Google Fonts or the brand files
   have them; else the closest free face, named in the notes. Keep sizes on
   the scale: title 80–128px, heading 56–72px, subtitle 34–44px, body
   28–36px, caption 20–24px, stat 220–300px.
5. **Add one motif, not five.** Pick one recurring device from the source:
   a color field on the cover, a thick rule, a corner logo, a numbered
   eyebrow. Put it in the theme as a rule (for example
   `.l-title{background:var(--accent)}`), not by hand on each slide.
6. **Check.** Run `validate` and look at the renders. A contrast error means
   a variable is wrong: fix the variable.

A logo goes on the cover and the closing slide only, small (height 48–64px),
in a corner, as `<img class="logo" data-el="…" src="assets/logo.svg" alt="…">`
with `position:absolute`.
