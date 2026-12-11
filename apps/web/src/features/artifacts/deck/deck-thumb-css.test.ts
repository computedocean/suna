import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  THUMB_DOC,
  deckFontCss,
  isFontStylesheet,
  isolationCss,
  retargetRules,
  scopeSelectors,
  takeSlideStyles,
  type CssRuleLike,
} from './deck-thumb-css';

const D = `.${THUMB_DOC}`;

describe('scopeSelectors', () => {
  test('aims :root, html and body at the inner wrapper', () => {
    expect(scopeSelectors('body')).toBe(D);
    expect(scopeSelectors(':root')).toBe(D);
    expect(scopeSelectors('html, body')).toBe(`${D}, ${D}`);
    expect(scopeSelectors('html body .x')).toBe(`${D} .x`);
    expect(scopeSelectors('html>body>section.slide')).toBe(`${D}>section.slide`);
    expect(scopeSelectors('body.dark .x')).toBe(`${D}.dark .x`);
    expect(scopeSelectors(':is(html, body) p')).toBe(`:is(${D}, ${D}) p`);
  });

  test('never yields :host, and rewrites a deck that names :host itself', () => {
    for (const sel of ['body', ':root', ':host', ':host(.a) p', ':host-context(body) .x', 'html :host']) {
      expect(scopeSelectors(sel)).not.toContain(':host');
    }
    expect(scopeSelectors(':host')).toBe(D);
    expect(scopeSelectors(':host(.a) p')).toBe(`${D} p`);
  });

  test('leaves other selectors alone', () => {
    expect(scopeSelectors('.slide .body-copy')).toBe('.slide .body-copy');
    expect(scopeSelectors('#html-note, .rootish')).toBe('#html-note, .rootish');
  });
});

describe('isFontStylesheet', () => {
  test('allows the font hosts over https only', () => {
    expect(isFontStylesheet('https://fonts.googleapis.com/css2?family=Inter')).toBe(true);
    expect(isFontStylesheet('https://fonts.bunny.net/css?family=inter')).toBe(true);
    expect(isFontStylesheet('https://use.typekit.net/abc.css')).toBe(true);
    expect(isFontStylesheet('http://fonts.googleapis.com/css2?family=Inter')).toBe(false);
    expect(isFontStylesheet('https://evil.test/fonts.googleapis.com.css')).toBe(false);
    expect(isFontStylesheet('https://fonts.googleapis.com.evil.test/x.css')).toBe(false);
    expect(isFontStylesheet('https://view.test/a/theme.css')).toBe(false);
    expect(isFontStylesheet('assets/theme.css')).toBe(false);
    expect(isFontStylesheet('javascript:alert(1)')).toBe(false);
  });
});

/** A parsed rule as the browser's CSSOM hands it over. */
const style = (decls: Record<string, string>) => {
  const names = Object.keys(decls);
  return {
    length: names.length,
    item: (i: number) => names[i],
    getPropertyValue: (n: string) => decls[n] ?? '',
  };
};
const fontFace = (decls: Record<string, string>): CssRuleLike => ({ type: 5, style: style(decls) });
const importRule = (href: string): CssRuleLike => ({ type: 3, href });
const styleRule = (decls: Record<string, string>): CssRuleLike => ({ type: 1, style: style(decls) });

