'use client';

/**
 * A slide thumbnail: the slide's sanitized HTML and the deck's head CSS in a shadow root,
 * scaled from 1920 × 1080 with a CSS transform. It draws what the stage draws, without an
 * iframe per slide. A thumbnail renders once it scrolls near the view, and again only when its
 * slide's HTML or the deck's CSS changes.
 */

import { cn } from '@kortix/ui';
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { useDeck } from './deck-context';
import { sanitize } from './deck-model';
import {
  deckFontCss,
  familyKey,
  isFontStylesheet,
  isolationCss,
  retargetRules,
  takeSlideStyles,
  THUMB_DOC,
} from './deck-thumb-css';
import { absoluteCssUrls, absoluteUrl, absolutizeTree } from './deck-urls';
import { SLIDE_H, SLIDE_W } from './deck-view';

/** The artifact's view URL: relative asset paths in the deck resolve against it. */
export const DeckBaseContext = createContext<string>('');

/**
 * The thumbnail's own CSS, after the deck's. `.kx-doc` stands for the deck's `<html>` and
 * `<body>` (its `:root`, `html` and `body` rules land there), held to the host's box the way the
 * stage holds `body`. Nothing in the shadow root styles the host: its containment is inline.
 */
const FRAME_CSS = `
.${THUMB_DOC}{position:absolute!important;inset:0!important;margin:0!important;padding:0!important;width:auto!important;height:auto!important;overflow:hidden!important;display:block!important;transform:none!important;background:transparent!important;pointer-events:none!important}
.kx-frame{position:absolute;left:0;top:0;width:${SLIDE_W}px;height:${SLIDE_H}px;overflow:hidden;transform-origin:0 0;pointer-events:none;user-select:none}
.kx-frame>.slide{margin:0}
.kx-frame aside.notes{display:none!important}
`;

/**
 * The page's custom property names that reach `el` (Chrome lists them on computed style).
 * The page theme sets them on `<html>`, so the list changes only with its class (light, dark,
 * interface theme): one `getComputedStyle` per theme, not one per thumbnail.
 */
let varsCache: { key: string; names: string[] } | null = null;
function inheritedVars(el: Element): string[] {
  const key = document.documentElement.className;
  if (varsCache?.key !== key) {
    varsCache = { key, names: [...getComputedStyle(el)].filter((name) => name.startsWith('--')) };
  }
  return varsCache.names;
}

/** Deck CSS as a constructed sheet aimed inside the thumbnail (`retargetRules`). */
function scopedSheet(css: string, base: string): CSSStyleSheet {
  const sheet = new CSSStyleSheet();
  // `replaceSync` drops `@import`; the editor loads a deck's web fonts into the page instead.
  sheet.replaceSync(absoluteCssUrls(css, base));
  retargetRules(sheet);
  return sheet;
}

// One sheet for every thumbnail of the open deck, rebuilt when its CSS changes.
let cached: { key: string; deck: CSSStyleSheet; frame: CSSStyleSheet } | null = null;
// The sheets of slides that carry their own `<style>`, by CSS text, for the open deck.
const slideSheets = new Map<string, CSSStyleSheet>();

/** The deck's sheet, then the slide's own (when it has one), then the frame's. */
function thumbSheets(headCss: string, slideCss: string, base: string): CSSStyleSheet[] {
  const key = `${base}\n${headCss}`;
  if (cached?.key !== key) {
    const frame = new CSSStyleSheet();
    frame.replaceSync(FRAME_CSS);
    cached = { key, deck: scopedSheet(headCss, base), frame };
    slideSheets.clear();
  }
  if (!slideCss.trim()) return [cached.deck, cached.frame];
  let own = slideSheets.get(slideCss);
  if (!own) {
    if (slideSheets.size > 200) slideSheets.clear();
    own = scopedSheet(slideCss, base);
    slideSheets.set(slideCss, own);
  }
  return [cached.deck, own, cached.frame];
}

/**
 * A sanitized copy of one slide with its asset URLs made absolute, and the CSS of its own
 * `<style>` elements, taken out of the markup: it goes into the shadow root only as a
 * retargeted sheet, never as an element.
 */
function slideFragment(html: string, base: string): { content: DocumentFragment; css: string } {
  const template = document.createElement('template');
  template.innerHTML = html;
  const content = template.content;
  sanitize(content);
  const css = takeSlideStyles(content);
  absolutizeTree(content, base);
  return { content, css };
}

