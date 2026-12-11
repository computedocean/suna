import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { hasActiveContent, isScriptUrl, sanitize } from './deck-sanitize';

let parse: (html: string) => Document;

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
  parse = (html) => new DOMParser().parseFromString(html, 'text/html');
});

const clean = (html: string) => {
  const doc = parse(html);
  sanitize(doc);
  return doc;
};
/** Serialize and parse again, as a reload of the saved deck would. */
const reparse = (doc: Document) => parse(`<!doctype html>\n${doc.documentElement.outerHTML}`);

const DIRTY = `<!doctype html>
<html><head><title>x</title><base href="http://evil.test/"><meta http-equiv="refresh" content="0;url=http://evil.test"><meta charset="utf-8"><script>evil()</script></head>
<body onload="evil()">
<section class="slide" data-slide="d1a2b3c">
  <p data-el="d1aaaaa" onclick="evil()" onMouseOver="evil()" class="keep">Hi</p>
  <a data-el="d2aaaaa" href="javascript:evil()">a</a>
  <a data-el="d3aaaaa" href=" JaVa&#x09;Script:evil()">b</a>
  <img data-el="d4aaaaa" src="data:text/html;base64,PHNjcmlwdD4=" onerror="evil()">
  <img data-el="d5aaaaa" src="data:image/png;base64,iVBORw0=">
  <svg data-el="d6aaaaa"><a xlink:href="javascript:evil()"><text>t</text></a></svg>
  <a data-el="d8aaaaa" href="VBScript:evil()">v</a>
  <form><button data-el="d9aaaaa" formaction="javascript:evil()">go</button></form>
  <iframe src="https://evil.test"></iframe>
  <object data="x.swf"></object>
  <embed src="x.swf">
  <a data-el="d7aaaaa" href="https://kortix.com">ok</a>
</section>
<script>evil()</script>
</body></html>`;

describe('sanitize', () => {
  test('strips every listed vector and keeps safe content', () => {
    const doc = clean(DIRTY);
    for (const tag of ['script', 'iframe', 'object', 'embed', 'base', 'meta[http-equiv]']) {
      expect(doc.querySelectorAll(tag).length).toBe(0);
    }
    expect(doc.querySelector('meta[charset]')).not.toBeNull();
    expect(doc.body.hasAttribute('onload')).toBe(false);
    const p = doc.querySelector('[data-el="d1aaaaa"]')!;
    expect(p.getAttributeNames().some((n) => n.toLowerCase().startsWith('on'))).toBe(false);
    expect(p.getAttribute('class')).toBe('keep');
    for (const id of ['d2aaaaa', 'd3aaaaa', 'd8aaaaa']) {
      expect(doc.querySelector(`[data-el="${id}"]`)!.hasAttribute('href')).toBe(false);
    }
    expect(doc.querySelector('[data-el="d9aaaaa"]')!.hasAttribute('formaction')).toBe(false);
    const badImg = doc.querySelector('[data-el="d4aaaaa"]')!;
    expect(badImg.hasAttribute('src')).toBe(false);
    expect(badImg.hasAttribute('onerror')).toBe(false);
    expect(doc.querySelector('[data-el="d5aaaaa"]')!.getAttribute('src')).toBe('data:image/png;base64,iVBORw0=');
    expect(doc.querySelector('svg a')!.hasAttribute('xlink:href')).toBe(false);
    expect(doc.querySelector('[data-el="d7aaaaa"]')!.getAttribute('href')).toBe('https://kortix.com');
  });

  test('removes frame and frameset', () => {
    const doc = parse('<p>x</p>');
    const frame = doc.createElement('frame');
    frame.setAttribute('src', 'https://evil.test');
    doc.body.appendChild(frame);
    doc.body.appendChild(doc.createElement('frameset'));
    sanitize(doc);
    expect(doc.querySelectorAll('frame, frameset').length).toBe(0);
  });

  test('removes svg <animate>/<set> that rewrite an href', () => {
    const doc = clean(
      '<svg><a><animate attributeName="href" to="javascript:evil()"></animate><set attributeName="xlink:href" to="javascript:evil()"></set><animate attributeName="x" to="5"></animate><text>t</text></a></svg>',
    );
    expect([...doc.querySelectorAll('animate, set')].map((n) => n.getAttribute('attributeName'))).toEqual(['x']);
  });

  test('I1 noscript mXSS does not survive serialize and re-parse', () => {
    const doc = clean('<p>a</p><noscript><style></noscript><img src=x onerror=alert(1)></style></noscript>');
    expect(doc.querySelectorAll('noscript, img[onerror]').length).toBe(0);
    const again = reparse(doc);
    expect(again.querySelectorAll('img[onerror]').length).toBe(0);
    expect(again.documentElement.outerHTML).not.toContain('onerror');
  });

  test('I1 noembed, noframes and xmp are removed', () => {
    const doc = clean('<noembed><img src=x onerror=a()></noembed><noframes><img src=x onerror=a()></noframes><xmp><img src=x onerror=a()></xmp><p>k</p>');
    expect(doc.querySelectorAll('noembed, noframes, xmp').length).toBe(0);
    expect(reparse(doc).documentElement.outerHTML).not.toContain('onerror');
    expect(doc.body.innerHTML).toBe('<p>k</p>');
  });

  test('I2 template elements are removed, including nested ones', () => {
    const doc = clean('<p>a</p><template><img src=x onerror=a()><template><script>b()</script></template></template>');
    expect(doc.querySelectorAll('template').length).toBe(0);
    expect(reparse(doc).documentElement.outerHTML).not.toContain('onerror');
  });

  test('I2 template content is sanitized inside a fragment', () => {
    const doc = parse('<p>x</p>');
    const outer = doc.createElement('template') as HTMLTemplateElement;
    outer.innerHTML = '<div><template><img src=x onerror=a()></template></div>';
    sanitize(outer.content);
    expect(outer.innerHTML).toBe('<div></div>');
  });

  test('I2 template[data-comments] keeps only its text', () => {
    const json = '[{"id":"c1","body":"<b>hi</b>"}]';
    const escaped = json.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const doc = clean(`<template data-comments="">${escaped}<img src=x onerror=a()></template><p>k</p>`);
    const t = doc.querySelector('template[data-comments]') as HTMLTemplateElement;
    expect(t).not.toBeNull();
    expect(t.content.children.length).toBe(0);
    expect(t.content.textContent).toBe(json);
    const again = reparse(doc).querySelector('template[data-comments]') as HTMLTemplateElement;
    expect(again.content.children.length).toBe(0);
    expect(again.content.textContent).toBe(json);
  });

  test('is idempotent', () => {
    const doc = clean('<p onclick="x()">a</p><script>1</script>');
    sanitize(doc);
    expect(doc.body.innerHTML).toBe('<p>a</p>');
  });
});

