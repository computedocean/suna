import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  clearFormatting,
  convertList,
  fitElement,
  fitFontSize,
  overflows,
  inlineState,
  insertLineBreak,
  isSafeColor,
  joinListItem,
  liveInnerHtml,
  normalizeInline,
  rangeAt,
  rangeAtVisible,
  safeHref,
  setColor,
  setLink,
  splitListItem,
  textOffsets,
  toggleInline,
  unfitElement,
  visibleOffsets,
  withCaret,
} from './deck-text-edit';

let doc: Document;
beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  doc = win.document as unknown as Document;
});

/**
 * A text element from markup where `[` and `]` mark the selection (a lone `|` marks a caret).
 * Returns the element and a range over the marked text.
 */
function setup(markup: string): { root: Element; range: Range } {
  const holder = doc.createElement('div');
  doc.body.replaceChildren(holder);
  const caret = markup.includes('|');
  holder.innerHTML = markup.replace(/[[\]|]/g, '');
  const root = holder.firstElementChild!;
  const plain = (s: string) => {
    const tmp = doc.createElement('div');
    tmp.innerHTML = s;
    return (tmp.textContent ?? '').length;
  };
  // Offsets in text characters: everything before the marker, tags removed.
  const inner = markup.replace(/^<[^>]+>/, '');
  const at = (marker: string) => plain(inner.slice(0, inner.indexOf(marker)).replace(/[[\]|]/g, ''));
  const start = caret ? at('|') : at('[');
  const end = caret ? start : at(']');
  return { root, range: rangeAt(root, start, end) };
}

describe('offsets', () => {
  test('textOffsets and rangeAt round-trip across inline tags', () => {
    const { root, range } = setup('<p>ab<b>c[de</b>f]g</p>');
    expect(range.toString()).toBe('def');
    expect(textOffsets(root, range)).toEqual({ start: 3, end: 6 });
  });
});

describe('toggleInline', () => {
  test('bold wraps the selected text only', () => {
    const { root, range } = setup('<p>Hel[lo wor]ld</p>');
    const next = toggleInline(root, range, 'b');
    expect(root.innerHTML).toBe('Hel<b>lo wor</b>ld');
    expect(next.toString()).toBe('lo wor');
  });

  test('bold across a partly bold run extends it and merges into one tag', () => {
    const { root, range } = setup('<p>a[b<b>c]d</b>e</p>');
    toggleInline(root, range, 'b');
    expect(root.innerHTML).toBe('a<b>bcd</b>e');
  });

  test('bold on fully bold text removes it, keeping the rest bold', () => {
    const { root, range } = setup('<p><b>ab[cd]ef</b></p>');
    const next = toggleInline(root, range, 'b');
    expect(root.innerHTML).toBe('<b>ab</b>cd<b>ef</b>');
    expect(next.toString()).toBe('cd');
  });

  test('strong counts as bold and is removed', () => {
    const { root, range } = setup('<p><strong>[all]</strong></p>');
    toggleInline(root, range, 'b');
    expect(root.innerHTML).toBe('all');
  });

  test('removing italic keeps a nested bold', () => {
    const { root, range } = setup('<p><i>x<b>[y]</b>z</i></p>');
    toggleInline(root, range, 'i');
    expect(root.innerHTML).toBe('<i>x</i><b>y</b><i>z</i>');
  });

  test('underline and strikethrough use u and s; a fully selected tag is wrapped whole', () => {
    const { root, range } = setup('<p>[ab]</p>');
    let next = toggleInline(root, range, 'u');
    next = toggleInline(root, next, 's');
    expect(root.innerHTML).toBe('<s><u>ab</u></s>');
  });

  test('a list: formatting never wraps the whitespace between items', () => {
    const { root, range } = setup('<ul>\n<li>[one</li>\n<li>two]</li>\n</ul>');
    toggleInline(root, range, 'b');
    expect(root.innerHTML).toBe('\n<li><b>one</b></li>\n<li><b>two</b></li>\n');
  });

  test('a caret toggles nothing in the text', () => {
    const { root, range } = setup('<p>ab|cd</p>');
    toggleInline(root, range, 'b');
    expect(root.innerHTML).toBe('abcd');
  });
});

