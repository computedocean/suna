/**
 * In-place text editing on the stage. The deck runs in an `<iframe sandbox="allow-same-origin">`
 * without scripts; the editor drives it from outside: it sets `contenteditable` on the element,
 * listens to the frame's document, and reads the typed HTML back. No React here: the toolbar
 * (`deck-text-toolbar.tsx`) reads `state()` and calls the commands.
 *
 * Saving: typing is flushed to the deck after a short pause as one coalesced history step per
 * element (`text:<id>`, saver kind `typing`); a toolbar command is its own step (`structural`).
 * Esc, a click outside, or leaving the element commits: one `setElementHtml` apply, with the
 * shrink-to-fit font size written as an inline style. While editing, the stage keeps the
 * element's slide as it is (`syncStage` with `keepId`), so the caret and the typed text stay.
 */
import {
  elementKind,
  replaceElement,
  setElementAttrs,
  setElementClass,
  setElementHtml,
  setElementStyle,
  type DeckOpResult,
  type ElementBox,
} from './deck-model';
import { appendTableRow, cellAt, cellOf, nextCell, tableShape } from './deck-insert';
import { pasteFragment, pasteInto } from './deck-paste';
import { measureBox, stageElement, stageSlide } from './deck-stage-dom';
import { forgetStageSlide, syncStage } from './deck-stage-sync';
import type { DeckStore } from './deck-store';
import {
  clearFormatting,
  convertList,
  fitElement,
  FIT_BASE_ATTR,
  FIT_SIZE_ATTR,
  unfitElement,
  inlineState,
  insertLineBreak,
  joinListItem,
  listKind,
  liveInnerHtml,
  overflows,
  rangeAt,
  rangeAtVisible,
  setColor,
  setLink,
  splitListItem,
  visibleOffsets,
  toggleInline,
  withCaret,
  type InlineFormat,
  type ListKind,
  type TextOffsets,
  type TextState,
} from './deck-text-edit';
import { relativizeTree } from './deck-urls';

export type HAlign = 'left' | 'center' | 'right' | 'justify';
export type VAlign = 'top' | 'middle' | 'bottom';

export interface TextToolState {
  id: string;
  editing: boolean;
  inline: TextState;
  /** The `<name>` of the element's `ts-<name>` class, or null. */
  textStyle: string | null;
  align: HAlign;
  valign: VAlign;
  list: ListKind | null;
  fit: boolean;
}

export interface TextStylePreview {
  name: string;
  family: string;
  size: number;
  style: Partial<CSSStyleDeclaration>;
}

export interface ThemeColor {
  /** The custom property, `--accent`. */
  name: string;
  /** What a swatch shows: the computed color. */
  display: string;
}

export interface TextSessionOptions {
  store: DeckStore;
  frame: () => HTMLIFrameElement | null;
  base: () => string;
  /** Repaint the selection overlay (the element's box moved or grew). */
  repaint: () => void;
  /** Esc: the stage takes the keyboard back. */
  focusStage: () => void;
  /** ⌘K while editing: the toolbar opens its link field. */
  openLink: () => void;
  /** ⌘S while editing: the editor saves now (after the typing reaches the deck). */
  onSave?: () => void;
  /** ⌥F10 while editing: the keyboard moves to the text toolbar. */
  focusToolbar?: () => void;
}

/** Typing reaches the deck after this pause (or this long into a run of typing). */
const FLUSH_MS = 400;
const FLUSH_MAX_MS = 1500;
const EDITING_ATTR = 'data-kx-editing';
const EDITING_CSS_ID = 'kx-text-edit';
const EDITING_CSS = `[${EDITING_ATTR}]{outline:none!important;cursor:text;-webkit-user-select:text;user-select:text}[${EDITING_ATTR}] ::selection,[${EDITING_ATTR}]::selection{background:rgba(59,91,253,.28)}[${EDITING_ATTR}] [contenteditable]{outline:none}[${EDITING_ATTR}] [contenteditable]:focus{box-shadow:inset 0 0 0 2px rgba(59,91,253,.55)}`;

const isTable = (el: Element) => el.localName.toLowerCase() === 'table';

/** The cells a table edit makes editable (its own, not those of a nested table). */
function editableCells(table: Element): HTMLElement[] {
  return [...table.querySelectorAll<HTMLElement>('td, th')].filter((c) => c.closest('table') === table);
}

