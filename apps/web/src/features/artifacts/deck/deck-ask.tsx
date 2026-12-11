'use client';

/**
 * Ask Kortix from the deck editor: the compact composer above the bottom bar, the scope chip,
 * and the shimmer on the elements while the agent turn runs. The editor owns the turn (the
 * request-time snapshot, the merge of the agent's write); this file is its UI.
 */

import { Button } from '@kortix/ui/button';
import { Popover, PopoverAnchor, PopoverContent } from '@kortix/ui/popover';
import { Textarea, type AutosizeTextAreaRef } from '@kortix/ui/textarea';
import { ArrowUpIcon, XIcon } from '@phosphor-icons/react';
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { askScope, type AskScope } from './deck-ask-model';
import { DeckStageContext, useDeck, useDeckStore } from './deck-context';
import type { ElementBox } from './deck-model';
import { measureBox, stageElement, stageSlide } from './deck-stage-dom';
import type { AskTarget } from './deck-store';
import { SLIDE_H, SLIDE_W } from './deck-view';

export interface DeckAskApi {
  /** Send `text` about `target` to the chat; `commentId` gets the answer as a reply. */
  run(input: { text: string; target: AskTarget; commentId?: string }): void;
}

/** Null when this viewer cannot ask (read-only, or the chat that made the deck is beside it). */
export const DeckAskContext = createContext<DeckAskApi | null>(null);

/** The chip's words for a scope: "Slide 3 · Title", "3 elements on slide 3", "Slide 3", "Whole deck". */
export function useScopeLabel() {
  const t = useTranslations('artifacts.deck');
  return (scope: AskScope) => {
    if (scope.kind === 'deck') return t('ask.chipDeck');
    if (scope.kind === 'slide') return t('slideNumber', { n: scope.slideNumber });
    if (scope.elements.length > 1) return t('ask.chipMany', { count: scope.elements.length, n: scope.slideNumber });
    const el = scope.elements[0];
    return t('ask.chipOne', { n: scope.slideNumber, name: el.style ?? t(`elementKind.${el.kind}`) });
  };
}

/**
 * The composer: opens on every `requestAsk` (bottom bar, text toolbar, context menu), anchored
 * above the bottom bar. Enter sends, ⇧Enter is a new line, Esc closes; the keyboard goes back
 * where it was.
 */
export function DeckAskComposer() {
  const t = useTranslations('artifacts.deck');
  const api = useContext(DeckAskContext);
  const ask = useDeck((s) => s.ask);
  const deck = useDeck((s) => s.deck);
  const label = useScopeLabel();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<AskTarget>({ slideId: null, elementIds: [] });
  const [text, setText] = useState('');
  const field = useRef<AutosizeTextAreaRef>(null);
  const trigger = useRef<HTMLElement | null>(null);
  const seen = useRef(ask.count);
  useEffect(() => {
    if (ask.count === seen.current) return;
    seen.current = ask.count;
    if (!api) return;
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTarget({ slideId: ask.slideId, elementIds: ask.elementIds });
    setOpen(true);
  }, [ask, api]);
  if (!api) return null;
  const scope = askScope(deck, target);
  const send = () => {
    if (!text.trim()) return;
    api.run({ text: text.trim(), target });
    setText('');
    setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        {/* The bottom bar's top edge: the composer opens just above it. */}
        <div aria-hidden className="pointer-events-none absolute bottom-12 left-1/2 h-px w-px" />
      </PopoverAnchor>
      <PopoverContent
        side="top"
        sideOffset={8}
        className="flex w-[26rem] max-w-[calc(100vw-2rem)] flex-col gap-2 p-2"
        aria-label={t('askKortix')}
        data-testid="deck-ask"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          // A kept draft: the caret goes after it.
          const area = field.current?.textArea;
          area?.focus();
          area?.setSelectionRange(area.value.length, area.value.length);
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          trigger.current?.focus({ preventScroll: true });
        }}
      >
        <div className="flex min-w-0 items-center">
          <span
            className="bg-muted text-foreground inline-flex max-w-full min-w-0 items-center gap-1 rounded-md py-0.5 ps-2 pe-0.5 text-xs"
            data-testid="deck-ask-scope"
          >
            <span className="truncate">{label(scope)}</span>
            {scope.kind !== 'deck' ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={t('ask.wholeDeck')}
                onClick={() => {
                  setTarget({ slideId: null, elementIds: [] });
                  field.current?.focus();
                }}
              >
                <XIcon />
              </Button>
            ) : null}
          </span>
        </div>
        <div className="flex items-end gap-2">
          <Textarea
            ref={field}
            value={text}
            minHeight={36}
            maxHeight={160}
            rows={1}
            placeholder={t('ask.placeholder')}
            aria-label={t('ask.placeholder')}
            // The popover is the box: the field draws no border and no halo (no box in a box); the caret shows focus.
            className="min-w-0 flex-1 border-0 bg-transparent px-1.5 shadow-none focus:ring-0"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              send();
            }}
          />
          <Button size="icon-sm" aria-label={t('ask.send')} disabled={!text.trim()} onClick={send} data-testid="deck-ask-send">
            <ArrowUpIcon />
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Measured boxes (slide px) of `ids` on the slide on screen; the slide itself for an empty list. */
export function useStageBoxes(ids: readonly string[] | null, scale: number): Map<string, ElementBox> {
  const bridge = useContext(DeckStageContext);
  const store = useDeckStore();
  const version = useSyncExternalStore(
    (fn) => bridge?.subscribe(fn) ?? (() => {}),
    () => bridge?.version() ?? 0,
    () => 0,
  );
  const current = useDeck((s) => s.currentSlideId);
  const html = useDeck((s) => s.html);
  const [boxes, setBoxes] = useState<Map<string, ElementBox>>(() => new Map());
  const key = ids?.join(' ') ?? null;
  useEffect(() => {
    const doc = bridge?.frame()?.contentDocument;
    const slide = doc ? stageSlide(doc, store.getState().currentSlideId) : null;
    const next = new Map<string, ElementBox>();
    if (slide && key !== null) {
      for (const id of key ? key.split(' ') : []) {
        const el = stageElement(slide, id);
        if (el) next.set(id, measureBox(el, slide));
      }
    }
    // Measuring reads the stage frame, which React does not own: the boxes are state.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setBoxes(next);
  }, [bridge, store, key, version, current, html, scale]);
  return boxes;
}