describe('inlineState', () => {
  test('reports tags every selected character has', () => {
    const { root, range } = setup('<p><b>[a<i>b</i>]</b><a href="https://x.test">c</a></p>');
    expect(inlineState(root, range)).toMatchObject({
      bold: true,
      italic: false,
      underline: false,
      strike: false,
      link: null,
    });
  });

  test('a caret reads the formatting around it, link and color included', () => {
    const { root, range } = setup(
      '<p><span style="color:var(--accent)"><a href="https://x.test">ab|c</a></span></p>',
    );
    expect(inlineState(root, range)).toMatchObject({
      bold: false,
      link: 'https://x.test',
      color: 'var(--accent)',
    });
  });
});

describe('setLink', () => {
  test('wraps the selection in a link', () => {
    const { root, range } = setup('<p>go [here] now</p>');
    setLink(root, range, 'https://kortix.com');
    expect(root.innerHTML).toBe('go <a href="https://kortix.com">here</a> now');
  });

  test('a caret inside a link changes its href', () => {
    const { root, range } = setup('<p><a href="https://a.test">li|nk</a></p>');
    setLink(root, range, 'https://b.test');
    expect(root.innerHTML).toBe('<a href="https://b.test">link</a>');
  });

  test('a caret outside a link inserts the URL as a link', () => {
    const { root, range } = setup('<p>see |</p>');
    setLink(root, range, 'https://b.test');
    expect(root.innerHTML).toBe('see <a href="https://b.test">https://b.test</a>');
  });

  test('null removes the link around a caret', () => {
    const { root, range } = setup('<p>a <a href="https://a.test">li|nk</a> b</p>');
    setLink(root, range, null);
    expect(root.innerHTML).toBe('a link b');
  });

  test('an unsafe href is refused', () => {
    const { root, range } = setup('<p>[x]</p>');
    setLink(root, range, 'javascript:alert(1)');
    expect(root.innerHTML).toBe('x');
  });

  test('safeHref adds https to a bare domain and refuses script URLs', () => {
    expect(safeHref('kortix.com')).toBe('https://kortix.com');
    expect(safeHref(' https://a.test/x ')).toBe('https://a.test/x');
    expect(safeHref('mailto:a@b.test')).toBe('mailto:a@b.test');
    expect(safeHref('#slide-abc')).toBe('#slide-abc');
    expect(safeHref('//cdn.test/a')).toBe('https://cdn.test/a');
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('data:text/html,x')).toBeNull();
    expect(safeHref('')).toBeNull();
  });
});

describe('setColor', () => {
  test('wraps the selection in a color span', () => {
    const { root, range } = setup('<p>a[bc]d</p>');
    setColor(root, range, 'var(--accent)');
    expect(root.innerHTML).toBe('a<span style="color:var(--accent)">bc</span>d');
  });

  test('recolors part of a colored span and merges equal neighbours', () => {
    const { root, range } = setup('<p><span style="color:#ff0000">ab[cd]</span>ef</p>');
    setColor(root, range, '#ff0000');
    expect(root.innerHTML).toBe('<span style="color:#ff0000">abcd</span>ef');
  });

  test('null removes the color and keeps other span styles', () => {
    const { root, range } = setup(
      '<p><span style="font-weight:700;color:#ff0000">[ab]</span></p>',
    );
    setColor(root, range, null);
    expect(root.innerHTML).toBe('<span style="font-weight:700">ab</span>');
  });

  test('an unsafe color is refused', () => {
    const { root, range } = setup('<p>[ab]</p>');
    setColor(root, range, 'red;background:url(x)');
    expect(root.innerHTML).toBe('ab');
  });

  test('isSafeColor accepts hex, rgb, hsl, oklch, names and theme vars', () => {
    for (const ok of ['#fff', '#3b5bfd', '#3b5bfd80', 'rgb(1, 2, 3)', 'hsl(10 20% 30%)', 'oklch(0.6 0.1 70)', 'red', 'var(--accent)'])
      expect(isSafeColor(ok)).toBe(true);
    for (const bad of ['', 'url(x)', 'red;x:y', 'var(--a);', 'expression(1)', '#ggg'])
      expect(isSafeColor(bad)).toBe(false);
  });
});