/** The table cell holding `node`, inside `table`. */
function cellHolding(table: Element, node: Node | null): HTMLElement | null {
  const el = node ? (node.nodeType === 1 ? (node as Element) : node.parentElement) : null;
  const cell = el?.closest<HTMLElement>('td, th') ?? null;
  return cell && cell.closest('table') === table ? cell : null;
}
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

function caretAtPoint(doc: Document, x: number, y: number): Range | null {
  const d = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(x, y);
    if (!p) return null;
    const r = doc.createRange();
    r.setStart(p.offsetNode, p.offset);
    r.collapse(true);
    return r;
  }
  return d.caretRangeFromPoint?.(x, y) ?? null;
}

export class TextSession {
  private opts: TextSessionOptions;
  /** The element being edited, or null. */
  private id: string | null = null;
  private el: HTMLElement | null = null;
  private doc: Document | null = null;
  private composing = false;
  private commitAfterComposition = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firstPending = 0;
  private saved: TextOffsets | null = null;
  /** ⇧⌘V: paste plain text (⌘V keeps the safe inline formatting). */
  private plainPaste = false;
  /** The HTML of the deck this session last wrote; other changes come from elsewhere. */
  private ownHtml: string | null = null;
  private listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;
  private notifyRaf = 0;

  constructor(opts: TextSessionOptions) {
    this.opts = opts;
    this.unsubscribe = opts.store.subscribe((s, prev) => {
      if (s.editingId !== prev.editingId) {
        // Another element (or none) took the edit: an open composition is committed as it
        // stands, so the old element is not left editable under the new one.
        if (this.id && s.editingId !== this.id) this.finish({ keepFocus: true, force: true });
        if (s.editingId && s.editingId !== this.id) this.start(s.editingId);
      } else if (this.id && s.html !== prev.html && s.html !== this.ownHtml) {
        // An undo, a redo or an outside write while editing. The element gone, or changed by it:
        // editing stops without a commit, so the live text never overwrites that change silently.
        const now = s.deck.element(this.id);
        if (!now || now.outerHTML !== prev.deck.element(this.id)?.outerHTML) this.detach();
      }
      if (
        s.selection.elements !== prev.selection.elements ||
        s.html !== prev.html ||
        s.currentSlideId !== prev.currentSlideId
      )
        this.notify();
    });
  }