describe('deckFontCss', () => {
  const BASE = 'https://view.test/a/index.html';

  test('keeps @font-face blocks with font descriptors only, URLs made absolute', () => {
    const out = deckFontCss(
      [
        fontFace({
          'font-family': '"Brand"',
          src: 'url("fonts/brand.woff2") format("woff2")',
          'font-weight': '400 700',
          'font-display': 'swap',
          position: 'fixed',
          'z-index': '2147483647',
        }),
        styleRule({ position: 'fixed', inset: '0' }),
      ],
      BASE,
    );
    expect(out.css).toBe(
      '@font-face{font-family:"Brand";src:url("https://view.test/a/fonts/brand.woff2") format("woff2");font-weight:400 700;font-display:swap}',
    );
    expect(out.css).not.toContain('position');
    expect(out.css).not.toContain('inset');
    expect(out.stylesheets).toEqual([]);
  });

  test('drops a face whose family the page already has: a deck never restyles the app fonts', () => {
    const out = deckFontCss(
      [
        fontFace({ 'font-family': '"Roobert"', src: 'url("fonts/fake.woff2")' }),
        fontFace({ 'font-family': 'Brand', src: 'url("fonts/brand.woff2")' }),
      ],
      BASE,
      new Set(['roobert']),
    );
    expect(out.css).not.toContain('Roobert');
    expect(out.css).toContain('font-family:Brand');
  });

  test('turns allowed font @imports into stylesheets and drops every other @import', () => {
    const out = deckFontCss(
      [
        importRule('https://fonts.googleapis.com/css2?family=Inter'),
        importRule('https://evil.test/app.css'),
        importRule('theme.css'),
      ],
      BASE,
    );
    expect(out.stylesheets).toEqual(['https://fonts.googleapis.com/css2?family=Inter']);
    expect(out.css).toBe('');
  });

  test('reads @font-face inside grouping rules and skips a face without family or src', () => {
    const out = deckFontCss(
      [
        { type: 4, cssRules: [fontFace({ 'font-family': 'A', src: 'url(https://x.test/a.woff2)' })] },
        fontFace({ 'font-family': 'NoSrc' }),
      ],
      BASE,
    );
    expect(out.css).toBe('@font-face{font-family:A;src:url(https://x.test/a.woff2)}');
  });

  test('drops a descriptor value that would end the block', () => {
    const out = deckFontCss(
      [fontFace({ 'font-family': 'A', src: 'url(a.woff2)', 'font-style': 'normal}body{position:fixed' })],
      '',
    );
    expect(out.css).toBe('@font-face{font-family:A;src:url(a.woff2)}');
  });
});

/** CSSOM stand-ins: the class name is what `retargetRules` reads, as in a browser. */
class Sheet {
  constructor(public cssRules: object[]) {}
  deleteRule(i: number) {
    this.cssRules.splice(i, 1);
  }
}
class CSSStyleRule extends Sheet {
  style = { cssText: 'position: fixed !important;' };
  constructor(
    public selectorText: string,
    rules: object[] = [],
  ) {
    super(rules);
  }
}
class CSSMediaRule extends Sheet {}
class CSSSupportsRule extends Sheet {}
class CSSContainerRule extends Sheet {}
class CSSLayerBlockRule extends Sheet {}
class CSSScopeRule extends Sheet {}
class CSSStartingStyleRule extends Sheet {}
class CSSFontFaceRule {}
class CSSKeyframesRule extends Sheet {}
/** A browser that refuses a selector keeps the old text. */
class StubbornRule extends CSSStyleRule {
  constructor(text: string) {
    super(text);
    Object.defineProperty(this, 'selectorText', { get: () => text, set: () => {} });
  }
}
Object.defineProperty(StubbornRule, 'name', { value: 'CSSStyleRule' });

const selectors = (list: Sheet): string[] =>
  list.cssRules.flatMap((r) => [
    ...('selectorText' in r ? [(r as CSSStyleRule).selectorText] : [r.constructor.name]),
    ...(r instanceof Sheet ? selectors(r) : []),
  ]);

