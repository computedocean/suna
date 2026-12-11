/**
 * Paste into a slide text element. Framework-free. ⌘V is a rich paste when the clipboard has
 * HTML; ⇧⌘V (and a text-only clipboard) pastes plain text: lines become `<br>`. A rich paste
 * keeps inline formatting only — `<b>`, `<i>`, `<u>`, `<s>`, `<a href>`
 * (http, https, mailto), `<br>` and `<span style="color:…">` — and turns every block into a
 * line. Nothing else of the source page lands: no script, style, class, font, size or image.
 * The clipboard HTML is parsed with `DOMParser` (an inert document: nothing in it runs).
 */
import { parseDecls } from './deck-model';
import {
  isSafeColor,
  normalizeInline,
  rangeAt,
  safeHref,
  textOffsets,
} from './deck-text-edit';

export interface ClipboardText {
  text: string;
  html: string;
}

interface Fmt {
  b: boolean;
  i: boolean;
  u: boolean;
  s: boolean;
  href: string | null;
  color: string | null;
}

type Piece = { text: string; fmt: Fmt } | 'br' | 'block';

const SKIP = new Set([
  'script',
  'style',
  'template',
  'noscript',
  'head',
  'title',
  'meta',
  'link',
  'iframe',
  'frame',
  'object',
  'embed',
  'svg',
  'math',
  'img',
  'picture',
  'video',
  'audio',
  'canvas',
  'input',
  'select',
  'textarea',
]);
const BLOCK = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ul',
  'ol',
  'tr',
  'table',
  'blockquote',
  'pre',
  'section',
  'article',
  'header',
  'footer',
  'aside',
  'nav',
  'main',
  'figure',
  'figcaption',
  'dl',
  'dt',
  'dd',
  'hr',
  'address',
]);
/** Ink every page has by default: pasting it would paint text black on a dark slide. */
const DEFAULT_INK = /^(#000|#000000|#000000ff|black|windowtext|rgba?\(\s*0\s*,\s*0\s*,\s*0\s*(,\s*1\s*)?\)|inherit|initial|currentcolor)$/i;

/** Plain text: each line a text node, `<br>` between lines; one trailing newline dropped. */
export function plainFragment(doc: Document, text: string): DocumentFragment {
  const frag = doc.createDocumentFragment();
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  lines.forEach((line, i) => {
    if (i) frag.append(doc.createElement('br'));
    if (line) frag.append(doc.createTextNode(line));
  });
  return frag;
}

function readFmt(el: Element, fmt: Fmt): Fmt {
  const next = { ...fmt };
  const tag = el.localName;
  if (tag === 'b' || tag === 'strong') next.b = true;
  if (tag === 'i' || tag === 'em') next.i = true;
  if (tag === 'u' || tag === 'ins') next.u = true;
  if (tag === 's' || tag === 'strike' || tag === 'del') next.s = true;
  if (tag === 'a') {
    const href = safeHref(el.getAttribute('href') ?? '');
    next.href = href && /^(https?:|mailto:)/i.test(href) ? href : null;
  }
  const colors: string[] = [];
  if (tag === 'font' && el.getAttribute('color')) colors.push(el.getAttribute('color')!);
  const style = el.getAttribute('style');
  if (style) {
    const decls = parseDecls(style);
    const weight = decls.get('font-weight');
    if (weight) {
      const n = Number(weight);
      next.b = /bold/i.test(weight) || (Number.isFinite(n) && n >= 600);
    }
    const italic = decls.get('font-style');
    if (italic) next.i = /italic|oblique/i.test(italic);
    const deco = decls.get('text-decoration-line') ?? decls.get('text-decoration');
    if (deco) {
      next.u = /underline/i.test(deco);
      next.s = /line-through/i.test(deco);
    }
    const color = decls.get('color');
    if (color) colors.push(color);
  }
  for (const c of colors) {
    const v = c.trim();
    if (isSafeColor(v) && !/^var\(/.test(v)) next.color = DEFAULT_INK.test(v) ? null : v;
  }
  return next;
}

function collect(node: Node, fmt: Fmt, pre: boolean, out: Piece[]): void {
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3) {
      const raw = (c as Text).data;
      if (pre) {
        raw.split('\n').forEach((line, i) => {
          if (i) out.push('br');
          if (line) out.push({ text: line, fmt });
        });
      } else {
        const text = raw.replace(/[\t\n\r\f ]+/g, ' ');
        if (text) out.push({ text, fmt });
      }
      continue;
    }
    if (c.nodeType !== 1) continue;
    const el = c as Element;
    const tag = el.localName;
    if (SKIP.has(tag)) continue;
    if (tag === 'br') {
      out.push('br');
      continue;
    }
    const block = BLOCK.has(tag);
    if (block) out.push('block');
    if (tag === 'td' || tag === 'th') out.push({ text: ' ', fmt });
    collect(el, readFmt(el, fmt), pre || tag === 'pre', out);
    if (block) out.push('block');
  }
}