  dispose(): void {
    if (this.id) this.finish({ keepFocus: true, force: true });
    this.unsubscribe?.();
    cancelAnimationFrame(this.notifyRaf);
    document.removeEventListener('pointerdown', this.onOutside, true);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify = () => {
    if (this.notifyRaf) return;
    this.notifyRaf = requestAnimationFrame(() => {
      this.notifyRaf = 0;
      for (const fn of this.listeners) fn();
    });
  };

  // ── Targets ──────────────────────────────────────────────────────────────

  get editingId(): string | null {
    return this.id;
  }

  private stageDoc(): Document | null {
    return this.opts.frame()?.contentDocument ?? null;
  }

  /** The selected text element's live node: the one being edited, else the single selection. */
  target(): { id: string; el: HTMLElement; doc: Document } | null {
    if (this.id && this.el?.isConnected && this.doc) return { id: this.id, el: this.el, doc: this.doc };
    const s = this.opts.store.getState();
    if (!s.editable || s.selection.elements.length !== 1) return null;
    const id = s.selection.elements[0];
    const model = s.deck.element(id);
    if (!model || elementKind(model) !== 'text') return null;
    const doc = this.stageDoc();
    const slide = doc ? stageSlide(doc, s.currentSlideId) : null;
    const el = slide ? stageElement(slide, id) : null;
    return el && doc ? { id, el, doc } : null;
  }

  /** The range the commands act on: the selection in the element, else all of its text. */
  private range(el: HTMLElement, doc: Document): Range {
    if (this.id) {
      const sel = doc.getSelection();
      if (sel?.rangeCount) {
        const r = sel.getRangeAt(0);
        if (el.contains(r.commonAncestorContainer)) return r;
      }
      if (this.saved) return rangeAtVisible(el, this.saved.start, this.saved.end);
      const end = (el.textContent ?? '').length;
      return rangeAt(el, end, end);
    }
    return rangeAt(el, 0, (el.textContent ?? '').length);
  }

  private select(range: Range): void {
    if (!this.id || !this.doc || !this.el) return;
    const sel = this.doc.getSelection();
    if (!sel) return;
    sel.removeAllRanges();
    sel.addRange(range);
    this.saved = visibleOffsets(this.el, range);
  }

  // ── Start and finish ─────────────────────────────────────────────────────

  private start(id: string): void {
    const doc = this.stageDoc();
    const s = this.opts.store.getState();
    let slide = doc ? stageSlide(doc, s.currentSlideId) : null;
    let el = slide ? stageElement(slide, id) : null;
    if (doc && !el && s.deck.element(id)) {
      // Just inserted: the stage has not drawn it yet. Write the slide from the deck now.
      syncStage(doc, s.deck, s.slideHtml, this.opts.base());
      slide = stageSlide(doc, s.currentSlideId);
      el = slide ? stageElement(slide, id) : null;
    }
    if (!doc || !el) {
      s.stopTextEdit();
      return;
    }
    this.id = id;
    this.doc = doc;
    this.saved = null;
    this.ownHtml = s.html;
    this.listen(doc);
    document.addEventListener('pointerdown', this.onOutside, true);
    this.attach(el, s.editCaret);
  }

  /** Make `el` the editable element and put the caret in it. */
  private attach(
    el: HTMLElement,
    caret: 'end' | 'all' | { x: number; y: number } | TextOffsets,
  ): void {
    const doc = el.ownerDocument;
    if (!doc.getElementById(EDITING_CSS_ID)) {
      const style = doc.createElement('style');
      style.id = EDITING_CSS_ID;
      style.textContent = EDITING_CSS;
      doc.head.appendChild(style);
    }
    this.el = el;
    el.setAttribute(EDITING_ATTR, '');
    // A table is edited cell by cell: each cell is its own editable box, so typing never
    // breaks the table's rows and columns.
    if (isTable(el)) for (const cell of editableCells(el)) cell.setAttribute('contenteditable', 'true');
    else el.setAttribute('contenteditable', 'true');
    el.focus({ preventScroll: true });
    let range: Range | null = null;
    if (caret === 'all') {
      range = rangeAt(el, 0, (el.textContent ?? '').length);
    } else if (caret !== 'end' && 'x' in caret) {
      const r = caretAtPoint(doc, caret.x, caret.y);
      if (r && el.contains(r.startContainer)) range = r;
    } else if (caret !== 'end') {
      const len = (el.textContent ?? '').length;
      range = rangeAtVisible(el, Math.min(caret.start, len), Math.min(caret.end, len));
    }
    if (!range && isTable(el)) {
      // A table opens in its first cell.
      const first = cellAt(el, { row: 0, col: 0 });
      if (first) range = this.cellRange(first, false);
    }
    if (!range) {
      const len = (el.textContent ?? '').length;
      range = rangeAt(el, len, len);
    }
    if (isTable(el)) cellHolding(el, range.startContainer)?.focus({ preventScroll: true });
    this.select(range);
    if (el.getAttribute('data-fit') === 'shrink') fitElement(el);
    this.opts.repaint();
    this.notify();
  }

  /** Leave editing: commit the text (one apply), clean the live node, stop listening. */
  finish({ keepFocus = false, force = false }: { keepFocus?: boolean; force?: boolean } = {}): void {
    if (!this.id) return;
    if (this.composing && !force) {
      this.commitAfterComposition = true;
      return;
    }
    this.composing = false;
    this.commitAfterComposition = false;
    const id = this.id;
    this.commit();
    this.detach();
    if (this.opts.store.getState().editingId === id) this.opts.store.getState().stopTextEdit();
    if (!keepFocus) this.opts.focusStage();
  }

  /** Stop editing without writing anything. */
  private detach(): void {
    this.clearTimer();
    const el = this.el;
    if (el) {
      el.removeAttribute('contenteditable');
      el.removeAttribute(EDITING_ATTR);
      if (isTable(el)) for (const cell of editableCells(el)) cell.removeAttribute('contenteditable');
      (el.ownerDocument.activeElement as HTMLElement | null)?.blur?.();
      el.blur();
    }
    if (this.doc) {
      this.doc.getSelection()?.removeAllRanges();
      this.unlisten(this.doc);
    }
    document.removeEventListener('pointerdown', this.onOutside, true);
    const wasId = this.id;
    this.id = null;
    this.el = null;
    this.doc = null;
    this.composing = false;
    this.commitAfterComposition = false;
    if (wasId && this.opts.store.getState().editingId === wasId)
      this.opts.store.getState().stopTextEdit();
    this.opts.repaint();
    this.notify();
  }

  // ── Writing to the deck ──────────────────────────────────────────────────

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.firstPending = 0;
  }