describe('clearFormatting', () => {
  test('removes inline formatting in the selection and keeps links', () => {
    const { root, range } = setup(
      '<p><b>a[b</b><i>c</i><span style="color:red">d</span><a href="https://a.test">e]</a></p>',
    );
    clearFormatting(root, range);
    expect(root.innerHTML).toBe('<b>a</b>bcd<a href="https://a.test">e</a>');
  });
});

describe('line breaks and lists', () => {
  test('Enter in a paragraph inserts a br, with a placeholder at the end', () => {
    const { root, range } = setup('<p>ab|</p>');
    const next = insertLineBreak(root, range);
    expect(root.innerHTML).toBe('ab<br><br>');
    expect(next.collapsed).toBe(true);
    expect(textOffsets(root, next)).toEqual({ start: 2, end: 2 });
  });

  test('Enter in the middle splits the line with one br', () => {
    const { root, range } = setup('<p>a[b]c</p>');
    insertLineBreak(root, range);
    expect(root.innerHTML).toBe('a<br>c');
  });

  test('a space that starts the new line stays visible, so typed text keeps its word gap', () => {
    const { root, range } = setup('<p>Q3| review</p>');
    insertLineBreak(root, range);
    expect(root.innerHTML).toBe('Q3<br>&nbsp;review');
  });

  test('a split list item keeps the space that starts its text', () => {
    const { root, range } = setup('<ul><li>one| <b>two</b></li></ul>');
    splitListItem(root, range);
    expect(root.innerHTML).toBe('<li>one</li><li>&nbsp;<b>two</b></li>');
  });

  test('Enter in a list item splits it into two items', () => {
    const { root, range } = setup('<ul><li>on|e</li><li>two</li></ul>');
    const next = splitListItem(root, range);
    expect(root.innerHTML).toBe('<li>on</li><li>e</li><li>two</li>');
    expect(next.startContainer.parentElement?.closest('li')).toBe(root.children[1] as HTMLLIElement);
  });

  test('Enter at the end of an item adds an empty item', () => {
    const { root, range } = setup('<ol><li><b>one|</b></li></ol>');
    splitListItem(root, range);
    expect(root.innerHTML).toBe('<li><b>one</b></li><li><br></li>');
  });

  test('convertList turns br lines into items and keeps attributes', () => {
    const { root } = setup('<p class="ts-body" data-el="e1" style="color:red">a<br><b>b</b><br></p>');
    const list = convertList(root, 'ul');
    expect(list.outerHTML).toBe(
      '<ul class="ts-body" data-el="e1" style="color:red"><li>a</li><li><b>b</b></li></ul>',
    );
    const ol = convertList(list, 'ol');
    expect(ol.localName).toBe('ol');
    const back = convertList(ol, null);
    expect(back.outerHTML).toBe(
      '<p class="ts-body" data-el="e1" style="color:red">a<br><b>b</b></p>',
    );
    expect(back.isConnected).toBe(true);
  });
});

describe('normalizeInline', () => {
  test('merges equal neighbours, unwraps nested twins, drops empty and bare tags', () => {
    const { root } = setup(
      '<p><b>a</b><b>b</b><i></i><span>c</span><b><b>d</b></b><span style="color:red">e</span><span style="color:red">f</span></p>',
    );
    normalizeInline(root);
    expect(root.innerHTML).toBe('<b>ab</b>c<b>d</b><span style="color:red">ef</span>');
  });

  test('keeps an agent span with a class', () => {
    const { root } = setup('<p><span class="hl">x</span><span class="hl">y</span></p>');
    normalizeInline(root);
    expect(root.innerHTML).toBe('<span class="hl">xy</span>');
  });
});

