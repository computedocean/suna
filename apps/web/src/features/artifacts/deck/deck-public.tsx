'use client';

/**
 * A shared deck on its public page (`/share/artifact/<id>`), read-only, for anyone with the link.
 *
 * It is the deck editor without the editing: the same store (`editable: false`), stage, bottom bar
 * (previous, `n / N`, next, zoom), keys and present mode. The deck file is read once from the
 * public content URL, which serves it without its comments. A file that is not a `kortix-deck`
 * keeps the framed page (`fallback`).
 *
 * The provider wraps the whole share page, so the header's controls (Grid, Present) and the body
 * read one store.
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { ErrorState } from '@kortix/ui/error-state';
import Hint from '@kortix/ui/hint';
import Loading from '@kortix/ui/loading';
import { PlayIcon, SquaresFourIcon } from '@phosphor-icons/react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useElementWidth } from '../use-element-width';

import { createStageBridge, DeckStageContext, DeckStoreProvider, useDeck, useDeckStore } from './deck-context';
import { DeckBottomBar } from './deck-chrome';
import { DeckPresent } from './deck-present';
import { DeckStage } from './deck-stage';
import { createDeckStore, normalizeDeck, type DeckStore } from './deck-store';
import { isKortixDeck } from './deck-template';
import { DeckBaseContext, DeckFonts, DeckThumb } from './deck-thumb';
import { FIT_MARGIN, parseSlideHash, slideHash, swipeStep } from './deck-view';
import { useDeckKeys } from './use-deck-keys';

/** Below this width (a phone) the slide keeps only this margin, so it is as large as it can be. */
const NARROW_BELOW = 640;
const NARROW_MARGIN = 12;

type Load =
  | { state: 'loading' }
  | { state: 'deck'; store: DeckStore }
  /** Not a `kortix-deck` (a page of slides from elsewhere): the framed page. */
  | { state: 'frame' }
  | { state: 'error' };

interface PublicDeckApi {
  load: Load;
  retry: () => void;
  /** The share header's deck controls: a key press there still belongs to the deck. */
  header: HTMLElement | null;
  setHeader: (el: HTMLElement | null) => void;
}

const PublicDeckContext = createContext<PublicDeckApi | null>(null);

function usePublicDeck(): PublicDeckApi {
  const api = useContext(PublicDeckContext);
  if (!api) throw new Error('usePublicDeck outside PublicDeckProvider');
  return api;
}

/** Read the deck file once and open it read-only, on the slide of a `#slide-<id>` link. */
export function PublicDeckProvider({ contentUrl, children }: { contentUrl: string; children: ReactNode }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [header, setHeader] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const abort = new AbortController();
    fetch(contentUrl, { credentials: 'omit', signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`deck ${response.status}`);
        const html = await response.text();
        if (abort.signal.aborted) return;
        if (!isKortixDeck(html)) {
          setLoad({ state: 'frame' });
          return;
        }
        const store = createDeckStore({
          html: normalizeDeck(html),
          editable: false,
          slideId: parseSlideHash(window.location.hash),
        });
        setLoad({ state: 'deck', store });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoad({ state: 'error' });
      });
    return () => abort.abort();
  }, [contentUrl, attempt]);

  const retry = useCallback(() => {
    setLoad({ state: 'loading' });
    setAttempt((n) => n + 1);
  }, []);
  const store = load.state === 'deck' ? load.store : null;
  const api: PublicDeckApi = { load, retry, header, setHeader };
  return (
    <PublicDeckContext.Provider value={api}>
      {/* One tree before and after the load: the page under it never remounts. */}
      <DeckStoreProvider value={store}>
        <DeckBaseContext.Provider value={contentUrl}>{children}</DeckBaseContext.Provider>
      </DeckStoreProvider>
    </PublicDeckContext.Provider>
  );
}

/** The header's deck controls: the grid of every slide, and Present. Nothing until the deck opens. */
export function PublicDeckControls() {
  const { load, setHeader } = usePublicDeck();
  if (load.state !== 'deck') return null;
  return (
    <div ref={setHeader} className="flex items-center gap-1">
      <DeckControls />
    </div>
  );
}