  /** Apply op results one after another as one history step. */
  private applyOps(steps: ((src: string) => DeckOpResult)[], coalesce?: string): void {
    const store = this.opts.store;
    let html = store.getState().html;
    const slides = new Set<string>();
    for (const step of steps) {
      const r = step(html);
      if (!r.slides.length) continue;
      html = r.html;
      for (const s of r.slides) slides.add(s);
    }
    if (!slides.size) return;
    this.ownHtml = html;
    store.getState().apply({ html, slides: [...slides] }, { select: null, coalesce });
    this.ownHtml = store.getState().html;
  }

  /** The text, and with `withFit` the shrink-to-fit size, of the live element as op steps. */
  private textSteps(id: string, el: HTMLElement, withFit: boolean) {
    const inner = liveInnerHtml(el, this.opts.base());
    const steps = [(src: string) => setElementHtml(src, id, inner)];
    if (withFit) steps.push(...this.fitSteps(id, el));
    return steps;
  }

  private fitSteps(id: string, el: HTMLElement) {
    if (el.getAttribute('data-fit') !== 'shrink') return [];
    fitElement(el);
    return this.fitWrite(id, el);
  }

  /** The live element's font size and fit marks, written to the deck. */
  private fitWrite(id: string, el: HTMLElement) {
    const size = el.style.getPropertyValue('font-size') || null;
    const attrs = {
      [FIT_SIZE_ATTR]: el.getAttribute(FIT_SIZE_ATTR),
      [FIT_BASE_ATTR]: el.getAttribute(FIT_BASE_ATTR),
    };
    return [
      (src: string) => setElementStyle(src, id, { 'font-size': size }),
      (src: string) => setElementAttrs(src, id, attrs),
    ];
  }

  /** Pending typing reaches the deck now: one coalesced step per element. */
  private flushTyping(): void {
    this.clearTimer();
    if (!this.id || !this.el || this.composing) return;
    this.applyOps(this.textSteps(this.id, this.el, false), `text:${this.id}`);
  }

  private commit(): void {
    this.clearTimer();
    if (!this.id || !this.el) return;
    this.applyOps(this.textSteps(this.id, this.el, true), `text:${this.id}`);
  }

