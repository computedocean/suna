/**
 * The deck editor's state: one zustand store per editor instance. Framework-free (vanilla
 * zustand, no React): the editor reads it through `useDeck` in `deck-context.tsx`.
 *
 * The deck HTML is the one source of truth. Every edit is a `deck-model` op result handed to
 * `apply`, which pushes the undo history, re-derives the parsed deck and calls `onChange` (the
 * editor's autosave). A reload from outside (an agent's write) goes through `loadExternal`: one
 * undoable step, no save.
 */
import { createStore, type StoreApi } from 'zustand/vanilla';

import type { EditKind } from '../doc-autosave';

import { createHistory, type DeckHistory } from './deck-history';
import { layoutById } from './deck-layouts';
import {
  addSlide as addSlideOp,
  deleteSlides as deleteSlidesOp,
  duplicateElements as duplicateElementsOp,
  duplicateSlide as duplicateSlideOp,
  groupElements as groupElementsOp,
  insertElement as insertElementOp,
  orderSlides as orderSlidesOp,
  parseDeck,
  pasteElements as pasteElementsOp,
  pasteSlides as pasteSlidesOp,
  removeElements as removeElementsOp,
  reorderElements as reorderElementsOp,
  serializeDeck,
  setBoxes as setBoxesOp,
  setNotes as setNotesOp,
  setSkip as setSkipOp,
  setThumbnail as setThumbnailOp,
  ungroupElements as ungroupElementsOp,
  type BoxEntry,
  type Deck,
  type DeckOpResult,
  type ReorderDirection,
  type ReorderStage,
  type SlideInfo,
} from './deck-model';
import { moveBlock, stepBlock } from './deck-selection';
import { clampZoom, zoomIn, zoomOut, type Zoom } from './deck-view';

export type DeckView = 'slide' | 'grid';

export const NOTES_MIN = 80;
export const NOTES_MAX = 320;
export const NOTES_DEFAULT = 120;

/** What the parsed deck gives the views. Recomputed only when the HTML changes. */
export interface DeckDerived {
  deck: Deck;
  slides: SlideInfo[];
  /**
   * `outerHTML` of each slide by id, without its speaker notes (they never show on a slide):
   * the stage and a thumbnail redraw a slide only when this string changes, so typing notes
   * redraws nothing.
   */
  slideHtml: Record<string, string>;
  /** The text of every `<style>` in the head, `#deck-theme` included, in order. */
  headCss: string;
  /** `href` of every `<link rel=stylesheet>` in the head (web fonts). */
  fontLinks: string[];
}

export interface DeckState extends DeckDerived {
  html: string;
  editable: boolean;
  currentSlideId: string | null;
  selection: { slides: string[]; elements: string[] };
  view: DeckView;
  railOpen: boolean;
  notesOpen: boolean;
  notesHeight: number;
  zoom: Zoom;
  /** The fit scale the stage measured; ⌘+ and ⌘− step from the scale on screen. */
  fitScale: number;
  canUndo: boolean;
  canRedo: boolean;
  /** Bumped by `requestPresent`; present mode (a later task) watches it. */
  present: { count: number; withNotes: boolean };
  /** The New slide dialog, open with the slide to insert after (null: at the end). */
  layoutDialog: { afterId: string | null } | null;
  /** The element under the pointer on the stage (the hover outline), or null. */
  hoverId: string | null;
  /** The text element being edited in place, or null. */
  editingId: string | null;
  /** Where the caret goes when editing starts: a slide point (a double-click), or the end. */
  editCaret: EditCaret;
  /** A move, resize or rotate is in progress on the stage: undo and redo wait for it. */
  gesture: boolean;
  /** Bumped by `requestAsk`: the chat opens about these elements of this slide. */
  ask: AskTarget & { count: number };
  /** The Comment tool is on: the next click on the slide places a comment there. */
  commentMode: boolean;
  /** Bumped by `placeComment`: the comment composer opens at this slide point. */
  comment: { count: number; slideId: string | null; x: number; y: number };
  /** The properties panel is open beside the stage. */
  propertiesOpen: boolean;
  /** The panel's tab: the selection's properties, or the comment threads. */
  panelTab: PanelTab;
  /** Bumped by `openComment`: the Comments tab shows this thread. */
  commentFocus: { count: number; id: string | null };
  /** An Ask turn runs about these elements (none: the slide; slide null: the deck). */
  askRun: AskTarget | null;
  /** Bumped by `focusNotes`: the notes field takes the keyboard. */
  notesFocus: number;
}

