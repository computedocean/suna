/**
 * Strip everything from untrusted deck HTML that can run code or turn into code on re-parse.
 * Framework-free. `deck-model.parseDeck` runs it on every parse; ops run it on inserted HTML.
 */

/**
 * Removed outright. `noscript`, `noembed`, `noframes` and `xmp` parse their content as raw text
 * in a scripting-enabled document, so markup hidden there goes live after a serialize and a
 * re-parse (mXSS). `template` is handled separately (see `sanitize`).
 */
export const BLOCKED_TAGS =
  'script, iframe, frame, frameset, object, embed, applet, base, meta[http-equiv], noscript, noembed, noframes, xmp';

const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background']);

/** True for `javascript:`, `vbscript:` and `data:text/html` URLs, ignoring whitespace and control chars. */
export function isScriptUrl(value: string): boolean {
  const v = value.replace(/[\u0000- ]/g, '').toLowerCase();
  return v.startsWith('javascript:') || v.startsWith('vbscript:') || v.startsWith('data:text/html');
}

/**
 * Remove script-like elements, `<base>`, `meta[http-equiv]`, every `on*` attribute, SVG
 * animations that rewrite an href, and script URLs. Removes every `<template>` (its content is a
 * separate fragment that `querySelectorAll` does not reach) except `template[data-comments]`,
 * whose content is reduced to its plain text.
 */
export function sanitize(root: Document | DocumentFragment | Element): void {
  for (const el of [...root.querySelectorAll(BLOCKED_TAGS)]) el.remove();
  for (const el of [...root.querySelectorAll('template')]) {
    if (!el.hasAttribute('data-comments')) {
      el.remove();
      continue;
    }
    const content = (el as HTMLTemplateElement).content;
    const text = content.textContent ?? '';
    while (content.firstChild) content.removeChild(content.firstChild);
    content.appendChild(el.ownerDocument.createTextNode(text));
  }
  const all = [...root.querySelectorAll('*')];
  if (root.nodeType === 1) all.unshift(root as Element);
  for (const el of all) {
    const tag = el.localName.toLowerCase();
    if ((tag === 'animate' || tag === 'set') && /href$/i.test(el.getAttribute('attributeName') ?? '')) {
      el.remove();
      continue;
    }
    for (const name of [...el.attributes].map((a) => a.name)) {
      const lower = name.toLowerCase();
      if (lower.startsWith('on')) el.removeAttribute(name);
      else if (URL_ATTRS.has(lower) && isScriptUrl(el.getAttribute(name) ?? '')) el.removeAttribute(name);
    }
  }
}

/** Elements plus attributes outside template contents: the things `sanitize` removes, counted. */
function weight(doc: Document): number {
  let n = 0;
  for (const el of doc.querySelectorAll('*')) n += 1 + el.attributes.length;
  return n;
}

/**
 * True when `sanitize` would remove anything from this HTML: a `<script>`, an `on*` attribute, a
 * script URL, and also an `<iframe>`, `<object>`, `<embed>`, `<noscript>`, a `<template>` that is
 * not the comments one, or an SVG animation of an href. A deck with any of them loses them on its
 * first save. Runs `sanitize` on the parsed copy and compares what is left.
 */
export function hasActiveContent(html: string): boolean {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const before = weight(doc);
  sanitize(doc);
  return weight(doc) !== before;
}
