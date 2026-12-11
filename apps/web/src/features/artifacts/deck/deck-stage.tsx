'use client';

/**
 * The stage: the current slide, letterboxed on the muted canvas, scaled to fit or to a zoom.
 * The deck runs in one `<iframe sandbox="allow-same-origin">` (never `allow-scripts`). Its
 * document is written once through `srcdoc`; every later edit patches that document in place
 * (`syncStage`), so the slide never flashes.
 */

import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { DeckStageContext, useDeck, useDeckStore } from './deck-context';
import { useDeckFileDrop, useDeckImagePaste } from './deck-insert-bar';
import { DeckAskShimmer } from './deck-ask';
import { DeckCommentLayer } from './deck-comments';
import { DeckOverlay } from './deck-overlay';
import { stageElement, stageSlide } from './deck-stage-dom';
import { showStageSlide, stageReady, stageSrcdoc, syncStage } from './deck-stage-sync';
import { fitAll } from './deck-text-edit';
import { DeckTextTools } from './deck-text-toolbar';
import { DeckBaseContext } from './deck-thumb';
import { effectiveScale, FIT_MARGIN, fitScale, SLIDE_H, SLIDE_W } from './deck-view';

/** Room under the slide for the floating bottom bar, besides the fit margin. */
const BAR_ROOM = 20;

/** Shrink to fit on the slide on screen; the element being edited fits itself as it changes. */
function fitSlide(doc: Document, slideId: string | null, editingId: string | null) {
  const slide = stageSlide(doc, slideId);
  if (!slide) return;
  const editing = editingId ? stageElement(slide, editingId) : null;
  fitAll(slide, editing);
}

export function DeckStage({
  title,
  fitMargin = FIT_MARGIN,
}: {
  title: string;
  /** The space between the slide and each stage edge at Fit. A phone gives the slide more room. */
  fitMargin?: number;
}) {
  const store = useDeckStore();
  const base = useContext(DeckBaseContext);
  const slideHtml = useDeck((s) => s.slideHtml);
  const deck = useDeck((s) => s.deck);
  const current = useDeck((s) => s.currentSlideId);
  const zoom = useDeck((s) => s.zoom);
  const fit = useDeck((s) => s.fitScale);
  const scale = effectiveScale(zoom, fit);

  const editable = useDeck((s) => s.editable);
  const editingId = useDeck((s) => s.editingId);
  const scroller = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // The overlay's paint: called once the stage document matches the deck.
  const paint = useRef<(() => void) | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const bridge = useContext(DeckStageContext);
  // Show the slide once its markup and stylesheets are in; images and fonts arrive after (see `stageReady`).
  useEffect(() => {
    if (loaded) return;
    const start = performance.now();
    const id = window.setInterval(() => {
      if (stageReady(frame.current?.contentDocument, performance.now() - start)) setLoaded(true);
    }, 50);
    return () => window.clearInterval(id);
  }, [loaded]);
  // A web font that arrives after the reveal changes text metrics: measure the slide again.
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!loaded || !doc?.fonts) return;
    const refit = () => {
      const s = store.getState();
      fitSlide(doc, s.currentSlideId, s.editingId);
      paint.current?.();
      bridge?.changed();
    };
    doc.fonts.addEventListener('loadingdone', refit);
    return () => doc.fonts.removeEventListener('loadingdone', refit);
  }, [loaded, store, bridge]);
  useEffect(() => {
    if (!bridge || !loaded) return;
    bridge.setFrame(frame.current);
    return () => bridge.setFrame(null);
  }, [bridge, loaded]);
  // Written once: later changes reach the frame through `syncStage`, not a new srcdoc.
  const [srcdoc] = useState(() => {
    const s = store.getState();
    return stageSrcdoc(s.deck, base, s.currentSlideId);
  });

  // The fit scale follows the stage's size.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () =>
      store.getState().setFitScale(fitScale(el.clientWidth, el.clientHeight - BAR_ROOM, fitMargin));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [store, fitMargin]);

  // A new zoom keeps the middle of the slide in the middle of the stage.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || zoom === 'fit') return;
    el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
  }, [zoom]);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!loaded || !doc) return;
    // The element being edited keeps its live nodes (caret, typed text) until the edit ends.
    syncStage(doc, deck, slideHtml, base, editingId);
    fitSlide(doc, store.getState().currentSlideId, editingId);
    paint.current?.();
    bridge?.changed();
  }, [loaded, deck, slideHtml, base, editingId, store, bridge]);

  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!loaded || !doc) return;
    showStageSlide(doc, current);
    fitSlide(doc, current, store.getState().editingId);
    paint.current?.();
    bridge?.changed();
  }, [loaded, current, store, bridge]);

  // Images and videos dropped on the stage land where they are dropped; pasted images, centered.
  const drop = useDeckFileDrop(box, scale);
  useDeckImagePaste(scroller);

  const w = Math.round(SLIDE_W * scale);
  const h = Math.round(SLIDE_H * scale);
  return (
    <div
      ref={scroller}
      className={
        zoom === 'fit' ? 'absolute inset-0 overflow-hidden' : 'absolute inset-0 overflow-auto'
      }
      data-testid="deck-stage"
      {...drop.props}
      onPointerDown={(e) => {
        // A press on the canvas around the slide clears the element selection.
        // React bubbles portal events (the stage's context menu) here too: DOM targets only.
        const target = e.target as Element;
        if (
          !e.currentTarget.contains(target) ||
          target.closest('[data-deck-stage]') ||
          target.closest('[data-deck-text-ui]')
        )
          return;
        store.getState().selectElements([]);
      }}
    >
      <div
        className="flex min-h-full min-w-full items-center justify-center"
        style={{
          padding: fitMargin,
          paddingBottom: fitMargin + BAR_ROOM,
          width: 'max-content',
          height: 'max-content',
        }}
      >
        <div
          ref={box}
          className="relative shrink-0"
          style={{ width: w, height: h, visibility: loaded ? 'visible' : 'hidden' }}
        >
          <div
            className="absolute inset-0 overflow-hidden shadow-md"
            style={drop.over ? { outline: '2px solid var(--ring)', outlineOffset: 2 } : undefined}
            data-testid="deck-drop-target"
          >
            <iframe
              ref={frame}
              title={title}
              sandbox="allow-same-origin"
              srcDoc={srcdoc}
              tabIndex={-1}
              onLoad={() => {
                setLoaded(true);
                // Images and fonts have arrived: measure the slide and the overlay again.
                const doc = frame.current?.contentDocument;
                if (!doc) return;
                const s = store.getState();
                fitSlide(doc, s.currentSlideId, s.editingId);
                paint.current?.();
                bridge?.changed();
              }}
              className="pointer-events-none absolute top-0 left-0 origin-top-left border-0"
              style={{ width: SLIDE_W, height: SLIDE_H, transform: `scale(${scale})` }}
            />
          </div>
          {editable ? (
            <DeckOverlay frame={frame} scale={scale} loaded={loaded} paintRef={paint} />
          ) : null}
          {loaded ? <DeckAskShimmer scale={scale} /> : null}
          {loaded ? <DeckCommentLayer scale={scale} /> : null}
          {editable && loaded ? (
            <DeckTextTools
              frame={frame}
              scale={scale}
              paintRef={paint}
              scroller={scroller}
              container={box}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