function build(doc: Document, text: string, fmt: Fmt): Node {
  let node: Node = doc.createTextNode(text);
  const wrapIn = (tag: string, attr?: [string, string]) => {
    const el = doc.createElement(tag);
    if (attr) el.setAttribute(attr[0], attr[1]);
    el.append(node);
    node = el;
  };
  if (fmt.color) wrapIn('span', ['style', `color:${fmt.color}`]);
  if (fmt.href) wrapIn('a', ['href', fmt.href]);
  if (fmt.s) wrapIn('s');
  if (fmt.u) wrapIn('u');
  if (fmt.i) wrapIn('i');
  if (fmt.b) wrapIn('b');
  return node;
}

/** Clipboard HTML reduced to inline formatting, each block on its own line. */
export function richFragment(doc: Document, html: string): DocumentFragment {
  const src = new DOMParser().parseFromString(html, 'text/html');
  const pieces: Piece[] = [];
  const none: Fmt = { b: false, i: false, u: false, s: false, href: null, color: null };
  collect(src.body ?? src.documentElement, none, false, pieces);

  // Lines: a `br` always breaks; a block edge breaks only between non-empty lines.
  const lines: { text: string; fmt: Fmt }[][] = [[]];
  for (const p of pieces) {
    if (p === 'br') lines.push([]);
    else if (p === 'block') {
      if (lines.at(-1)!.some((x) => x.text.trim())) lines.push([]);
    } else lines.at(-1)!.push(p);
  }
  while (lines.length > 1 && !lines.at(-1)!.some((x) => x.text.trim())) lines.pop();

  const holder = doc.createElement('div');
  lines.forEach((line, n) => {
    if (n) holder.append(doc.createElement('br'));
    // Trim the line's ends and the doubled space at a seam between two runs.
    let prevSpace = true;
    const runs = line.map((r) => {
      let text = r.text;
      if (prevSpace) text = text.replace(/^ +/, '');
      if (text) prevSpace = text.endsWith(' ');
      return { ...r, text };
    });
    for (let i = runs.length - 1; i >= 0; i--) {
      runs[i].text = runs[i].text.replace(/ +$/, '');
      if (runs[i].text) break;
    }
    for (const r of runs) if (r.text) holder.append(build(doc, r.text, r.fmt));
  });
  normalizeInline(holder);
  const frag = doc.createDocumentFragment();
  frag.append(...holder.childNodes);
  return frag;
}

/** The text of a cleaned fragment, its `<br>`s as line breaks (`innerText` needs a layout). */
function lines(frag: DocumentFragment): string {
  let out = '';
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) out += child.textContent ?? '';
      else if ((child as Element).localName === 'br') out += '\n';
      else walk(child);
    }
  };
  walk(frag);
  return out;
}

/** The fragment a paste inserts: rich only when asked for and the clipboard has HTML. */
export function pasteFragment(doc: Document, data: ClipboardText, rich: boolean): DocumentFragment {
  if (rich && data.html.trim()) return richFragment(doc, data.html);
  if (!data.text && data.html.trim()) return plainFragment(doc, lines(richFragment(doc, data.html)));
  return plainFragment(doc, data.text);
}

/** Replace the selection in `root` with `frag`; returns a caret after the pasted text. */
export function pasteInto(root: Element, range: Range, frag: DocumentFragment): Range {
  const { start } = textOffsets(root, range);
  const length = (frag.textContent ?? '').length;
  range.deleteContents();
  range.insertNode(frag);
  normalizeInline(root);
  return rangeAt(root, start + length, start + length);
}