describe('retargetRules', () => {
  test('aims document selectors at the wrapper in every grouping rule it keeps', () => {
    const sheet = new Sheet([
      new CSSStyleRule('body'),
      new CSSMediaRule([new CSSStyleRule('html, body')]),
      new CSSSupportsRule([new CSSContainerRule([new CSSStyleRule(':root .x')])]),
      new CSSLayerBlockRule([new CSSStyleRule(':host')]),
      new CSSStyleRule('.slide', [new CSSStyleRule(':host &')]),
    ]);
    retargetRules(sheet);
    const out = selectors(sheet);
    expect(out).toContain(D);
    expect(out).toContain(`${D}, ${D}`);
    expect(out).toContain(`${D} .x`);
    expect(out.join(' ')).not.toContain(':host');
  });

  test('drops @scope, @starting-style and any rule it does not know', () => {
    const sheet = new Sheet([
      new CSSScopeRule([new CSSStyleRule(':scope')]),
      new CSSMediaRule([new CSSScopeRule([new CSSStyleRule(':scope')]), new CSSStyleRule('.a')]),
      new CSSStartingStyleRule([new CSSStyleRule('body')]),
      new (class CSSFutureRule extends Sheet {})([new CSSStyleRule(':scope')]),
      new CSSFontFaceRule(),
      new CSSKeyframesRule([]),
    ]);
    retargetRules(sheet);
    expect(selectors(sheet)).toEqual(['CSSMediaRule', '.a', 'CSSFontFaceRule', 'CSSKeyframesRule']);
  });

  test('drops a style rule whose selector the browser keeps aimed at :host', () => {
    const sheet = new Sheet([new StubbornRule(':host'), new CSSStyleRule('.ok')]);
    retargetRules(sheet);
    expect(selectors(sheet)).toEqual(['.ok']);
  });
});

describe('isolationCss', () => {
  test('resets every inherited property and each page custom property', () => {
    const css = isolationCss(['--radius', '--border', 'color', '--radius']);
    expect(css.startsWith('all:initial!important;')).toBe(true);
    expect(css).toContain('--radius:initial!important;');
    expect(css).toContain('--border:initial!important;');
    expect(css.match(/--radius/g)).toHaveLength(1);
    expect(css).not.toContain('color:initial');
  });

  test('keeps the host box after the reset, so `all` does not undo it', () => {
    const css = isolationCss([]);
    const box = css.indexOf('display:block');
    expect(box).toBeGreaterThan(css.indexOf('all:initial'));
    for (const decl of ['position:relative', 'contain:strict', 'overflow:hidden', 'pointer-events:none', 'width:100%', 'height:100%'])
      expect(css).toContain(`${decl}!important;`);
  });

  test('marks every declaration important, so no shadow-root rule outranks the host', () => {
    const decls = isolationCss(['--a']).split(';').filter(Boolean);
    expect(decls.length).toBeGreaterThan(5);
    for (const d of decls) expect(d.endsWith('!important')).toBe(true);
  });

  test('drops names that could break out of the declaration', () => {
    expect(isolationCss(['--ok', '--bad;color:red', '--x}'])).not.toContain('bad');
    expect(isolationCss(['--x}'])).not.toContain('}');
  });
});

describe('takeSlideStyles', () => {
  const fragment = (html: string) => {
    const win = new Window({ url: 'http://localhost' });
    const t = win.document.createElement('template');
    t.innerHTML = html;
    return t.content as unknown as DocumentFragment;
  };

  test('removes every style and link element from slide markup and returns the style text', () => {
    const root = fragment(
      '<section class="slide"><style>:host{position:fixed!important}</style><p>a</p>' +
        '<link rel="stylesheet" href="https://example.test/x.css"><style>body{background:red}</style><svg><style>i{}</style></svg></section>',
    );
    const css = takeSlideStyles(root);
    expect(root.querySelectorAll('style, link').length).toBe(0);
    expect(css).toContain(':host{position:fixed!important}');
    expect(css).toContain('body{background:red}');
    expect(css).not.toContain('example.test');
    expect(root.querySelector('p')?.textContent).toBe('a');
  });

  test('returns an empty string for a slide without its own sheet', () => {
    expect(takeSlideStyles(fragment('<section class="slide"><p>a</p></section>'))).toBe('');
  });

  test('the taken CSS, once retargeted, keeps no rule aimed at the host or the page', () => {
    const css = takeSlideStyles(fragment('<section><style>:host{position:fixed} body{background:red} :root{--background:red} *{display:none}</style></section>'));
    for (const sel of css.match(/[^{}]+(?=\{)/g) ?? []) {
      const scoped = scopeSelectors(sel.trim());
      expect(scoped).not.toContain(':host');
      expect(/(^|[\s,])(body|html|:root)\b/.test(scoped)).toBe(false);
    }
  });
});
