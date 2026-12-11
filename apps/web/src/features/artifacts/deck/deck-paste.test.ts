import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { pasteFragment, pasteInto, plainFragment, richFragment } from './deck-paste';
import { rangeAt } from './deck-text-edit';

let doc: Document;
beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  doc = win.document as unknown as Document;
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const html = (frag: DocumentFragment) => {
  const div = doc.createElement('div');
  div.append(frag);
  return div.innerHTML;
};

describe('plainFragment', () => {
  test('lines become text with br between them', () => {
    expect(html(plainFragment(doc, 'one\r\ntwo\nthree'))).toBe('one<br>two<br>three');
  });

  test('markup in plain text stays text', () => {
    expect(html(plainFragment(doc, '<b>x</b> & <script>'))).toBe('&lt;b&gt;x&lt;/b&gt; &amp; &lt;script&gt;');
  });

  test('a trailing newline is dropped', () => {
    expect(html(plainFragment(doc, 'a\n'))).toBe('a');
  });
});

describe('richFragment', () => {
  const PAGE = `<html><head><style>p{color:red}</style><script>window.evil=1</script><title>T</title></head>
<body onload="evil()">
<h1 style="font-size:40px">Big <strong>title</strong></h1>
<p class="x" style="font-family:Comic Sans">Some <em>emph</em>, <u>under</u> and <a href="https://kortix.com" onclick="evil()" target="_blank">link</a>.</p>
<p><span style="font-weight:700">bold span</span> <span style="font-style:italic;color:#e11d48">red italic</span> <span style="color:#000000">black</span></p>
<p><a href="javascript:evil()">bad link</a><img src="x.png" onerror="evil()"><iframe src="https://evil.test"></iframe></p>
<ul><li>item one</li><li>item   two</li></ul>
<template><b>hidden</b></template><noscript><b>ns</b></noscript>
<style>.y{}</style>
</body></html>`;

  test('keeps only b, i, u, s, a, br and span color; blocks become lines', () => {
    const out = html(richFragment(doc, PAGE));
    expect(out).toBe(
      'Big <b>title</b><br>' +
        'Some <i>emph</i>, <u>under</u> and <a href="https://kortix.com">link</a>.<br>' +
        '<b>bold span</b> <i><span style="color:#e11d48">red italic</span></i> black<br>' +
        'bad link<br>' +
        'item one<br>item two',
    );
  });

  test('nothing that runs survives', () => {
    const out = html(richFragment(doc, PAGE));
    expect(out).not.toMatch(/script|onload|onclick|onerror|javascript:|iframe|img|style=".*font|template|hidden|ns/i);
  });

  test('pre keeps its line breaks', () => {
    expect(html(richFragment(doc, '<pre>a\nb</pre>'))).toBe('a<br>b');
  });

  test('a color that could inject CSS is dropped', () => {
    expect(html(richFragment(doc, '<span style="color:red;background:url(x)">x</span><font color="url(y)">y</font>'))).toBe(
      '<span style="color:red">x</span>y',
    );
  });
});

describe('pasteInto', () => {
  test('replaces the selection and puts the caret after the paste', () => {
    const p = doc.createElement('p');
    p.innerHTML = 'ab<b>cd</b>ef';
    doc.body.replaceChildren(p);
    const range = rangeAt(p, 1, 3);
    const next = pasteInto(p, range, plainFragment(doc, 'X\nY'));
    expect(p.innerHTML).toBe('aX<br>Y<b>d</b>ef');
    expect(next.collapsed).toBe(true);
    // The caret sits after "Y": typing continues there.
    expect(next.startContainer.textContent).toBe('Y');
  });

  test('pasteFragment picks plain text unless rich is asked and html is there', () => {
    const data = { text: 'plain', html: '<b>rich</b>' };
    expect(html(pasteFragment(doc, data, false))).toBe('plain');
    expect(html(pasteFragment(doc, data, true))).toBe('<b>rich</b>');
    expect(html(pasteFragment(doc, { text: 'only', html: '' }, true))).toBe('only');
  });

  test('a plain paste from an HTML-only clipboard keeps its line breaks', () => {
    const data = { text: '', html: 'a<br><b>b</b><p>c</p>' };
    expect(html(pasteFragment(doc, data, false))).toBe('a<br>b<br>c');
  });
});