describe('liveInnerHtml', () => {
  test('relativizes stage URLs, normalizes and drops a trailing placeholder br', () => {
    const { root } = setup(
      '<p><a href="https://view.test/a/notes.html">n</a><img src="https://view.test/a/assets/x.png"><b>x</b><b>y</b><br></p>',
    );
    expect(liveInnerHtml(root, 'https://view.test/a/index.html')).toBe(
      '<a href="notes.html">n</a><img src="assets/x.png"><b>xy</b>',
    );
  });

  test('keeps a trailing empty line (two br)', () => {
    const { root } = setup('<p>a<br><br></p>');
    expect(liveInnerHtml(root, '')).toBe('a<br><br>');
  });

  test('does not touch the live element', () => {
    const { root } = setup('<p><b>x</b><b>y</b></p>');
    liveInnerHtml(root, '');
    expect(root.innerHTML).toBe('<b>x</b><b>y</b>');
  });
});

describe('fitFontSize', () => {
  test('steps down 2px until the text fits, never below 12', () => {
    const fits = (limit: number) => (size: number) => size <= limit;
    expect(fitFontSize(64, fits(100))).toBe(null);
    expect(fitFontSize(64, fits(57))).toBe(56);
    expect(fitFontSize(64, fits(5))).toBe(12);
    expect(fitFontSize(13, fits(5))).toBe(12);
  });

  test('searches the 2px grid in a few probes, not one per step', () => {
    let calls = 0;
    const size = fitFontSize(96, (s) => (calls++, s <= 14));
    expect(size).toBe(14);
    expect(calls).toBeLessThanOrEqual(7);
  });
});

describe('fitElement', () => {
  /** A box 100px tall whose text is `k` × its font size tall. */
  const box = (style: string) => {
    const el = doc.createElement('p');
    el.setAttribute('style', style);
    el.setAttribute('data-fit', 'shrink');
    doc.body.append(el);
    const m = { k: 5 };
    Object.defineProperty(el, 'clientHeight', { value: 100 });
    Object.defineProperty(el, 'clientWidth', { value: 500 });
    Object.defineProperty(el, 'scrollWidth', { value: 500 });
    Object.defineProperty(el, 'scrollHeight', { get: () => parseFloat(el.style.fontSize) * m.k });
    return { el, m };
  };

  test("starts from the author's inline size, marks what it wrote, and restores the author size", () => {
    const { el, m } = box('font-size:40px');
    expect(fitElement(el)).toBe(20);
    expect(el.style.fontSize).toBe('20px');
    expect(el.getAttribute('data-fit-size')).toBe('20');
    expect(el.getAttribute('data-fit-base')).toBe('40px');
    m.k = 1;
    expect(fitElement(el)).toBeNull();
    expect(el.style.fontSize).toBe('40px');
    expect(el.hasAttribute('data-fit-size')).toBe(false);
    expect(el.hasAttribute('data-fit-base')).toBe(false);
  });

  test('unfitElement puts the author size back', () => {
    const { el } = box('font-size:40px');
    fitElement(el);
    unfitElement(el);
    expect(el.style.fontSize).toBe('40px');
    expect(el.hasAttribute('data-fit-size')).toBe(false);
  });
});

describe('overflows', () => {
  const box = (font: number, scroll: [number, number], client: [number, number]) => {
    const el = doc.createElement('p');
    el.style.fontSize = `${font}px`;
    doc.body.append(el);
    const set = (k: string, v: number) => Object.defineProperty(el, k, { value: v });
    set('scrollHeight', scroll[0]);
    set('scrollWidth', scroll[1]);
    set('clientHeight', client[0]);
    set('clientWidth', client[1]);
    return el;
  };

  test('glyphs that stick out of a tight line height are not overflow', () => {
    expect(overflows(box(96, [103, 1640], [100, 1640]))).toBe(false);
  });

  test('a line more than the box holds is overflow', () => {
    expect(overflows(box(32, [278, 560], [200, 560]))).toBe(true);
    expect(overflows(box(32, [200, 600], [200, 560]))).toBe(true);
  });
});