/** True once the element has come within 300px of the view. */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true);
          io.disconnect();
        }
      },
      { rootMargin: '300px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

export const DeckThumb = memo(function DeckThumb({
  slideId,
  className,
}: {
  slideId: string;
  className?: string;
}) {
  const html = useDeck((s) => s.slideHtml[slideId]);
  return <SlideThumb html={html} className={className} />;
});

/** A thumbnail of any slide markup (a layout preview) drawn with the open deck's CSS. */
export const SlideThumb = memo(function SlideThumb({
  html,
  className,
}: {
  html: string | undefined;
  className?: string;
}) {
  const headCss = useDeck((s) => s.headCss);
  const base = useContext(DeckBaseContext);
  const box = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const seen = useSeen(box);

  // Containment and isolation from the page, inline: a rule in the shadow root cannot reach the
  // host, and nothing the thumbnail sits in (a button, the app theme) may style the slide.
  useLayoutEffect(() => {
    const el = host.current;
    if (el?.parentElement) el.style.cssText = isolationCss(inheritedVars(el.parentElement));
  }, []);

  useLayoutEffect(() => {
    const el = host.current;
    if (!seen || !el || html === undefined) return;
    const root = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    const slide = slideFragment(html, base);
    root.adoptedStyleSheets = thumbSheets(headCss, slide.css, base);
    let frame = root.querySelector<HTMLDivElement>('.kx-frame');
    if (!frame) {
      const doc = document.createElement('div');
      doc.className = THUMB_DOC;
      doc.setAttribute('aria-hidden', 'true');
      frame = document.createElement('div');
      frame.className = 'kx-frame';
      doc.appendChild(frame);
      root.appendChild(doc);
    }
    frame.replaceChildren(slide.content);
  }, [seen, html, headCss, base]);

  // The scale follows the thumbnail's width, without a React render.
  useLayoutEffect(() => {
    const el = host.current;
    if (!seen || !el) return;
    const apply = () => {
      const frame = el.shadowRoot?.querySelector<HTMLDivElement>('.kx-frame');
      if (frame) frame.style.transform = `scale(${el.clientWidth / SLIDE_W})`;
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [seen, html]);

  return (
    <div ref={box} className={cn('bg-muted relative aspect-video overflow-hidden', className)}>
      {/* Inert: a link, form or button in the deck (its CSS may undo `pointer-events`) never acts in the app's page. */}
      <div ref={host} inert />
    </div>
  );
});

/** The rules of `css` as the browser parses them, `@import` included, in an inert document. */
function parseCss(css: string): CSSRuleList | null {
  const doc = document.implementation.createHTMLDocument('');
  const style = doc.createElement('style');
  style.textContent = css;
  doc.head.appendChild(style);
  return style.sheet?.cssRules ?? null;
}

/**
 * The deck's web fonts in the page itself: a shadow root does not register `@font-face`, but
 * it uses the page's fonts. Only fonts reach the page: stylesheets (`<link>` or `@import`) from
 * a font host, and the deck's `@font-face` rules with font descriptors only (`deck-thumb-css.ts`).
 */
export function DeckFonts() {
  const links = useDeck((s) => s.fontLinks);
  const headCss = useDeck((s) => s.headCss);
  const base = useContext(DeckBaseContext);
  const linkKey = links.join('\n');
  useEffect(() => {
    const added: Element[] = [];
    const fromLinks = (linkKey ? linkKey.split('\n') : []).map((href) =>
      absoluteUrl(href, base || window.location.href),
    );
    const rules = headCss ? parseCss(headCss) : null;
    // The families the page already has (the app's fonts): a deck face never replaces one.
    const reserved = new Set([...document.fonts].map((f) => familyKey(f.family)));
    const fonts = rules ? deckFontCss(rules, base, reserved) : { stylesheets: [], css: '' };
    for (const url of new Set([...fromLinks, ...fonts.stylesheets])) {
      if (!isFontStylesheet(url)) continue;
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = url;
      link.dataset.kxDeckFont = '';
      document.head.appendChild(link);
      added.push(link);
    }
    if (fonts.css) {
      const style = document.createElement('style');
      style.dataset.kxDeckFont = '';
      style.textContent = fonts.css;
      document.head.appendChild(style);
      added.push(style);
    }
    return () => {
      for (const el of added) el.remove();
    };
  }, [linkKey, headCss, base]);
  return null;
}