  /** The live text changed (typing, a paste, a format): fit, repaint, save. */
  private changed(kind: 'typing' | 'structural'): void {
    const el = this.el;
    if (!el) return;
    if (el.getAttribute('data-fit') === 'shrink') fitElement(el);
    this.opts.repaint();
    this.notify();
    if (kind === 'structural') {
      this.clearTimer();
      if (this.id) this.applyOps(this.textSteps(this.id, el, false));
      return;
    }
    if (this.composing) return;
    const now = Date.now();
    if (!this.firstPending) this.firstPending = now;
    if (this.timer) clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(FLUSH_MS, this.firstPending + FLUSH_MAX_MS - now));
    this.timer = setTimeout(() => this.flushTyping(), wait);
  }

  // ── Frame events ─────────────────────────────────────────────────────────

  private listen(doc: Document) {
    doc.addEventListener('keydown', this.onKeyDown, true);
    doc.addEventListener('beforeinput', this.onBeforeInput, true);
    doc.addEventListener('input', this.onInput, true);
    doc.addEventListener('paste', this.onPaste, true);
    doc.addEventListener('drop', this.onDrop, true);
    doc.addEventListener('dragover', this.onDrop, true);
    doc.addEventListener('compositionstart', this.onCompositionStart, true);
    doc.addEventListener('compositionend', this.onCompositionEnd, true);
    doc.addEventListener('selectionchange', this.onSelectionChange);
  }

  private unlisten(doc: Document) {
    doc.removeEventListener('keydown', this.onKeyDown, true);
    doc.removeEventListener('beforeinput', this.onBeforeInput, true);
    doc.removeEventListener('input', this.onInput, true);
    doc.removeEventListener('paste', this.onPaste, true);
    doc.removeEventListener('drop', this.onDrop, true);
    doc.removeEventListener('dragover', this.onDrop, true);
    doc.removeEventListener('compositionstart', this.onCompositionStart, true);
    doc.removeEventListener('compositionend', this.onCompositionEnd, true);
    doc.removeEventListener('selectionchange', this.onSelectionChange);
  }

  /** A press anywhere in the app outside the text tools commits. */
  private onOutside = (e: PointerEvent) => {
    const target = e.target as Element | null;
    if (target?.closest?.('[data-deck-text-ui]')) return;
    this.finish({ keepFocus: true });
  };

  private onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    this.plainPaste = mod && e.shiftKey && e.code === 'KeyV';
    if (e.key === 'Escape') {
      stop();
      this.finish();
      return;
    }
    if (e.key === 'Tab') {
      stop();
      if (!e.altKey && !(e.metaKey || e.ctrlKey)) this.tabCell(e.shiftKey);
      return;
    }
    if (e.altKey && e.key === 'F10') {
      stop();
      this.flushTyping();
      this.opts.focusToolbar?.();
      return;
    }
    if (!mod || e.altKey) return;
    // The frame's browser defaults (Save page, Print, Open file) never run while editing.
    if (e.code === 'KeyS' && !e.shiftKey) {
      stop();
      this.flushTyping();
      this.opts.onSave?.();
      return;
    }
    if (e.code === 'KeyP' || e.code === 'KeyO') return stop();
    const store = this.opts.store.getState();
    const plain = !e.shiftKey;
    const formats: Record<string, InlineFormat> = { KeyB: 'b', KeyI: 'i', KeyU: 'u' };
    if (plain && formats[e.code]) {
      stop();
      this.format(formats[e.code]);
    } else if (plain && e.code === 'KeyK') {
      stop();
      this.opts.openLink();
    } else if (e.code === 'KeyZ') {
      stop();
      this.history(e.shiftKey ? 'redo' : 'undo');
    } else if (plain && e.code === 'KeyY') {
      stop();
      this.history('redo');
    } else if (e.code === 'Equal') {
      stop();
      store.zoomIn();
    } else if (e.code === 'Minus') {
      stop();
      store.zoomOut();
    } else if (e.code === 'Digit0') {
      stop();
      store.setZoom('fit');
    }
  };

  private onBeforeInput = (e: InputEvent) => {
    const el = this.el;
    const doc = this.doc;
    if (!el || !doc) return;
    const type = e.inputType;
    if (type === 'insertParagraph' || type === 'insertLineBreak') {
      e.preventDefault();
      const range = this.range(el, doc);
      const next =
        type === 'insertParagraph' && listKind(el)
          ? splitListItem(el, range)
          : insertLineBreak(el, range);
      this.select(next);
      this.changed('typing');
      return;
    }
    if (type === 'deleteContentBackward' && listKind(el)) {
      const next = joinListItem(el, this.range(el, doc));
      if (next) {
        e.preventDefault();
        this.select(next);
        this.changed('typing');
      }
      return;
    }
    if (
      type.startsWith('format') ||
      type === 'historyUndo' ||
      type === 'historyRedo' ||
      type === 'insertFromDrop' ||
      type === 'deleteByDrag'
    )
      e.preventDefault();
  };

  private onInput = (e: Event) => {
    if ((e as InputEvent).isComposing) {
      this.opts.repaint();
      return;
    }
    this.changed('typing');
  };

  private onPaste = (e: ClipboardEvent) => {
    const el = this.el;
    const doc = this.doc;
    if (!el || !doc) return;
    e.preventDefault();
    const data = {
      text: e.clipboardData?.getData('text/plain') ?? '',
      html: e.clipboardData?.getData('text/html') ?? '',
    };
    const frag = pasteFragment(doc, data, !this.plainPaste);
    this.plainPaste = false;
    // A paste is its own undo step: the typing before it is saved first, apart from it.
    this.flushTyping();
    this.select(pasteInto(el, this.range(el, doc), frag));
    this.changed('structural');
  };

  private onDrop = (e: Event) => {
    e.preventDefault();
  };

  private onCompositionStart = () => {
    this.composing = true;
    this.clearTimer();
  };

  private onCompositionEnd = () => {
    this.composing = false;
    if (this.commitAfterComposition) {
      this.commitAfterComposition = false;
      this.finish({ keepFocus: true });
      return;
    }
    this.changed('typing');
  };

  private onSelectionChange = () => {
    const el = this.el;
    const sel = this.doc?.getSelection();
    if (el && sel?.rangeCount) {
      const r = sel.getRangeAt(0);
      if (el.contains(r.commonAncestorContainer)) this.saved = visibleOffsets(el, r);
    }
    this.notify();
  };

  /** ⌘Z / ⇧⌘Z while editing: the typing so far is one step; then the deck's undo, editing on. */
  private history(dir: 'undo' | 'redo'): void {
    const id = this.id;
    if (!id) return;
    this.flushTyping();
    const store = this.opts.store;
    const before = store.getState().html;
    if (dir === 'undo') store.getState().undo();
    else store.getState().redo();
    const s = store.getState();
    if (s.html === before) return;
    this.ownHtml = s.html;
    const doc = this.stageDoc();
    if (!doc || !s.deck.element(id)) {
      this.detach();
      return;
    }
    // Write the slide from the deck, then edit the new node.
    const caret = this.saved;
    // The live slide holds the typed text: an undo back to the HTML it was written from must
    // still write it again.
    const live = this.el?.closest('section.slide');
    if (live) forgetStageSlide(live);
    syncStage(doc, s.deck, s.slideHtml, this.opts.base());
    const slide = stageSlide(doc, s.currentSlideId);
    const el = slide ? stageElement(slide, id) : null;
    if (!el) {
      this.detach();
      return;
    }
    this.attach(el, caret ?? 'end');
  }

  // ── Tables ────────────────────────────────────────────────────────────────

  /** A range over a cell's text: all of it, or a caret at its end. */
  private cellRange(cell: Element, all: boolean): Range {
    const doc = cell.ownerDocument;
    const r = doc.createRange();
    r.selectNodeContents(cell);
    if (!all) r.collapse(false);
    return r;
  }

  /** Tab / ⇧Tab in a table: the next or previous cell, its text selected. Tab after the last cell adds a row. */
  private tabCell(back: boolean): void {
    const el = this.el;
    const doc = this.doc;
    if (!el || !doc || !isTable(el)) return;
    const sel = doc.getSelection();
    const from = cellHolding(el, sel?.anchorNode ?? null);
    const at = from ? cellOf(from) : null;
    const step = at ? nextCell(tableShape(el), at, back) : { row: 0, col: 0 };
    if (step === null) return;
    let target: Element | null;
    let added = false;
    if (step === 'add-row') {
      this.flushTyping();
      const row = appendTableRow(el);
      for (const cell of row.children) cell.setAttribute('contenteditable', 'true');
      target = row.firstElementChild;
      added = true;
    } else target = cellAt(el, step);
    if (!target) return;
    (target as HTMLElement).focus({ preventScroll: true });
    this.select(this.cellRange(target, true));
    if (added && this.id) {
      // The new row grew the table's box: the deck gets the row and the height in one step.
      const id = this.id;
      const height = el.style.getPropertyValue('height') || null;
      this.opts.repaint();
      this.notify();
      this.applyOps([...this.textSteps(id, el, false), (src: string) => setElementStyle(src, id, { height })]);
    } else {
      this.opts.repaint();
      this.notify();
    }
  }

  // ── Commands (the toolbar and the keys) ──────────────────────────────────

  /** Run a range command on the target, then save: typing-free, one step. */
  private edit(fn: (el: HTMLElement, range: Range) => Range): void {
    const t = this.target();
    if (!t) return;
    if (this.id) this.flushTyping();
    const next = fn(t.el, this.range(t.el, t.doc));
    if (this.id) {
      this.select(next);
      this.changed('structural');
      return;
    }
    this.applyOps([...this.textSteps(t.id, t.el, false), ...this.fitSteps(t.id, t.el)]);
  }

  format(f: InlineFormat): void {
    this.edit((el, r) => withCaret(el, r, (root, range) => toggleInline(root, range, f)));
  }

  setColor(color: string | null): void {
    this.edit((el, r) => withCaret(el, r, (root, range) => setColor(root, range, color)));
  }

  setLink(href: string | null): void {
    this.edit((el, r) => setLink(el, r, href));
  }

  clearFormatting(): void {
    this.edit((el, r) => clearFormatting(el, r));
  }

  /** Change the element itself (class, style, attributes) live and in the deck: one step. */
  private editElement(
    live: (el: HTMLElement) => void,
    steps: (id: string) => ((src: string) => DeckOpResult)[],
  ): void {
    const t = this.target();
    if (!t) return;
    if (this.id) this.flushTyping();
    live(t.el);
    const all = steps(t.id);
    const fit = this.fitSteps(t.id, t.el);
    this.applyOps([...all, ...fit]);
    this.opts.repaint();
    this.notify();
  }

  setTextStyle(name: string | null): void {
    const t = this.target();
    if (!t) return;
    const old = [...t.el.classList].filter((c) => c.startsWith('ts-'));
    const add = name ? [`ts-${name}`] : [];
    this.editElement(
      (el) => {
        for (const c of old) el.classList.remove(c);
        for (const c of add) el.classList.add(c);
      },
      (id) => [(src) => setElementClass(src, id, add, old.filter((c) => !add.includes(c)))],
    );
  }

  setAlign(align: HAlign): void {
    this.editElement(
      (el) => el.style.setProperty('text-align', align),
      (id) => [(src) => setElementStyle(src, id, { 'text-align': align })],
    );
  }

  setVAlign(valign: VAlign): void {
    const value = valign === 'middle' ? 'center' : valign === 'bottom' ? 'end' : null;
    this.editElement(
      (el) => (value ? el.style.setProperty('align-content', value) : el.style.removeProperty('align-content')),
      (id) => [(src) => setElementStyle(src, id, { 'align-content': value })],
    );
  }

  setFit(on: boolean): void {
    this.editElement(
      (el) => {
        if (on) el.setAttribute('data-fit', 'shrink');
        else {
          el.removeAttribute('data-fit');
          unfitElement(el);
        }
      },
      (id) => [
        (src) => setElementAttrs(src, id, { 'data-fit': on ? 'shrink' : null }),
        ...(on ? [] : this.fitWrite(id, this.target()!.el)),
      ],
    );
  }

  setList(kind: ListKind | null): void {
    const t = this.target();
    if (!t || listKind(t.el) === kind) return;
    if (this.id) this.flushTyping();
    const caret = this.id ? this.saved : null;
    const next = convertList(t.el, kind) as HTMLElement;
    const outer = next.cloneNode(true) as HTMLElement;
    outer.removeAttribute('contenteditable');
    outer.removeAttribute(EDITING_ATTR);
    if (outer.getAttribute('data-fit') === 'shrink') unfitElement(outer);
    if (!outer.getAttribute('style')) outer.removeAttribute('style');
    relativizeTree(outer, this.opts.base());
    outer.innerHTML = liveInnerHtml(outer, '');
    const html = outer.outerHTML;
    if (this.id) {
      this.el = next;
      next.focus({ preventScroll: true });
      if (caret) this.select(rangeAtVisible(next, caret.start, caret.end));
    }
    this.applyOps([(src) => replaceElement(src, t.id, html), ...this.fitSteps(t.id, next)]);
    this.opts.repaint();
    this.notify();
  }

  /** A menu or popover closed: the keyboard goes back to the text, or to the stage. */
  refocus(): void {
    if (!this.id || !this.el || !this.doc) {
      // After the popup's own close: focus it holds now would be dropped with it.
      setTimeout(() => {
        if (!this.id) this.opts.focusStage();
      }, 0);
      return;
    }
    this.el.focus({ preventScroll: true });
    if (this.saved) this.select(rangeAtVisible(this.el, this.saved.start, this.saved.end));
  }

  ask(): void {
    const t = this.target();
    const s = this.opts.store.getState();
    if (t) s.requestAsk({ slideId: s.currentSlideId, elementIds: [t.id] });
  }

  // ── Reading ──────────────────────────────────────────────────────────────

  state(): TextToolState | null {
    const t = this.target();
    // A table being edited takes the text keys (⌘B, ⌘I, ⌘U) but not the text toolbar.
    if (!t || isTable(t.el)) return null;
    const view = t.doc.defaultView;
    const cs = view?.getComputedStyle(t.el);
    const ta = cs?.textAlign ?? 'left';
    const align: HAlign =
      ta === 'center' ? 'center' : ta === 'right' || ta === 'end' ? 'right' : ta === 'justify' ? 'justify' : 'left';
    const ac = cs?.alignContent ?? '';
    const valign: VAlign = ac === 'center' ? 'middle' : ac === 'end' || ac === 'flex-end' ? 'bottom' : 'top';
    const style = [...t.el.classList].find((c) => c.startsWith('ts-'));
    return {
      id: t.id,
      editing: this.id === t.id,
      inline: inlineState(t.el, this.range(t.el, t.doc)),
      textStyle: style ? style.slice(3) : null,
      align,
      valign,
      list: listKind(t.el),
      fit: t.el.getAttribute('data-fit') === 'shrink',
    };
  }

  /** The target's box in slide px (unrotated bounds) and the caret line, for the toolbar. */
  anchor(): { box: ElementBox; caret: { top: number; bottom: number } | null } | null {
    const t = this.target();
    const s = this.opts.store.getState();
    const slide = t ? stageSlide(t.doc, s.currentSlideId) : null;
    if (!t || !slide) return null;
    const box = measureBox(t.el, slide);
    let caret: { top: number; bottom: number } | null = null;
    if (this.id) {
      const sel = t.doc.getSelection();
      if (sel?.rangeCount) {
        const rects = sel.getRangeAt(0).getClientRects();
        const r = rects[0] ?? sel.getRangeAt(0).getBoundingClientRect();
        const sr = slide.getBoundingClientRect();
        if (r && (r.height || r.width)) caret = { top: r.top - sr.top, bottom: r.bottom - sr.top };
      }
    }
    return { box, caret };
  }

  /** The deck's text styles, each with the type it renders in (read from the stage). */
  textStyles(names: string[]): TextStylePreview[] {
    const t = this.target();
    const doc = t?.doc ?? this.stageDoc();
    return readTextStyles(doc, this.opts.store.getState().currentSlideId, names);
  }

  /** The theme's color custom properties with the color each one shows. */
  themeColors(vars: Record<string, string>): ThemeColor[] {
    return readThemeColors(this.stageDoc(), vars);
  }

  /** True when the selected text element's content is larger than its box. */
  overflowing(): boolean {
    const t = this.target();
    return !!t && overflows(t.el);
  }
}