/** Where the caret goes: a slide point (a double-click), the end, or all the text selected. */
export type EditCaret = { x: number; y: number } | 'end' | 'all';

export type PanelTab = 'properties' | 'comments';

export interface AskTarget {
  slideId: string | null;
  elementIds: string[];
}

export interface ApplyOptions {
  /** Edits with one key less than 800 ms apart are one undo step (typing in the notes). */
  coalesce?: string;
  /** The coalesce key joins its step after any pause (a scrub held still). */
  hold?: boolean;
  /** The slide to show after the edit. Default: the first slide the op created or touched. */
  select?: string | null;
}

export interface DeckActions {
  /** An op result: push history, update the deck and save. A no-op result changes nothing. */
  apply(result: DeckOpResult, options?: ApplyOptions): boolean;
  /**
   * The file changed outside the editor: show it as one undoable `external` step, no save.
   * `join`: writes with one key (one Ask turn) stay one step while nothing came between them.
   */
  loadExternal(html: string, options?: { join?: string }): void;
  /**
   * Rewrite the deck and every undo step with `fn`, adding no step (a refused file leaves the
   * deck and its history). Saves when the deck on screen changed, unless `save` is false: the
   * server already wrote the same change to the file (a rename's `<title>`).
   */
  scrubHistory(fn: (html: string) => string, options?: { save?: boolean }): void;
  undo(): void;
  redo(): void;
  goTo(id: string | null): void;
  step(delta: number): void;
  goToIndex(index: number): void;
  selectSlides(ids: string[]): void;
  setView(view: DeckView): void;
  setRailOpen(open: boolean): void;
  setNotesOpen(open: boolean): void;
  setNotesHeight(px: number): void;
  setZoom(zoom: Zoom): void;
  zoomIn(): void;
  zoomOut(): void;
  setFitScale(scale: number): void;
  /** Add a slide of `layout` after `afterId` (default: the current slide). */
  addSlide(layout?: string, afterId?: string | null): void;
  duplicateSlide(id?: string): void;
  /** Delete slides. Refused when it would leave the deck empty of slides. */
  deleteSlides(ids: string[]): boolean;
  setSkip(id: string, skip: boolean): void;
  /** Drop `ids` (kept in deck order) at `gap` of the current order: one undo step. */
  moveSlides(ids: string[], gap: number): void;
  /** Move `ids` one place up (-1) or down (1): one undo step. */
  stepSlides(ids: string[], delta: -1 | 1): void;
  /** Copies of `ids` after the last of them, selected: one undo step. */
  duplicateSlides(ids: string[]): void;
  skipSlides(ids: string[], skip: boolean): void;
  /** Mark the deck cover; null clears it. */
  setThumbnail(id: string | null): void;
  /** Insert copied slides after `afterId` (null: at the end) and select them. */
  pasteSlides(htmls: string[], afterId: string | null): void;
  openLayoutDialog(afterId: string | null): void;
  closeLayoutDialog(): void;
  setNotes(id: string, text: string): void;
  requestPresent(withNotes?: boolean): void;