describe('isScriptUrl', () => {
  test('flags script and html-document URLs, ignores safe ones', () => {
    for (const v of ['javascript:x', ' JAVASCRIPT:x', 'java\tscript:x', 'vbscript:x', 'data:text/html,<p>', 'DATA:TEXT/HTML;base64,AA']) {
      expect(isScriptUrl(v)).toBe(true);
    }
    for (const v of ['https://kortix.com', 'assets/a.png', 'data:image/png;base64,AA', '#slide-2']) {
      expect(isScriptUrl(v)).toBe(false);
    }
  });
});

describe('hasActiveContent', () => {
  test('finds scripts, on* handlers and script URLs', () => {
    expect(hasActiveContent('<html><body><section class="slide"><script>x()</script></section></body></html>')).toBe(true);
    expect(hasActiveContent('<html><head><script src="a.js"></script></head><body></body></html>')).toBe(true);
    expect(hasActiveContent('<html><body onload="x()"></body></html>')).toBe(true);
    expect(hasActiveContent('<section class="slide"><img src="a.png" onerror="x()"></section>')).toBe(true);
    expect(hasActiveContent('<section class="slide"><a href=" javascript:x()">a</a></section>')).toBe(true);
  });

  test('finds everything else sanitize drops: an embed frame, an object, a template, noscript, an href animation', () => {
    expect(hasActiveContent('<section class="slide"><iframe src="https://www.youtube.com/embed/x"></iframe></section>')).toBe(true);
    expect(hasActiveContent('<section class="slide"><object data="a.swf"></object><embed src="a.swf"></section>')).toBe(true);
    expect(hasActiveContent('<section class="slide"><template><p>x</p></template></section>')).toBe(true);
    expect(hasActiveContent('<section class="slide"><noscript>x</noscript></section>')).toBe(true);
    expect(hasActiveContent('<svg><a><set attributeName="href" to="javascript:x()"/></a></svg>')).toBe(true);
  });

  test('the comments template is kept, so a deck with comments has none', () => {
    expect(
      hasActiveContent(
        '<!doctype html><html data-kortix-deck="1"><body><section class="slide" data-slide="a1"><p data-el="e1">x</p></section><template data-comments>[{"id":"c1","text":"hi"}]</template></body></html>',
      ),
    ).toBe(false);
  });

  test('a plain deck has none', () => {
    expect(
      hasActiveContent(
        '<!doctype html><html data-kortix-deck="1"><head><style>.slide{color:red}</style></head><body><section class="slide" data-slide="a1b2c3d"><p data-el="e1" data-online="1">online</p><a href="https://x.test">x</a></section></body></html>',
      ),
    ).toBe(false);
  });
});