describe('withCaret', () => {
  test('a caret format applies to the text typed next', () => {
    const { root, range } = setup('<p>ab|cd</p>');
    const next = withCaret(root, range, (r, rg) => toggleInline(r, rg, 'b'));
    expect(root.innerHTML).toBe('ab<b>\u200B</b>cd');
    expect(next.collapsed).toBe(true);
    expect(next.startContainer.parentElement?.localName).toBe('b');
    // Typing goes into the marked node; the marker never reaches the saved HTML.
    (next.startContainer as Text).insertData(next.startOffset, 'X');
    expect(liveInnerHtml(root, '')).toBe('ab<b>X</b>cd');
  });

  test('a caret inside bold turns bold off for the next text', () => {
    const { root, range } = setup('<p><b>ab|cd</b></p>');
    withCaret(root, range, (r, rg) => toggleInline(r, rg, 'b'));
    expect(root.innerHTML).toBe('<b>ab</b>\u200B<b>cd</b>');
    expect(liveInnerHtml(root, '')).toBe('<b>abcd</b>');
  });

  test('saved offsets leave the caret mark out, and come back after it', () => {
    const { root, range } = setup('<p>ab|cd</p>');
    const next = withCaret(root, range, (r, rg) => toggleInline(r, rg, 'b'));
    const saved = visibleOffsets(root, next);
    expect(saved).toEqual({ start: 2, end: 2 });
    // The saved HTML has no mark: the same offsets land between "ab" and "cd".
    expect(textOffsets(root, rangeAt(root, 2, 2))).toEqual({ start: 2, end: 2 });
    // In the live node the caret returns after the mark, inside the bold.
    const back = rangeAtVisible(root, saved.start, saved.end);
    expect(back.startContainer.parentElement?.localName).toBe('b');
    expect(back.startOffset).toBe(1);
  });

  test('a selection is passed through unchanged', () => {
    const { root, range } = setup('<p>[ab]</p>');
    withCaret(root, range, (r, rg) => toggleInline(r, rg, 'i'));
    expect(root.innerHTML).toBe('<i>ab</i>');
  });
});

describe('joinListItem', () => {
  /** A caret at the start of the second item, as the browser reports it there. */
  const atSecond = (markup: string) => {
    const { root } = setup(markup);
    const range = doc.createRange();
    range.setStart(root.children[1], 0);
    range.collapse(true);
    return { root, range };
  };

  test('Backspace at the start of an item joins it to the item before', () => {
    const { root, range } = atSecond('<ul><li>ab</li><li><b>cd</b></li></ul>');
    const next = joinListItem(root, range)!;
    expect(root.innerHTML).toBe('<li>ab<b>cd</b></li>');
    expect(textOffsets(root, next)).toEqual({ start: 2, end: 2 });
  });

  test('an empty item goes and the caret ends the item before', () => {
    const { root, range } = atSecond('<ul><li>ab</li><li><br></li></ul>');
    joinListItem(root, range);
    expect(root.innerHTML).toBe('<li>ab</li>');
  });

  test('the first item keeps its place; inside an item it is not a join', () => {
    const first = setup('<ol><li>|ab</li></ol>');
    expect(joinListItem(first.root, first.range)).not.toBeNull();
    expect(first.root.innerHTML).toBe('<li>ab</li>');
    const mid = setup('<ol><li>a|b</li></ol>');
    expect(joinListItem(mid.root, mid.range)).toBeNull();
    const para = setup('<p>|ab</p>');
    expect(joinListItem(para.root, para.range)).toBeNull();
  });
});