function DeckControls() {
  const t = useTranslations('artifacts.deck');
  const view = useDeck((s) => s.view);
  const setView = useDeck((s) => s.setView);
  const hasSlides = useDeck((s) => s.slides.length > 0);
  const requestPresent = useDeck((s) => s.requestPresent);
  const grid = view === 'grid';
  return (
    <>
      <Hint label={t('viewGrid')} side="bottom">
        <Button
          size="icon"
          variant="ghost"
          aria-label={t('viewGrid')}
          aria-pressed={grid}
          disabled={!hasSlides}
          className="aria-pressed:bg-accent"
          onClick={() => setView(grid ? 'slide' : 'grid')}
          data-testid="deck-public-grid"
        >
          <SquaresFourIcon />
        </Button>
      </Hint>
      <Button disabled={!hasSlides} onClick={() => requestPresent(false)} data-testid="deck-present">
        <PlayIcon weight="fill" aria-hidden />
        <span className="max-sm:sr-only">{t('present')}</span>
      </Button>
    </>
  );
}

/** The page body: the deck, or the framed page, or its loading and error states. */
export function PublicDeckBody({
  artifactId,
  title,
  fallback,
}: {
  artifactId: string;
  title: string;
  /** The page as a frame, for a file that is not a `kortix-deck`. */
  fallback: ReactNode;
}) {
  const t = useTranslations('artifacts.deck');
  const { load, retry } = usePublicDeck();
  if (load.state === 'frame') return <>{fallback}</>;
  if (load.state === 'error') {
    return (
      <div className="absolute inset-0 grid place-items-center p-6">
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button variant="outline" onClick={retry}>
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }
  if (load.state === 'loading') {
    return (
      <div className="bg-muted absolute inset-0 grid place-items-center" data-testid="deck-public-loading">
        <Loading className="size-4" />
      </div>
    );
  }
  return <DeckView artifactId={artifactId} title={title} />;
}

function DeckView({ artifactId, title }: { artifactId: string; title: string }) {
  const store = useDeckStore();
  const { header } = usePublicDeck();
  const view = useDeck((s) => s.view);
  const empty = useDeck((s) => s.slides.length === 0);
  const t = useTranslations('artifacts.deck');
  const root = useRef<HTMLDivElement>(null);
  const [bridge] = useState(createStageBridge);

  // Arrows, Page Up / Page Down, Home, End, ⌘Enter / F5 to present: the editor's keys. A public
  // viewer has no speaker notes (the server strips them), so ⇧ never opens the presenter window.
  useDeckKeys(root, store, header, undefined, false);
  useSpaceStep(root, store, header);
  useSlideHash(store);

  // The keyboard starts in the deck, so the arrow keys move through it at once.
  useEffect(() => {
    root.current?.focus({ preventScroll: true });
  }, []);
  const onPresentEnd = useCallback(() => root.current?.focus({ preventScroll: true }), []);
  const swipe = useSwipe(store);
  const width = useElementWidth(root);
  const margin = width !== null && width < NARROW_BELOW ? NARROW_MARGIN : FIT_MARGIN;

  return (
    <DeckStageContext.Provider value={bridge}>
      <DeckFonts />
      <div
        ref={root}
        tabIndex={-1}
        className="bg-muted @container/deck absolute inset-0 flex flex-col outline-none"
        data-testid="deck-public"
      >
        {empty ? (
          <div className="grid flex-1 place-items-center p-6">
            <p className="text-muted-foreground text-sm">{t('empty')}</p>
          </div>
        ) : view === 'grid' ? (
          <PublicDeckGrid />
        ) : (
          <div className="@container relative min-h-0 flex-1 touch-pan-y" {...swipe}>
            <DeckStage title={title} fitMargin={margin} />
            <DeckBottomBar />
          </div>
        )}
      </div>
      <DeckPresent artifactId={artifactId} title={title} onEnd={onPresentEnd} />
    </DeckStageContext.Provider>
  );
}

/**
 * Every slide at once. A click opens the slide: a reader picks a slide here, there is nothing to
 * select. The editor's grid (`DeckGrid`) selects on click for its menus and drag.
 */
function PublicDeckGrid() {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const slides = useDeck((s) => s.slides);
  const current = useDeck((s) => s.currentSlideId);
  const list = useRef<HTMLOListElement>(null);
  const open = (id: string) => {
    store.getState().goTo(id);
    store.getState().setView('slide');
  };

  useEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, []);

  return (
    <div className="@container relative min-h-0 flex-1 overflow-y-auto" data-testid="deck-public-grid-view">
      <ol
        ref={list}
        aria-label={t('slides')}
        className="grid grid-cols-1 gap-x-5 gap-y-6 p-6 @md:grid-cols-2 @3xl:grid-cols-3 @6xl:grid-cols-4"
      >
        {slides.map((slide) => {
          const isCurrent = slide.id === current;
          const label = slide.name ?? t('slideNumber', { n: slide.index + 1 });
          return (
            <li key={slide.id} className="min-w-0">
              <button
                type="button"
                aria-current={isCurrent || undefined}
                aria-label={label}
                onClick={() => open(slide.id)}
                className="group/btn flex w-full flex-col gap-2 text-start outline-none select-none"
              >
                <span
                  className={cn(
                    'block w-full overflow-hidden rounded-md border transition-colors duration-fast',
                    isCurrent ? 'ring-ring ring-2' : 'group-hover/btn:border-foreground/30',
                    'group-focus-visible/btn:ring-ring group-focus-visible/btn:ring-2',
                  )}
                >
                  <DeckThumb slideId={slide.id} className={slide.skip ? 'opacity-40' : undefined} />
                </span>
                <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                  <span className="tabular-nums">{slide.index + 1}</span>
                  {slide.name ? <span className="text-foreground truncate">{slide.name}</span> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const isTyping = (el: Element | null) => !!el?.closest('input, textarea, select, [contenteditable="true"]');

/**
 * Space turns to the next slide, ⇧Space to the previous one, as in a slide show. Only while the
 * deck has the focus, on one slide, and not on a button (a focused button keeps Space).
 */
function useSpaceStep(
  root: React.RefObject<HTMLElement | null>,
  store: DeckStore,
  header: HTMLElement | null,
) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== ' ' || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const focused = document.activeElement;
      const el = root.current;
      if (!el || !focused || isTyping(focused) || focused.closest('button, [role="menu"], [role="dialog"]')) return;
      const inDeck = el.contains(focused) || focused === document.body || (header?.contains(focused) ?? false);
      if (!inDeck) return;
      const s = store.getState();
      if (s.view !== 'slide') return;
      e.preventDefault();
      s.step(e.shiftKey ? -1 : 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [root, store, header]);
}

/** `#slide-<id>` follows the slide on screen, so a copied link opens the same slide. */
function useSlideHash(store: DeckStore) {
  useEffect(() => {
    const write = (id: string | null) => {
      const hash = id ? slideHash(id) : '';
      if (window.location.hash === hash) return;
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${hash}`);
    };
    write(store.getState().currentSlideId);
    const onHash = () => {
      const id = parseSlideHash(window.location.hash);
      if (id) store.getState().goTo(id);
    };
    window.addEventListener('hashchange', onHash);
    const stop = store.subscribe((s, prev) => {
      if (s.currentSlideId !== prev.currentSlideId) write(s.currentSlideId);
    });
    return () => {
      window.removeEventListener('hashchange', onHash);
      stop();
    };
  }, [store]);
}

/** A horizontal touch swipe on the stage turns the slide: left for the next, right for the previous. */
function useSwipe(store: DeckStore) {
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  return {
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.pointerType !== 'touch' || !e.isPrimary) return;
      start.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    },
    onPointerUp: (e: ReactPointerEvent) => {
      const from = start.current;
      start.current = null;
      if (!from || from.id !== e.pointerId) return;
      const step = swipeStep(e.clientX - from.x, e.clientY - from.y);
      if (step) store.getState().step(step);
    },
    onPointerCancel: () => {
      start.current = null;
    },
  };
}
