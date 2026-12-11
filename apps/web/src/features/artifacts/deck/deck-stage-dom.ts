/**
 * Reading and patching slide elements in the stage document (the sandboxed iframe). The stage
 * draws the slide at 1:1 at its top left, so the frame's client coordinates are slide pixels.
 * No React. Never writes the deck: live previews patch inline styles that the next `syncStage`
 * replaces, or that `restoreStyle` puts back.
 */
import { boxCenter, rotatePoint, rotationOfMatrix } from './deck-geometry';
import type { ElementBox, StylePatch } from './deck-model';

const escapeAttr = (value: string) => value.replace(/["\\]/g, '\\$&');

export function stageSlide(doc: Document, slideId: string | null): HTMLElement | null {
  if (!slideId) return null;
  return doc.querySelector<HTMLElement>(
    `body > section.slide[data-slide="${escapeAttr(slideId)}"]`,
  );
}

const isNotes = (el: Element) => el.localName === 'aside' && el.classList.contains('notes');

/** A selectable element of `slide`: it has a `data-el`, is not the slide and not in the notes. */
export function isSelectable(el: Element, slide: Element): boolean {
  if (el === slide || !el.hasAttribute('data-el') || !slide.contains(el)) return false;
  for (let p: Element | null = el; p && p !== slide; p = p.parentElement)
    if (isNotes(p)) return false;
  return true;
}

export function stageElement(slide: Element, id: string): HTMLElement | null {
  const el = slide.querySelector<HTMLElement>(`[data-el="${escapeAttr(id)}"]`);
  return el && isSelectable(el, slide) ? el : null;
}

/** The nearest selectable ancestor's id (the parent level), or null at the top level. */
export function parentElId(el: Element, slide: Element): string | null {
  for (let p = el.parentElement; p && p !== slide; p = p.parentElement) {
    if (isSelectable(p, slide)) return p.getAttribute('data-el');
  }
  return null;
}

/** The `data-el` chain under a slide point, deepest first. Unknown content (no `data-el`) is skipped. */
export function hitChain(doc: Document, slide: Element, x: number, y: number): string[] {
  for (const hit of doc.elementsFromPoint(x, y)) {
    if (!slide.contains(hit) || hit === slide) continue;
    const chain: string[] = [];
    for (let p: Element | null = hit; p && p !== slide; p = p.parentElement) {
      if (isNotes(p)) {
        chain.length = 0;
        break;
      }
      if (p.hasAttribute('data-el')) chain.push(p.getAttribute('data-el')!);
    }
    if (chain.length) return chain;
  }
  return [];
}

/** The selectable elements at the top level of a slide (no selectable ancestor), in order. */
export function topLevelElements(slide: Element): HTMLElement[] {
  return [...slide.querySelectorAll<HTMLElement>('[data-el]')].filter(
    (el) => isSelectable(el, slide) && parentElId(el, slide) === null,
  );
}

/** Selectable siblings of a level (`parent` null: the top level), in document order. */
export function levelElements(slide: Element, parent: string | null): HTMLElement[] {
  return [...slide.querySelectorAll<HTMLElement>('[data-el]')].filter(
    (el) => isSelectable(el, slide) && parentElId(el, slide) === parent,
  );
}

function ownRotation(el: Element): number {
  const view = el.ownerDocument.defaultView;
  if (!view) return 0;
  return rotationOfMatrix(view.getComputedStyle(el).transform);
}

/** The rotation on screen: the element's own and every ancestor's below the slide. */
function totalRotation(el: Element, slide: Element): number {
  let deg = 0;
  for (let p: Element | null = el; p && p !== slide; p = p.parentElement) deg += ownRotation(p);
  return deg;
}

/** An element's box in slide pixels: its untransformed size about its on-screen center. */
export function measureBox(el: Element, slide: Element): ElementBox {
  const r = el.getBoundingClientRect();
  const s = slide.getBoundingClientRect();
  if (el === slide) return { x: 0, y: 0, w: r.width, h: r.height, rotate: 0 };
  const rotate = totalRotation(el, slide);
  const html = el as HTMLElement;
  let w = typeof html.offsetWidth === 'number' ? html.offsetWidth : el.clientWidth;
  let h = typeof html.offsetHeight === 'number' ? html.offsetHeight : el.clientHeight;
  // Unrotated: the fractional layout size (offsetWidth/Height round to whole px, so a placed
  // box would be off by up to half a pixel).
  if ((!w && !h) || !rotate) {
    w = r.width;
    h = r.height;
  }
  const cx = r.left - s.left + r.width / 2;
  const cy = r.top - s.top + r.height / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h, rotate };
}

/** The element an absolute box is relative to: the nearest positioned or transformed ancestor. */
export function containingBlock(el: Element, slide: Element): Element {
  const view = el.ownerDocument.defaultView;
  for (let p = el.parentElement; p && p !== slide; p = p.parentElement) {
    const cs = view?.getComputedStyle(p);
    if (!cs) break;
    if (cs.position !== 'static' || cs.transform !== 'none') return p;
  }
  return slide;
}

/** A containing block: its slide box and its border widths (the padding box is the origin). */
export interface Frame {
  box: ElementBox;
  inset: { x: number; y: number };
}

export function frameOf(cb: Element, slide: Element): Frame {
  return { box: measureBox(cb, slide), inset: { x: cb.clientLeft, y: cb.clientTop } };
}

/** A slide box in the coordinates `setBox` writes for an element in `frame`. */
export function toLocal(box: ElementBox, frame: Frame): ElementBox {
  const c = rotatePoint(boxCenter(box), boxCenter(frame.box), -frame.box.rotate);
  return {
    x: c.x - frame.box.x - frame.inset.x - box.w / 2,
    y: c.y - frame.box.y - frame.inset.y - box.h / 2,
    w: box.w,
    h: box.h,
    rotate: box.rotate - frame.box.rotate,
  };
}

/** True when moving the element must first take it out of the flow. */
export function needsDetach(el: Element): boolean {
  const pos = el.ownerDocument.defaultView?.getComputedStyle(el).position;
  return pos !== 'absolute' && pos !== 'fixed';
}

/** The inline style a detach adds, so the absolute box is the measured box. */
export function detachStyle(el: Element): StylePatch {
  const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
  const patch: StylePatch = { margin: '0' };
  if (cs && cs.boxSizing !== 'border-box') {
    const sum = [
      'paddingLeft',
      'paddingRight',
      'borderLeftWidth',
      'borderRightWidth',
      'paddingTop',
      'paddingBottom',
      'borderTopWidth',
      'borderBottomWidth',
    ]
      .map((k) => parseFloat(cs[k as keyof CSSStyleDeclaration] as string) || 0)
      .reduce((a, b) => a + b, 0);
    if (sum > 0) patch['box-sizing'] = 'border-box';
  }
  return patch;
}

/**
 * A layout or style cap (`max-width`, `max-height`) would clamp the box a person drags out:
 * the handles move and the element stays. A placed element drops the cap.
 */
export function unclampStyle(el: Element): StylePatch {
  const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
  const patch: StylePatch = {};
  if (cs && cs.maxWidth && cs.maxWidth !== 'none') patch['max-width'] = 'none';
  if (cs && cs.maxHeight && cs.maxHeight !== 'none') patch['max-height'] = 'none';
  return patch;
}

/** The margin an absolute element keeps (its left/top are offset by it). */
export function marginOf(el: Element): { x: number; y: number } {
  const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
  return { x: parseFloat(cs?.marginLeft ?? '0') || 0, y: parseFloat(cs?.marginTop ?? '0') || 0 };
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Write a box (and extra style) into the element's inline style, as `setBox` would. */
export function previewBox(el: HTMLElement, box: ElementBox, extra?: StylePatch): void {
  const st = el.style;
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v) st.setProperty(k, v);
    else st.removeProperty(k);
  }
  for (const k of ['inset', 'right', 'bottom']) st.removeProperty(k);
  st.setProperty('position', 'absolute');
  st.setProperty('left', `${round2(box.x)}px`);
  st.setProperty('top', `${round2(box.y)}px`);
  st.setProperty('width', `${round2(box.w)}px`);
  st.setProperty('height', `${round2(box.h)}px`);
  if (box.rotate) st.setProperty('transform', `rotate(${round2(box.rotate)}deg)`);
  else st.removeProperty('transform');
}

/** Put back an inline style exactly as it was (`null`: there was none). */
export function restoreStyle(el: Element, style: string | null): void {
  if (style === null) el.removeAttribute('style');
  else el.setAttribute('style', style);
}
