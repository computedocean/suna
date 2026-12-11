/**
 * Rich text edits inside one slide text element, on a live `Document` and a `Range`. Framework
 * free. Every command works on whole text nodes: it splits the text at the selection, wraps or
 * unwraps those nodes, normalizes the element (`normalizeInline`) and returns the selection again
 * as a fresh `Range` over the same characters. `document.execCommand` is never used: its markup
 * differs between browsers and it cannot keep a deck's own tags apart from ours.
 *
 * Inline formatting written here: `<b>`, `<i>`, `<u>`, `<s>`, `<a href>` and
 * `<span style="color:…">`. Line breaks are `<br>`; list items are `<li>` of a `ul`/`ol` element.
 */
import { isScriptUrl, parseDecls } from './deck-model';
import { relativizeTree } from './deck-urls';

export type InlineFormat = 'b' | 'i' | 'u' | 's';
export type ListKind = 'ul' | 'ol';

export interface TextState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  /** The `href` of the link around every selected character, else null. */
  link: string | null;
  /** The inline color every selected character has, else null. */
  color: string | null;
}

export interface TextOffsets {
  start: number;
  end: number;
}

const FORMAT_TAGS: Record<InlineFormat, readonly string[]> = {
  b: ['b', 'strong'],
  i: ['i', 'em'],
  u: ['u'],
  s: ['s', 'strike', 'del'],
};
/** Tags that wrap text inline: a selection may climb through them. */
const INLINE = new Set([
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'del',
  'span',
  'a',
  'font',
  'sub',
  'sup',
  'small',
  'mark',
  'code',
]);
/** Tags `clearFormatting` removes (links stay). */
const CLEARABLE = ['b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'span', 'font', 'mark', 'sub', 'sup', 'small'];
/** Text directly inside these is layout whitespace, never content. */
const NO_TEXT = new Set(['ul', 'ol', 'table', 'thead', 'tbody', 'tr']);

// ---------------------------------------------------------------------------
// Text nodes and offsets

function texts(root: Node): Text[] {
  const out: Text[] = [];
  const walk = (node: Node) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) out.push(c as Text);
      else if (c.nodeType === 1) walk(c);
    }
  };
  walk(root);
  return out;
}

const isContent = (t: Text) => !NO_TEXT.has(t.parentElement?.localName ?? '');

/** Characters of text before the boundary point (`container`, `offset`) inside `root`. */
function boundary(root: Element, container: Node, offset: number): number {
  let count = 0;
  if (container.nodeType === 3) {
    for (const t of texts(root)) {
      if (t === container) return count + offset;
      count += t.data.length;
    }
    return count;
  }
  const ref = container.childNodes[offset] ?? null;
  for (const t of texts(root)) {
    const before = ref
      ? !!(ref.compareDocumentPosition(t) & 2) && !ref.contains(t)
      : container.contains(t) || !!(container.compareDocumentPosition(t) & 2);
    if (!before) break;
    count += t.data.length;
  }
  return count;
}

/** The selection as character offsets inside `root`. */
export function textOffsets(root: Element, range: Range): TextOffsets {
  const start = boundary(root, range.startContainer, range.startOffset);
  const end = range.collapsed ? start : boundary(root, range.endContainer, range.endOffset);
  return { start, end: Math.max(start, end) };
}

/** A point `k` characters in: `forward` prefers the start of the next node at a seam. */
function pointAt(root: Element, k: number, forward: boolean): [Node, number] {
  const all = texts(root);
  let acc = 0;
  for (let i = 0; i < all.length; i++) {
    const len = all[i].data.length;
    const last = i === all.length - 1;
    if (forward ? k < acc + len || (last && k <= acc + len) : k <= acc + len && len > 0)
      return [all[i], Math.max(0, k - acc)];
    acc += len;
  }
  const tail = all.at(-1);
  return tail ? [tail, tail.data.length] : [root, root.childNodes.length];
}

/** A range over characters `start`…`end` of `root`. */
export function rangeAt(root: Element, start: number, end: number): Range {
  const range = root.ownerDocument!.createRange();
  const collapsed = start === end;
  const [sn, so] = pointAt(root, start, !collapsed);
  range.setStart(sn, so);
  if (collapsed) range.collapse(true);
  else {
    const [en, eo] = pointAt(root, end, false);
    range.setEnd(en, eo);
  }
  return range;
}