  /** Select elements on the current slide (unknown ids are dropped). Clears the slide selection. */
  selectElements(ids: string[]): void;
  setHover(id: string | null): void;
  /** Mark a stage gesture as started or ended. */
  setGesture(active: boolean): void;
  /** Start editing a text element in place (and select it); the caret goes to `caret`. */
  startTextEdit(id: string, caret?: EditCaret): void;
  stopTextEdit(): void;
  /** "Ask Kortix about this": the chat reads `ask`. The selection stays. */
  requestAsk(target: AskTarget): void;
  /** Place elements at boxes: one undo step per `coalesce` key (a drag, a run of nudges). */
  setElementBoxes(entries: BoxEntry[], coalesce?: string): void;
  removeElements(ids: string[]): void;
  /** Copies after their sources (absolute copies shifted by `offset`), selected. */
  duplicateElements(ids: string[], offset?: number): void;
  /** Group siblings; `detach` first places in-flow elements at measured boxes (same step). */
  groupElements(ids: string[], detach?: BoxEntry[]): void;
  ungroupElements(ids: string[]): void;
  /** `stage`: what only the rendered stage can measure (class positions and z-indexes). */
  reorderElements(ids: string[], direction: ReorderDirection, stage?: ReorderStage): void;
  /** Paste copied elements on the current slide, selected. */
  pasteElements(htmls: string[], offset?: number): void;
  /** Apply an element op result and select `select` (default: the elements it created). */
  applyElements(result: DeckOpResult, select?: string[], coalesce?: string): boolean;
  /**
   * Add elements to the current slide (one undo step) and select them; `edit` starts editing
   * the first one with that caret. Returns the new ids (none on a read-only deck).
   */
  insertElements(html: string, options?: { edit?: EditCaret }): string[];
  setCommentMode(on: boolean): void;
  setPropertiesOpen(open: boolean): void;
  setPanelTab(tab: PanelTab): void;
  /** Open the panel on the Comments tab at this thread (on its slide). */
  openComment(id: string, slideId: string): void;
  setAskRun(target: AskTarget | null): void;
  /** Open the notes and put the keyboard in them. */
  focusNotes(): void;
  /** Place a comment at a slide point of the current slide; the Comment tool turns off. */
  placeComment(point: { x: number; y: number }): void;
}

export type DeckStore = StoreApi<DeckState & DeckActions>;

export interface DeckStoreOptions {
  html: string;
  editable?: boolean;
  /** The first slide to show (a deep link). Unknown ids fall back to the first slide. */
  slideId?: string | null;
  /**
   * The HTML changed by an edit (not by `loadExternal`): the editor saves it. `typing` is a
   * coalesced run (notes, nudges): it waits for quiet. Every other edit, undo and redo included,
   * is `structural` and saves at once.
   */
  onChange?: (html: string, kind: EditKind) => void;
  history?: DeckHistory;
  now?: () => number;
}

/** Parse and serialize once, so every id the editor shows is in the HTML it saves. */
export function normalizeDeck(html: string): string {
  return serializeDeck(parseDeck(html));
}

/** A slide's HTML as the stage and the thumbnails draw it: its `aside.notes` left out. */
export function slideMarkup(slide: Element): string {
  if (!slide.querySelector(':scope > aside.notes')) return slide.outerHTML;
  const copy = slide.cloneNode(true) as Element;
  for (const notes of copy.querySelectorAll(':scope > aside.notes')) notes.remove();
  return copy.outerHTML;
}

export function deriveDeck(html: string): DeckDerived {
  const deck = parseDeck(html);
  const slideHtml: Record<string, string> = {};
  for (const el of deck.slideElements()) {
    const id = el.getAttribute('data-slide');
    if (id) slideHtml[id] = slideMarkup(el);
  }
  const head = deck.doc.head;
  return {
    deck,
    slides: deck.slides(),
    slideHtml,
    headCss: [...head.querySelectorAll('style')].map((s) => s.textContent ?? '').join('\n'),
    fontLinks: [...head.querySelectorAll('link[rel~="stylesheet"][href]')].map((l) =>
      l.getAttribute('href')!,
    ),
  };
}

/** The slide to show once `slides` replaced the deck: the same one, else the one at its old place. */
function keepCurrent(prev: SlideInfo[], next: SlideInfo[], current: string | null): string | null {
  if (current && next.some((s) => s.id === current)) return current;
  const at = prev.findIndex((s) => s.id === current);
  if (next.length === 0) return null;
  return next[Math.min(Math.max(at, 0), next.length - 1)].id;
}