/** The deck's text styles, each with the type it renders in, read from a stage document. */
export function readTextStyles(doc: Document | null, slideId: string | null, names: string[]): TextStylePreview[] {
  const slide = doc ? stageSlide(doc, slideId) : null;
  const view = doc?.defaultView;
  if (!doc || !slide || !view) return names.map((name) => ({ name, family: '', size: 0, style: {} }));
  const probe = doc.createElement('p');
  probe.style.cssText = 'position:absolute;visibility:hidden;left:0;top:0;margin:0';
  probe.textContent = 'Aa';
  slide.appendChild(probe);
  const out = names.map((name) => {
    probe.className = `ts-${name}`;
    const cs = view.getComputedStyle(probe);
    return {
      name,
      family: cs.fontFamily.split(',')[0].replace(/["']/g, '').trim(),
      size: Math.round(parseFloat(cs.fontSize) || 0),
      style: {
        fontFamily: cs.fontFamily,
        fontWeight: cs.fontWeight,
        fontStyle: cs.fontStyle,
        letterSpacing: cs.letterSpacing === 'normal' ? 'normal' : `${(parseFloat(cs.letterSpacing) || 0) / (parseFloat(cs.fontSize) || 1)}em`,
        textTransform: cs.textTransform,
      },
    };
  });
  probe.remove();
  return out;
}

/** The theme's color custom properties with the color each one shows, read from a stage document. */
export function readThemeColors(doc: Document | null, vars: Record<string, string>): ThemeColor[] {
  const view = doc?.defaultView;
  if (!doc || !view) return [];
  const probe = doc.createElement('span');
  doc.body.appendChild(probe);
  const out: ThemeColor[] = [];
  for (const [name, value] of Object.entries(vars)) {
    if (/font|size|radius|space|gap|shadow/i.test(name)) continue;
    if (typeof CSS !== 'undefined' && !CSS.supports('color', value)) continue;
    probe.style.color = '';
    probe.style.color = `var(${name})`;
    const display = view.getComputedStyle(probe).color;
    if (display) out.push({ name, display });
  }
  probe.remove();
  return out;
}