/** Split text at `start`/`end` and return the content text nodes fully inside them. */
function splitSelected(root: Element, { start, end }: TextOffsets): Text[] {
  const out: Text[] = [];
  let acc = 0;
  for (const t of texts(root)) {
    const len = t.data.length;
    const a = acc;
    acc += len;
    if (!len || a + len <= start || a >= end) continue;
    let node = t;
    if (start > a) node = node.splitText(start - a);
    if (end < a + len) node.splitText(end - Math.max(a, start));
    if (isContent(node)) out.push(node);
  }
  return out;
}

/** The text node a caret sits in (or next to). */
function caretText(root: Element, k: number): Text | null {
  const [node] = pointAt(root, k, false);
  if (node.nodeType === 3) return node as Text;
  return texts(root)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Tree helpers

const hasContent = (node: Node) =>
  !!(node.textContent ?? '').length ||
  (node.nodeType === 1 || node.nodeType === 11
    ? !!(node as Element).querySelector?.('br,img,svg,video,picture')
    : false);

function ancestorsUnder(node: Node, root: Element): Element[] {
  const out: Element[] = [];
  for (let p = node.parentElement; p && p !== root; p = p.parentElement) out.push(p);
  return out;
}

function unwrap(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  el.remove();
}

/**
 * Move `node` out of `ancestor` at the same place: the content before and after it stays in
 * shallow copies of `ancestor`; returns `ancestor`, which now holds only the path to `node`.
 */
function isolate(node: Node, ancestor: Element): Element {
  const doc = ancestor.ownerDocument!;
  const before = doc.createRange();
  before.setStart(ancestor, 0);
  before.setEndBefore(node);
  const head = before.extractContents();
  if (hasContent(head)) {
    const shell = ancestor.cloneNode(false) as Element;
    shell.append(head);
    ancestor.before(shell);
  }
  const after = doc.createRange();
  after.setStartAfter(node);
  after.setEnd(ancestor, ancestor.childNodes.length);
  const tail = after.extractContents();
  if (hasContent(tail)) {
    const shell = ancestor.cloneNode(false) as Element;
    shell.append(tail);
    ancestor.after(shell);
  }
  return ancestor;
}

/** Remove every ancestor of `node` below `root` that `match` accepts; `keep` may edit it instead. */
function strip(
  node: Node,
  root: Element,
  match: (el: Element) => boolean,
  keep?: (el: Element) => boolean,
): void {
  for (;;) {
    const hit = ancestorsUnder(node, root)
      .reverse()
      .find((el) => match(el));
    if (!hit) return;
    const middle = isolate(node, hit);
    if (keep?.(middle)) {
      // `keep` changed the element so it no longer matches: it stays.
      if (match(middle)) unwrap(middle);
    } else unwrap(middle);
  }
}

/**
 * The units to wrap: each selected text node, climbed up through inline parents whose whole text
 * is selected, so `<i>x</i>` fully selected is wrapped as one.
 */
function units(root: Element, nodes: Text[]): Node[] {
  const set = new Set<Node>(nodes);
  const covered = (el: Element) => texts(el).every((t) => !t.data.length || set.has(t));
  const out: Node[] = [];
  for (const t of nodes) {
    let unit: Node = t;
    let p = unit.parentElement;
    while (p && p !== root && INLINE.has(p.localName) && covered(p)) {
      unit = p;
      p = p.parentElement;
    }
    if (!out.some((u) => u === unit || u.contains(unit))) {
      for (let i = out.length - 1; i >= 0; i--) if (unit.contains(out[i])) out.splice(i, 1);
      out.push(unit);
    }
  }
  return out;
}

function wrap(node: Node, el: Element): void {
  node.parentNode!.insertBefore(el, node);
  el.append(node);
}

const matcher = (tags: readonly string[]) => (el: Element) => tags.includes(el.localName);

function styleColor(el: Element): string | null {
  if (el.localName === 'font' && el.getAttribute('color')) return el.getAttribute('color');
  const style = el.getAttribute('style');
  if (!style) return null;
  return parseDecls(style).get('color') ?? null;
}

function setStyleDecl(el: Element, key: string, value: string | null): void {
  const decls = parseDecls(el.getAttribute('style') ?? '');
  if (value === null) decls.delete(key);
  else decls.set(key, value);
  if (decls.size) el.setAttribute('style', [...decls].map(([k, v]) => `${k}:${v}`).join(';'));
  else el.removeAttribute('style');
}

// ---------------------------------------------------------------------------
// Commands

function run(root: Element, range: Range, fn: (nodes: Text[], offs: TextOffsets) => void): Range {
  const offs = textOffsets(root, range);
  if (offs.start === offs.end) return rangeAt(root, offs.start, offs.end);
  fn(splitSelected(root, offs), offs);
  normalizeInline(root);
  return rangeAt(root, offs.start, offs.end);
}

/** The formatting every selected character has (a caret reads the text it sits in). */
export function inlineState(root: Element, range: Range): TextState {
  const offs = textOffsets(root, range);
  let nodes: Text[];
  if (offs.start === offs.end) {
    const t = caretText(root, offs.start);
    nodes = t ? [t] : [];
  } else {
    // Read without splitting: the nodes that overlap the selection.
    nodes = [];
    let acc = 0;
    for (const t of texts(root)) {
      const len = t.data.length;
      if (len && acc < offs.end && acc + len > offs.start && isContent(t)) nodes.push(t);
      acc += len;
    }
  }
  const has = (f: InlineFormat) =>
    nodes.length > 0 && nodes.every((t) => ancestorsUnder(t, root).some(matcher(FORMAT_TAGS[f])));
  const common = (read: (t: Text) => string | null) => {
    const values = new Set(nodes.map(read));
    return values.size === 1 ? [...values][0] : null;
  };
  return {
    bold: has('b'),
    italic: has('i'),
    underline: has('u'),
    strike: has('s'),
    link: common((t) => ancestorsUnder(t, root).find((el) => el.localName === 'a')?.getAttribute('href') ?? null),
    color: common((t) => {
      for (const el of ancestorsUnder(t, root)) {
        const c = styleColor(el);
        if (c) return c;
      }
      return null;
    }),
  };
}

/** Bold, italic, underline or strikethrough: off when every selected character has it, else on. */
export function toggleInline(root: Element, range: Range, format: InlineFormat): Range {
  const on = !inlineState(root, range)[
    ({ b: 'bold', i: 'italic', u: 'underline', s: 'strike' } as const)[format]
  ];
  const match = matcher(FORMAT_TAGS[format]);
  return run(root, range, (nodes) => {
    if (!on) {
      for (const t of nodes) strip(t, root, match);
      return;
    }
    const todo = nodes.filter((t) => !ancestorsUnder(t, root).some(match));
    for (const unit of units(root, todo)) wrap(unit, root.ownerDocument!.createElement(format));
  });
}

/** `javascript:` and other script URLs are refused; a bare domain gets `https://`. */
export function safeHref(value: string): string | null {
  const v = value.trim();
  if (!v || isScriptUrl(v)) return null;
  if (/^(https?:|mailto:|tel:)/i.test(v)) return v;
  // Protocol-relative: the deck opens from a file or a share link, so it is made https.
  if (/^\/\/[\w-]/.test(v)) return `https:${v}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return null;
  if (/^[\w-]+(\.[\w-]+)+([/?#:]|$)/.test(v)) return `https://${v}`;
  return v;
}

/** Link the selection to `href`, or remove the link (null). A caret edits or inserts a link. */
export function setLink(root: Element, range: Range, href: string | null): Range {
  const url = href === null ? null : safeHref(href);
  if (href !== null && url === null) return range;
  const isLink = (el: Element) => el.localName === 'a';
  const offs = textOffsets(root, range);
  const doc = root.ownerDocument!;
  if (offs.start === offs.end) {
    const t = caretText(root, offs.start);
    const a = t ? ancestorsUnder(t, root).find(isLink) : undefined;
    if (a) {
      if (url === null) unwrap(a);
      else a.setAttribute('href', url);
      normalizeInline(root);
      return rangeAt(root, offs.start, offs.end);
    }
    if (url === null) return range;
    const link = doc.createElement('a');
    link.setAttribute('href', url);
    link.textContent = url;
    range.insertNode(link);
    normalizeInline(root);
    const after = offs.start + url.length;
    return rangeAt(root, after, after);
  }
  return run(root, range, (nodes) => {
    for (const t of nodes) strip(t, root, isLink);
    if (url === null) return;
    for (const unit of units(root, nodes)) {
      const a = doc.createElement('a');
      a.setAttribute('href', url);
      wrap(unit, a);
    }
  });
}

const COLOR_FN = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(\s*[\d\s.,%/+a-z-]*\)$/i;

/** A color value safe to write into `style="color:…"`. */
export function isSafeColor(value: string): boolean {
  const v = value.trim();
  if (!v || /[;{}<>"'\\]/.test(v)) return false;
  return (
    /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) ||
    /^var\(--[\w-]+\)$/.test(v) ||
    (COLOR_FN.test(v) && !/url|expression/i.test(v)) ||
    /^[a-z]+$/i.test(v)
  );
}

/** Color the selection, or remove its inline color (null). */
export function setColor(root: Element, range: Range, color: string | null): Range {
  if (color !== null && !isSafeColor(color)) return range;
  const doc = root.ownerDocument!;
  return run(root, range, (nodes) => {
    for (const t of nodes)
      strip(
        t,
        root,
        (el) => !!styleColor(el),
        (el) => {
          if (el.localName === 'font') return false;
          setStyleDecl(el, 'color', null);
          // A span left with nothing on it goes; one with other styles or a class stays.
          return el.attributes.length > 0;
        },
      );
    if (color === null) return;
    for (const unit of units(root, nodes)) {
      const span = doc.createElement('span');
      span.setAttribute('style', `color:${color.trim()}`);
      wrap(unit, span);
    }
  });
}

/** Remove bold, italic, underline, strikethrough, color and spans from the selection. Links stay. */
export function clearFormatting(root: Element, range: Range): Range {
  return run(root, range, (nodes) => {
    for (const t of nodes) strip(t, root, matcher(CLEARABLE));
  });
}

/** Marks the caret for a format that applies to the text typed next; never saved. */
export const CARET_MARK = '\u200B';

/**
 * Run a format command at a caret: a zero-width mark is inserted at the caret and formatted, and
 * the caret goes after it, so the next typed text takes the format. A selection is passed through.
 */
export function withCaret(
  root: Element,
  range: Range,
  fn: (root: Element, range: Range) => Range,
): Range {
  if (!range.collapsed) return fn(root, range);
  const { start } = textOffsets(root, range);
  range.insertNode(root.ownerDocument!.createTextNode(CARET_MARK));
  fn(root, rangeAt(root, start, start + 1));
  // The mark is the only text at its place: find its node, not a neighbour joined by normalize.
  const all = texts(root);
  let acc = 0;
  for (const t of all) {
    if (acc <= start && start < acc + t.data.length && t.data[start - acc] === CARET_MARK) {
      const caret = root.ownerDocument!.createRange();
      caret.setStart(t, start - acc + 1);
      caret.collapse(true);
      return caret;
    }
    acc += t.data.length;
  }
  return rangeAt(root, start + 1, start + 1);
}

const marksBefore = (text: string, raw: number) => text.slice(0, raw).split(CARET_MARK).length - 1;

/**
 * `textOffsets` without the caret marks: offsets that stay right once the mark is gone (the
 * saved HTML, a slide written again after an undo).
 */
export function visibleOffsets(root: Element, range: Range): TextOffsets {
  const text = texts(root)
    .map((t) => t.data)
    .join('');
  const { start, end } = textOffsets(root, range);
  return { start: start - marksBefore(text, start), end: end - marksBefore(text, end) };
}

/** The raw offset of visible offset `k`: after any caret marks that sit there. */
function rawOffset(text: string, k: number): number {
  let seen = 0;
  let i = 0;
  for (; i < text.length; i++) {
    if (text[i] === CARET_MARK) continue;
    if (seen === k) break;
    seen++;
  }
  return i;
}

/** `rangeAt` for visible offsets: a caret at a mark goes after it, into the marked format. */
export function rangeAtVisible(root: Element, start: number, end: number): Range {
  const text = texts(root)
    .map((t) => t.data)
    .join('');
  const s = rawOffset(text, start);
  if (start === end && s > 0 && text[s - 1] === CARET_MARK) {
    const [node, offset] = pointAt(root, s, false);
    const range = root.ownerDocument!.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    return range;
  }
  return rangeAt(root, s, start === end ? s : rawOffset(text, end));
}

/** The block a caret line belongs to: its list item, else the element. */
function blockOf(node: Node, root: Element): Element {
  for (let p: Node | null = node; p && p !== root; p = p.parentNode)
    if (p.nodeType === 1 && (p as Element).localName === 'li') return p as Element;
  return root;
}

/** True when nothing with content follows `node` inside `block`. */
function lastInBlock(node: Node, block: Element): boolean {
  for (let n: Node | null = node; n && n !== block; n = n.parentNode)
    for (let s = n.nextSibling; s; s = s.nextSibling) if (hasContent(s)) return false;
  return true;
}

/** `Node.DOCUMENT_POSITION_FOLLOWING`. */
const FOLLOWING = 4;

/**
 * A space that now starts a line is not drawn, and the browser drops it when text is typed
 * before it ("line2review"): it becomes a no-break space, which stays.
 */
function keepLeadingSpace(texts: Text[]): void {
  const first = texts.find((t) => t.data.length);
  if (first && /^[ \t\n]/.test(first.data)) first.data = `\u00a0${first.data.slice(1)}`;
}

/** Enter in a paragraph (and ⇧Enter anywhere): a `<br>`, and a placeholder one at a line's end. */
export function insertLineBreak(root: Element, range: Range): Range {
  const doc = root.ownerDocument!;
  range.deleteContents();
  const br = doc.createElement('br');
  range.insertNode(br);
  if (lastInBlock(br, blockOf(br, root))) br.after(doc.createElement('br'));
  else {
    const block = blockOf(br, root);
    keepLeadingSpace(texts(block).filter((t) => br.compareDocumentPosition(t) & FOLLOWING));
  }
  const next = doc.createRange();
  next.setStartAfter(br);
  next.collapse(true);
  return next;
}

/** Enter in a list item: split it in two at the caret. An empty item stays as it is. */
export function splitListItem(root: Element, range: Range): Range {
  const li = blockOf(range.startContainer, root);
  if (li === root) return insertLineBreak(root, range);
  const doc = root.ownerDocument!;
  range.deleteContents();
  if (!hasContent(li)) return range;
  const tail = doc.createRange();
  tail.setStart(range.startContainer, range.startOffset);
  tail.setEnd(li, li.childNodes.length);
  const frag = tail.extractContents();
  const item = li.cloneNode(false) as Element;
  item.append(frag);
  li.after(item);
  for (const part of [li, item]) {
    normalizeInline(part);
    if (!hasContent(part)) part.replaceChildren(doc.createElement('br'));
  }
  keepLeadingSpace(texts(item));
  const next = doc.createRange();
  const first = texts(item).find((t) => t.data.length) ?? null;
  if (first) next.setStart(first, 0);
  else next.setStart(item, 0);
  next.collapse(true);
  return next;
}

/**
 * Backspace at the start of a list item: join it to the item before (the first item stays).
 * Null when the caret is not at an item's start; the browser's own delete runs then.
 */
export function joinListItem(root: Element, range: Range): Range | null {
  if (!range.collapsed) return null;
  const li = blockOf(range.startContainer, root);
  if (li === root || textOffsets(li, range).start !== 0) return null;
  const prev = li.previousElementSibling;
  if (!prev || prev.localName !== 'li') return range;
  const at = textOffsets(root, range).start;
  const textOf = (el: Element) => (el.textContent ?? '').replaceAll(CARET_MARK, '');
  if (!textOf(prev)) prev.replaceChildren();
  else dropPlaceholder(prev);
  if (textOf(li) || li.querySelector('img')) prev.append(...li.childNodes);
  li.remove();
  normalizeInline(prev);
  if (!hasContent(prev)) prev.append(root.ownerDocument!.createElement('br'));
  return rangeAt(root, at, at);
}

export function listKind(el: Element): ListKind | null {
  return el.localName === 'ul' || el.localName === 'ol' ? el.localName : null;
}

/** Replace `el` with an element named `tag` that has its attributes; returns the new element. */
function retag(el: Element, tag: string): Element {
  const next = el.ownerDocument!.createElement(tag);
  for (const a of el.attributes) next.setAttribute(a.name, a.value);
  el.replaceWith(next);
  return next;
}

/**
 * A bulleted (`ul`) or numbered (`ol`) list, or a paragraph (null). Lines split at `<br>` become
 * items; items become lines. Keeps every attribute. Returns the element now in the document.
 */
export function convertList(el: Element, kind: ListKind | null): Element {
  const current = listKind(el);
  if (current === kind) return el;
  const doc = el.ownerDocument!;
  if (current && kind) {
    const next = retag(el, kind);
    next.append(...el.childNodes);
    return next;
  }
  if (kind) {
    const lines: Node[][] = [[]];
    for (const c of [...el.childNodes]) {
      if (c.nodeType === 1 && (c as Element).localName === 'br') lines.push([]);
      else lines.at(-1)!.push(c);
    }
    const next = retag(el, kind);
    for (const line of lines) {
      const li = doc.createElement('li');
      li.append(...line);
      if (hasContent(li)) next.append(li);
    }
    if (!next.children.length) next.append(Object.assign(doc.createElement('li'), { innerHTML: '<br>' }));
    return next;
  }
  const next = retag(el, 'p');
  const items = [...el.children].filter((c) => c.localName === 'li');
  items.forEach((li, i) => {
    if (i) next.append(doc.createElement('br'));
    const kids = [...li.childNodes];
    // A placeholder `<br>` alone in an item is an empty line, not a break.
    if (kids.length === 1 && kids[0].nodeType === 1 && (kids[0] as Element).localName === 'br') return;
    next.append(...kids);
  });
  return next;
}

// ---------------------------------------------------------------------------
// Normalize and read back

const TWIN: Record<string, string> = { strong: 'b', em: 'i', strike: 's', del: 's' };
/** Tags removed when empty, besides a span that carries nothing but style. */
const EMPTY_GOES = new Set(['b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'font', 'a', 'mark']);

const attrKey = (el: Element) =>
  [...el.attributes]
    .map((a) => `${a.name}=${a.value}`)
    .sort()
    .join('\u0000');
const twinKey = (el: Element) => `${TWIN[el.localName] ?? el.localName}|${attrKey(el)}`;

/**
 * Tidy inline markup: drop empty formatting tags and bare spans, unwrap a tag nested in its twin
 * (`<b>` in `<b>`), merge equal neighbours (`<b>a</b><b>b</b>`), join adjacent text.
 */
export function normalizeInline(root: Element): void {
  const tidy = (el: Element) => {
    for (const c of [...el.children]) tidy(c);
    if (el === root) return;
    const tag = el.localName;
    if (!INLINE.has(tag)) return;
    const bareSpan = tag === 'span' && el.attributes.length === 0;
    const emptyGoes =
      EMPTY_GOES.has(tag) ||
      (tag === 'span' && ![...el.attributes].some((a) => a.name !== 'style'));
    if (emptyGoes && !hasContent(el)) {
      el.remove();
      return;
    }
    if (bareSpan) {
      unwrap(el);
      return;
    }
    const key = twinKey(el);
    if (ancestorsUnder(el, root).some((a) => INLINE.has(a.localName) && twinKey(a) === key)) unwrap(el);
  };
  const merge = (el: Element) => {
    let c = el.firstChild;
    while (c) {
      const next = c.nextSibling;
      if (
        next &&
        c.nodeType === 1 &&
        next.nodeType === 1 &&
        INLINE.has((c as Element).localName) &&
        (c as Element).localName === (next as Element).localName &&
        attrKey(c as Element) === attrKey(next as Element)
      ) {
        (c as Element).append(...next.childNodes);
        next.remove();
        continue;
      }
      if (c.nodeType === 1) merge(c as Element);
      c = next;
    }
  };
  // Empty text nodes (a removed caret mark) would keep equal neighbours apart.
  root.normalize();
  tidy(root);
  merge(root);
  root.normalize();
}

/** Drop the last `<br>` of a block when it only holds the caret's line open. */
function dropPlaceholder(block: Element): void {
  let last = block.lastChild;
  while (last && last.nodeType === 3 && !(last as Text).data.length) last = last.previousSibling;
  if (!last || last.nodeType !== 1 || (last as Element).localName !== 'br') return;
  let prev = last.previousSibling;
  while (prev && prev.nodeType === 3 && !(prev as Text).data.length) prev = prev.previousSibling;
  if (prev && !(prev.nodeType === 1 && (prev as Element).localName === 'br')) last.remove();
}

/**
 * The inner HTML to save for a live (stage) text element: stage URLs relative again, markup
 * normalized, placeholder breaks dropped. The live element is not changed.
 */
export function liveInnerHtml(el: Element, base: string): string {
  const copy = el.cloneNode(true) as Element;
  relativizeTree(copy, base);
  for (const n of copy.querySelectorAll('[contenteditable]')) n.removeAttribute('contenteditable');
  for (const t of texts(copy)) if (t.data.includes(CARET_MARK)) t.data = t.data.split(CARET_MARK).join('');
  normalizeInline(copy);
  dropPlaceholder(copy);
  for (const li of copy.querySelectorAll('li')) dropPlaceholder(li);
  return copy.innerHTML;
}

// ---------------------------------------------------------------------------
// Shrink to fit

export const FIT_MIN = 12;
export const FIT_STEP = 2;

/**
 * Shrink text to fit: the largest font size on the 2px grid down from `natural` at which `fits`
 * holds; 12px when none does. Null when the text fits at its natural size. `fits` is monotonic
 * (a smaller size fits at least as well), so the grid is searched by halves.
 */
export function fitFontSize(
  natural: number,
  fits: (size: number) => boolean,
  min = FIT_MIN,
  step = FIT_STEP,
): number | null {
  const start = Math.round(natural);
  if (fits(start)) return null;
  // Grid sizes start - step·i for i in [1, n]; the n-th is the last one above `min`.
  const n = Math.max(0, Math.ceil((start - min) / step) - 1);
  let lo = 1;
  let hi = n;
  let best: number | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(start - step * mid)) {
      best = start - step * mid;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return best ?? min;
}

/** True when the element's content is larger than its box. */
export function overflows(el: Element): boolean {
  const h = el as HTMLElement;
  // Glyphs taller than a tight line height (a display title at 1.05) reach a few pixels past
  // the box; a line that does not fit reaches a whole line past it.
  const font = parseFloat(h.ownerDocument.defaultView?.getComputedStyle(h).fontSize ?? '') || 0;
  const slack = Math.max(1, font / 4);
  return h.scrollHeight > h.clientHeight + slack || h.scrollWidth > h.clientWidth + slack;
}

/** The font size shrink to fit wrote, and the author's own inline size it replaced. */
export const FIT_SIZE_ATTR = 'data-fit-size';
export const FIT_BASE_ATTR = 'data-fit-base';

/** The author's inline font size: kept aside while a fitted size is written. */
function fitBase(el: HTMLElement): string | null {
  const kept = el.getAttribute(FIT_BASE_ATTR);
  if (kept) return kept;
  if (el.hasAttribute(FIT_SIZE_ATTR)) return null;
  return el.style.getPropertyValue('font-size') || null;
}

/** Undo shrink to fit on a live element: the author's size back, the marks removed. */
export function unfitElement(el: HTMLElement): void {
  const base = fitBase(el);
  if (base) el.style.setProperty('font-size', base);
  else el.style.removeProperty('font-size');
  el.removeAttribute(FIT_SIZE_ATTR);
  el.removeAttribute(FIT_BASE_ATTR);
}

/**
 * Apply shrink to fit to a live element with `data-fit="shrink"`: from its natural size (the
 * author's inline size, else the style's), the largest 2px step that fits. A fitted size is
 * marked (`data-fit-size`, and `data-fit-base` keeps the author's size). Returns the size
 * written (null: natural size).
 */
export function fitElement(el: HTMLElement): number | null {
  const base = fitBase(el);
  unfitElement(el);
  const view = el.ownerDocument.defaultView;
  const natural = parseFloat(view?.getComputedStyle(el).fontSize ?? '') || 0;
  if (!natural) return null;
  const size = fitFontSize(natural, (s) => {
    el.style.setProperty('font-size', `${s}px`);
    return !overflows(el);
  });
  if (size === null) {
    unfitElement(el);
    if (base) el.style.setProperty('font-size', base);
    return null;
  }
  el.style.setProperty('font-size', `${size}px`);
  el.setAttribute(FIT_SIZE_ATTR, String(size));
  if (base) el.setAttribute(FIT_BASE_ATTR, base);
  return size;
}

/** Shrink every `data-fit="shrink"` element under `root` (the stage after a sync), but `except`. */
export function fitAll(root: ParentNode, except: Element | null = null): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-fit="shrink"]')) if (el !== except) fitElement(el);
}