export function createDeckStore({
  html,
  editable = true,
  slideId = null,
  onChange,
  history,
  now,
}: DeckStoreOptions): DeckStore {
  const hist = history ?? createHistory(html, { now });
  const first = deriveDeck(html);
  const initial = first.slides.find((s) => s.id === slideId)?.id ?? first.slides[0]?.id ?? null;

  return createStore<DeckState & DeckActions>()((set, get) => {
    /** Replace the HTML (an edit, undo, redo or reload) and keep the view on a slide that exists. */
    const show = (next: string, select?: string | null) => {
      const prev = get();
      const derived = deriveDeck(next);
      const moved = !!select && derived.slides.some((s) => s.id === select);
      const current = keepCurrent(
        prev.slides,
        derived.slides,
        moved ? select : prev.currentSlideId,
      );
      const ids = new Set(derived.slides.map((s) => s.id));
      set({
        html: next,
        ...derived,
        currentSlideId: current,
        // An edit that moves the view to another slide (a new or duplicated one) drops the old
        // selection: the next Delete acts on the slide on screen.
        selection:
          moved && select !== prev.currentSlideId
            ? { slides: [], elements: [] }
            : {
                slides: prev.selection.slides.filter((id) => ids.has(id)),
                elements: prev.selection.elements.filter((id) => !!derived.deck.element(id)),
              },
        canUndo: hist.canUndo(),
        canRedo: hist.canRedo(),
      });
    };

    const fromHistory = (next: string | null) => {
      if (next === null) return;
      show(next);
      onChange?.(next, 'structural');
    };

    return {
      html,
      ...first,
      editable,
      currentSlideId: initial,
      selection: { slides: [], elements: [] },
      view: 'slide',
      railOpen: true,
      notesOpen: false,
      notesHeight: NOTES_DEFAULT,
      zoom: 'fit',
      fitScale: 1,
      canUndo: hist.canUndo(),
      canRedo: hist.canRedo(),
      present: { count: 0, withNotes: false },
      layoutDialog: null,
      hoverId: null,
      editingId: null,
      editCaret: 'end',
      gesture: false,
      ask: { count: 0, slideId: null, elementIds: [] },
      commentMode: false,
      comment: { count: 0, slideId: null, x: 0, y: 0 },
      propertiesOpen: false,
      panelTab: 'properties',
      commentFocus: { count: 0, id: null },
      askRun: null,
      notesFocus: 0,

      apply(result, options = {}) {
        if (!get().editable) return false;
        if (result.slides.length === 0 || result.html === get().html) return false;
        hist.push(result.html, { coalesce: options.coalesce, hold: options.hold });
        const select = options.select === undefined ? result.slides[0] : options.select;
        show(result.html, select);
        onChange?.(result.html, options.coalesce ? 'typing' : 'structural');
        return true;
      },
      loadExternal(next, options) {
        if (next === get().html && !options?.join) return;
        hist.markExternal(next, options);
        show(next);
      },
      scrubHistory(fn, options) {
        if (!hist.rewrite(fn)) return;
        const next = hist.current();
        if (next === get().html) {
          set({ canUndo: hist.canUndo(), canRedo: hist.canRedo() });
          return;
        }
        show(next);
        if (options?.save !== false) onChange?.(next, 'structural');
      },
      undo: () => get().editable && !get().gesture && fromHistory(hist.undo()),
      redo: () => get().editable && !get().gesture && fromHistory(hist.redo()),

      goTo(id) {
        const { slides, currentSlideId } = get();
        if (id === currentSlideId || (id !== null && !slides.some((s) => s.id === id))) return;
        set({
          currentSlideId: id,
          selection: { slides: [], elements: [] },
          hoverId: null,
          editingId: null,
          commentMode: false,
        });
      },
      step(delta) {
        const { slides, currentSlideId } = get();
        const at = slides.findIndex((s) => s.id === currentSlideId);
        get().goToIndex((at < 0 ? 0 : at) + delta);
      },
      goToIndex(index) {
        const { slides } = get();
        if (!slides.length) return;
        get().goTo(slides[Math.min(Math.max(index, 0), slides.length - 1)].id);
      },
      selectSlides(ids) {
        const known = new Set(get().slides.map((s) => s.id));
        set({ selection: { slides: ids.filter((id) => known.has(id)), elements: [] } });
      },
      setView: (view) => set({ view }),
      setRailOpen: (railOpen) => set({ railOpen }),
      setNotesOpen: (notesOpen) => set({ notesOpen }),
      setNotesHeight: (px) =>
        set({ notesHeight: Math.round(Math.min(NOTES_MAX, Math.max(NOTES_MIN, px))) }),
      setZoom: (zoom) => set({ zoom: zoom === 'fit' ? 'fit' : clampZoom(zoom) }),
      zoomIn: () => set({ zoom: zoomIn(get().zoom, get().fitScale) }),
      zoomOut: () => set({ zoom: zoomOut(get().zoom, get().fitScale) }),
      setFitScale: (fitScale) => {
        if (Math.abs(fitScale - get().fitScale) > 1e-4) set({ fitScale });
      },

      addSlide(layout = 'title-body', afterId) {
        const { deck, currentSlideId } = get();
        const source = layoutById(layout) ?? layoutById('title-body')!;
        const anchor = afterId === undefined ? currentSlideId : afterId;
        get().apply(addSlideOp(deck, anchor, source.html()));
      },
      duplicateSlide(id) {
        const target = id ?? get().currentSlideId;
        if (target) get().apply(duplicateSlideOp(get().deck, target));
      },
      deleteSlides(ids) {
        const { slides } = get();
        const gone = new Set(ids);
        if (!slides.some((s) => !gone.has(s.id))) return false;
        return get().apply(deleteSlidesOp(get().deck, ids), { select: null });
      },
      setSkip(id, skip) {
        get().apply(setSkipOp(get().deck, id, skip), { select: null });
      },
      moveSlides(ids, gap) {
        const order = get().slides.map((s) => s.id);
        get().apply(orderSlidesOp(get().deck, moveBlock(order, ids, gap)), { select: null });
      },
      stepSlides(ids, delta) {
        const order = get().slides.map((s) => s.id);
        get().apply(orderSlidesOp(get().deck, stepBlock(order, ids, delta)), { select: null });
      },
      duplicateSlides(ids) {
        const { deck, slides } = get();
        const set = new Set(ids);
        const picked = slides.filter((s) => set.has(s.id));
        if (!picked.length) return;
        if (picked.length === 1) return get().duplicateSlide(picked[0].id);
        const htmls = picked.map((s) => deck.slide(s.id)!.outerHTML);
        get().pasteSlides(htmls, picked.at(-1)!.id);
      },
      skipSlides(ids, skip) {
        let html = get().html;
        const touched: string[] = [];
        for (const id of ids) {
          const r = setSkipOp(html, id, skip);
          if (r.slides.length) touched.push(id);
          html = r.html;
        }
        if (touched.length) get().apply({ html, slides: touched }, { select: null });
      },
      setThumbnail(id) {
        get().apply(setThumbnailOp(get().deck, id), { select: null });
      },
      pasteSlides(htmls, afterId) {
        const result = pasteSlidesOp(get().deck, htmls, afterId);
        if (!get().apply(result)) return;
        if (result.slides.length > 1) get().selectSlides(result.slides);
        else set({ selection: { slides: result.slides, elements: [] } });
      },
      openLayoutDialog(afterId) {
        if (get().editable) set({ layoutDialog: { afterId } });
      },
      closeLayoutDialog: () => set({ layoutDialog: null }),
      setNotes(id, text) {
        get().apply(setNotesOp(get().deck, id, text), { coalesce: `notes:${id}`, select: id });
      },
      requestPresent(withNotes = false) {
        set({ present: { count: get().present.count + 1, withNotes } });
      },

      selectElements(ids) {
        const { deck, selection } = get();
        const known = [...new Set(ids)].filter((id) => !!deck.element(id));
        const same =
          known.length === selection.elements.length &&
          known.every((id, i) => id === selection.elements[i]);
        if (same && !selection.slides.length) return;
        set({ selection: { slides: [], elements: known } });
      },
      setGesture(active) {
        if (get().gesture !== active) set({ gesture: active });
      },
      setHover(id) {
        if (get().hoverId !== id) set({ hoverId: id });
      },
      startTextEdit(id, caret = 'end') {
        if (!get().editable || !get().deck.element(id)) return;
        get().selectElements([id]);
        set({ editingId: id, editCaret: caret });
      },
      stopTextEdit() {
        if (get().editingId !== null) set({ editingId: null });
      },
      requestAsk({ slideId, elementIds }) {
        set({ ask: { count: get().ask.count + 1, slideId, elementIds: [...elementIds] } });
      },
      applyElements(result, select, coalesce) {
        if (!get().apply(result, { select: null, coalesce })) return false;
        const next = select ?? result.elements;
        if (next) get().selectElements(next);
        return true;
      },
      setElementBoxes(entries, coalesce) {
        get().applyElements(setBoxesOp(get().deck, entries), get().selection.elements, coalesce);
      },
      removeElements(ids) {
        get().applyElements(
          removeElementsOp(get().deck, ids),
          get().selection.elements.filter((id) => !ids.includes(id)),
        );
      },
      duplicateElements(ids, offset = 16) {
        get().applyElements(duplicateElementsOp(get().deck, ids, offset));
      },
      groupElements(ids, detach) {
        let source: string | Deck = get().deck;
        if (detach?.length) source = setBoxesOp(source, detach).html;
        const result = groupElementsOp(source, ids);
        get().applyElements(result);
      },
      ungroupElements(ids) {
        get().applyElements(ungroupElementsOp(get().deck, ids));
      },
      reorderElements(ids, direction, stage = {}) {
        get().applyElements(
          reorderElementsOp(get().deck, ids, direction, stage),
          get().selection.elements,
        );
      },
      insertElements(html, options = {}) {
        const slide = get().currentSlideId;
        if (!slide || !get().editable) return [];
        const result = insertElementOp(get().deck, slide, html);
        if (!get().applyElements(result)) return [];
        const ids = result.elements ?? [];
        if (options.edit && ids[0]) get().startTextEdit(ids[0], options.edit);
        return ids;
      },
      setPropertiesOpen(open) {
        if (get().propertiesOpen !== open) set({ propertiesOpen: open });
      },
      setPanelTab(panelTab) {
        if (get().panelTab !== panelTab) set({ panelTab });
      },
      openComment(id, slideId) {
        get().goTo(slideId);
        set({
          propertiesOpen: true,
          panelTab: 'comments',
          commentFocus: { count: get().commentFocus.count + 1, id },
        });
      },
      setAskRun(askRun) {
        set({ askRun: askRun ? { slideId: askRun.slideId, elementIds: [...askRun.elementIds] } : null });
      },
      focusNotes() {
        set({ notesOpen: true, view: 'slide', notesFocus: get().notesFocus + 1 });
      },
      setCommentMode(on) {
        if (get().commentMode !== on) set({ commentMode: on && get().editable });
      },
      placeComment({ x, y }) {
        set({
          commentMode: false,
          comment: { count: get().comment.count + 1, slideId: get().currentSlideId, x, y },
        });
      },
      pasteElements(htmls, offset = 0) {
        const slide = get().currentSlideId;
        if (slide) get().applyElements(pasteElementsOp(get().deck, slide, htmls, offset));
      },
    };
  });
}

/**
 * The slide to show after a write from outside (a deck the agent builds slide by slide): the new
 * last slide, when the last slide (or none) was on screen and the write added one at the end.
 * Null otherwise: a person reading an earlier slide stays on it.
 */
export function slideToFollow(before: readonly string[], current: string | null, after: readonly string[]): string | null {
  const lastBefore = before.at(-1) ?? null;
  const lastAfter = after.at(-1) ?? null;
  if (!lastAfter || lastAfter === lastBefore || before.includes(lastAfter)) return null;
  return current === null || current === lastBefore ? lastAfter : null;
}
