/**
 * The blank `kortix-deck` v1 document and deck detection. Framework-free.
 *
 * The theme is the layout CSS followed by the "Clean" style of the kortix-slides skill
 * (`references/styles.md`): white, near-black ink, one blue accent, a sans stack. The one
 * deliberate difference: no web-font `<link>`. The stack falls back from Inter to the system
 * UI face, so a new deck makes no request to a font host.
 */

import { LAYOUT_CSS, layoutById } from './deck-layouts';
import { addSlide, renameSlide, setThumbnail } from './deck-model';

const FONT_STACK = '"Inter", ui-sans-serif, system-ui, sans-serif';

/** The "Clean" style: theme variables, the slide box and the eight text styles. */
export const CLEAN_STYLE_CSS = [
  `:root{--bg:#ffffff;--ink:#14161f;--muted:#5b6070;--accent:#3355e8;--accent-ink:#ffffff;--surface:#f3f4f7;--line:#e1e3ea;--section-bg:#14161f;--section-ink:#ffffff;--c1:#3355e8;--c2:#8a93a8;--c3:#c4c9d6;--c4:#14161f;--radius:20px;--font-display:${FONT_STACK};--font-body:${FONT_STACK};--font-mono:ui-monospace,"SF Mono",monospace}`,
  '.slide{position:relative;width:1920px;height:1080px;overflow:hidden;background:var(--bg);color:var(--ink);font-family:var(--font-body);box-sizing:border-box;padding:120px 140px;display:flex;flex-direction:column;gap:32px}',
  '.slide *{box-sizing:border-box;margin:0}',
  '.ts-eyebrow{font:600 24px/1.2 var(--font-body);letter-spacing:.08em;text-transform:uppercase;color:var(--accent)}',
  '.ts-title{font:700 96px/1.04 var(--font-display);letter-spacing:-.03em}',
  '.ts-heading{font:600 64px/1.1 var(--font-display);letter-spacing:-.02em}',
  '.ts-subtitle{font:400 40px/1.3 var(--font-body);color:var(--muted)}',
  '.ts-body{font:400 32px/1.45 var(--font-body)}',
  '.ts-caption{font:400 22px/1.4 var(--font-body);color:var(--muted)}',
  '.ts-quote{font:500 64px/1.2 var(--font-display);letter-spacing:-.02em}',
  '.ts-stat{font:700 260px/.9 var(--font-display);letter-spacing:-.05em;color:var(--accent)}',
].join('\n');

/** The whole `#deck-theme` text: layout CSS first, then the style, as the skill orders them. */
export const DECK_THEME_CSS = `${LAYOUT_CSS}\n${CLEAN_STYLE_CSS}`;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * A new deck: the default theme and one Title slide, named "Cover" and marked as the cover, with
 * fresh ids. A blank title becomes "Untitled deck".
 */
export function BLANK_DECK(title: string): string {
  const name = escapeHtml(title.trim() || 'Untitled deck');
  const shell = `<!doctype html>
<html data-kortix-deck="1" lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=1920">
<title>${name}</title>
<style id="deck-theme">
${DECK_THEME_CSS}
</style>
</head>
<body>
</body></html>`;
  const added = addSlide(shell, null, layoutById('title')!.html());
  const slideId = added.slides[0];
  return setThumbnail(renameSlide(added.html, slideId, 'Cover').html, slideId).html;
}

/**
 * True for a deck the editor opens: `<html data-kortix-deck>`, or at least one
 * `body > section.slide` (agent decks without the marker; the marker is added on first save).
 */
export function isKortixDeck(html: string): boolean {
  if (!html) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (doc.documentElement.hasAttribute('data-kortix-deck')) return true;
  return doc.querySelector('body > section.slide') !== null;
}