const SHIMMER_CSS = `
@keyframes deck-ask-shimmer { from { background-position: 200% 0 } to { background-position: -200% 0 } }
[data-deck-ask-shimmer] {
  border-radius: 4px; padding: 1.5px;
  background: linear-gradient(90deg, color-mix(in oklab, var(--ring) 35%, transparent) 0%, var(--ring) 50%, color-mix(in oklab, var(--ring) 35%, transparent) 100%);
  background-size: 200% 100%;
  -webkit-mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
  mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
  animation: deck-ask-shimmer 1.2s linear infinite;
}
@media (prefers-reduced-motion: reduce) { [data-deck-ask-shimmer] { animation: none; background: var(--ring); } }
`;

/** While an Ask turn runs: a shimmering outline on its elements (or the slide) on screen. */
export function DeckAskShimmer({ scale }: { scale: number }) {
  const run = useDeck((s) => s.askRun);
  const current = useDeck((s) => s.currentSlideId);
  // The whole deck or this slide: the slide's edge. Elements: each element on this slide.
  const onSlide = !!run && (run.slideId === null || run.slideId === current);
  const ids = onSlide && run.elementIds.length ? run.elementIds : null;
  const boxes = useStageBoxes(ids, scale);
  if (!run || !onSlide) return null;
  const frames: ElementBox[] = ids ? [...boxes.values()] : [{ x: 0, y: 0, w: SLIDE_W, h: SLIDE_H, rotate: 0 }];
  const pad = 4;
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0" data-testid="deck-ask-running">
      <style>{SHIMMER_CSS}</style>
      {frames.map((b, i) => (
        <div
          key={i}
          data-deck-ask-shimmer=""
          className="absolute"
          style={{
            left: b.x * scale - (ids ? pad : 0),
            top: b.y * scale - (ids ? pad : 0),
            width: b.w * scale + (ids ? pad * 2 : 0),
            height: b.h * scale + (ids ? pad * 2 : 0),
            transform: b.rotate ? `rotate(${b.rotate}deg)` : undefined,
          }}
        />
      ))}
    </div>
  );
}

// ── Announcements ──
// One polite live region for the deck's own notices: "Kortix is editing", and the words of an
// undo or redo chosen from a menu or a toast (the keyboard's ⌘Z needs none).
let said = '';
const listeners = new Set<() => void>();
/** Say `text` to a screen reader through the deck's live region. */
export function announceDeck(text: string) {
  // The same words twice are read twice: clear first, then say them on the next frame.
  said = '';
  listeners.forEach((l) => l());
  requestAnimationFrame(() => {
    said = text;
    listeners.forEach((l) => l());
  });
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function DeckAnnouncer() {
  const t = useTranslations('artifacts.deck');
  const running = useDeck((s) => !!s.askRun);
  const text = useSyncExternalStore(subscribe, () => said, () => '');
  return (
    <div className="sr-only" aria-live="polite" data-testid="deck-announcer">
      {running ? t('ask.editing') : text}
    </div>
  );
}
