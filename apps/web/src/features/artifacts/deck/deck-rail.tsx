'use client';

/**
 * The slide rail (numbered thumbnails beside the stage) and the grid view (every slide at
 * once). Both use `DeckThumb`, select with click / ⇧-click / ⌘-click, reorder by drag
 * (`use-slide-drag.ts`) and open the slide menu on ⋯ or right-click (`deck-slide-menu.tsx`).
 */

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import Hint from '@kortix/ui/hint';
import { BookmarkSimpleIcon, EyeSlashIcon, PlusIcon } from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

import { useTranslations } from '@/i18n/use-translations';

import { useDeck, useDeckStore } from './deck-context';
import type { SlideInfo } from './deck-model';
import { actionTargets, pickSlide, RAIL_ATTR, type DropAxis } from './deck-selection';
import { SlideContextMenu, SlideMenu } from './deck-slide-menu';
import type { DeckStore } from './deck-store';
import { DeckThumb } from './deck-thumb';
import {
  DRAG_ITEM_ATTR,
  ReorderFlipContext,
  useReorderFlip,
  useSlideDrag,
  type SlideDrag,
} from './use-slide-drag';

export { RAIL_ATTR };

/** Add a slide after `afterId`: the New slide dialog, or with ⌥ a slide of the current slide's layout. */
export function addSlideFrom(store: DeckStore, e: { altKey: boolean }, afterId: string | null) {
  const s = store.getState();
  if (!e.altKey) return s.openLayoutDialog(afterId);
  const layout = s.slides.find((x) => x.id === s.currentSlideId)?.layout;
  s.addSlide(layout ?? undefined, afterId);
}

/** Selection by click, and drag to reorder, shared by the rail and the grid. */
function useSlideList(scroller: RefObject<HTMLElement | null>, axis: DropAxis, spacing: number) {
  const store = useDeckStore();
  const editable = useDeck((s) => s.editable);
  const slides = useDeck((s) => s.slides);
  const orderKey = slides.map((s) => s.id).join(',');
  const capture = useReorderFlip(scroller, orderKey);

  const idsFor = useCallback(
    (id: string) => {
      const s = store.getState();
      return actionTargets(
        s.slides.map((x) => x.id),
        s.selection.slides,
        id,
      );
    },
    [store],
  );
  const order = useCallback(() => store.getState().slides.map((x) => x.id), [store]);
  const onDrop = useCallback(
    (ids: string[], gap: number) => {
      capture();
      store.getState().moveSlides(ids, gap);
    },
    [store, capture],
  );
  const { drag, onPointerDown, takeClick } = useSlideDrag({
    scroller,
    axis,
    spacing,
    enabled: editable,
    idsFor,
    order,
    onDrop,
  });

  /** Click: show it. ⇧-click: the range from the current slide. ⌘-click: add or remove it. */
  const pick = (e: ReactMouseEvent, id: string) => {
    if (takeClick()) return;
    const s = store.getState();
    const next = pickSlide(
      { order: s.slides.map((x) => x.id), current: s.currentSlideId, selection: s.selection.slides },
      id,
      { shift: e.shiftKey, mod: e.metaKey || e.ctrlKey },
    );
    if (next.current !== s.currentSlideId) s.goTo(next.current);
    s.selectSlides(next.selection);
  };

  return { drag, onPointerDown, pick, capture, editable, slides };
}

/** The drop line, and a count beside the pointer when more than one slide moves. */
function DragLayer({ drag }: { drag: SlideDrag | null }) {
  const t = useTranslations('artifacts.deck');
  if (!drag) return null;
  const line = drag.line;
  return (
    <>
      {line ? (
        <div
          aria-hidden
          className="bg-ring pointer-events-none absolute z-10 rounded-full"
          style={
            line.vertical
              ? { left: line.x - 1, top: line.y, width: 2, height: line.length }
              : { left: line.x, top: line.y - 1, width: line.length, height: 2 }
          }
        />
      ) : null}
      {drag.ids.length > 1
        ? createPortal(
            <div
              aria-hidden
              className="bg-foreground text-background pointer-events-none fixed z-50 rounded-md px-1.5 py-0.5 text-xs tabular-nums"
              style={{ left: drag.x + 12, top: drag.y + 12 }}
            >
              {t('slideCount', { n: drag.ids.length })}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

export function DeckRail() {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const current = useDeck((s) => s.currentSlideId);
  const selected = useDeck((s) => s.selection.slides);
  const cover = useDeck((s) => s.deck.thumbnailId);
  const list = useRef<HTMLDivElement>(null);
  // gap-2.5 between items: 2.5 × 3.68px.
  const { drag, onPointerDown, pick, capture, editable, slides } = useSlideList(list, 'column', 9.2);

  // The current slide stays in view as the keyboard moves through the deck. While the rail has
  // the keyboard, focus follows the current slide's thumbnail.
  useEffect(() => {
    const el = list.current;
    if (!current || !el) return;
    const item = el.querySelector(`[${DRAG_ITEM_ATTR}="${current}"]`);
    item?.scrollIntoView({ block: 'nearest' });
    if (el.contains(document.activeElement))
      item?.querySelector<HTMLElement>('[data-thumb]')?.focus({ preventScroll: true });
  }, [current]);

  return (
    <nav
      aria-label={t('slides')}
      // A narrow editor (a small window, the panel beside the chat) gives the stage the room:
      // 152px below 56rem of editor width, 216px from it.
      className="bg-background flex w-[152px] shrink-0 flex-col border-e @4xl/deck:w-[216px]"
      data-testid="deck-rail"
    >
      <ReorderFlipContext.Provider value={capture}>
        <div
          ref={list}
          tabIndex={-1}
          {...{ [RAIL_ATTR]: '' }}
          className="relative flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto py-3 ps-1.5 pe-3 outline-none"
        >
          <ol aria-label={t('slides')} className="flex flex-col gap-2.5">
            {slides.map((slide) => (
              <RailItem
                key={slide.id}
                slide={slide}
                current={slide.id === current}
                selected={selected.includes(slide.id)}
                cover={slide.id === cover}
                dragging={!!drag?.ids.includes(slide.id)}
                onPick={(e) => pick(e, slide.id)}
                onPointerDown={(e) => onPointerDown(e, slide.id)}
              />
            ))}
          </ol>
          {editable ? (
            <div className="flex ps-6">
              <Hint label={t('addSlide')} side="right">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={t('addSlide')}
                  className="text-muted-foreground w-full"
                  onClick={(e) => addSlideFrom(store, e, slides.at(-1)?.id ?? null)}
                >
                  <PlusIcon aria-hidden />
                </Button>
              </Hint>
            </div>
          ) : null}
          <DragLayer drag={drag} />
        </div>
      </ReorderFlipContext.Provider>
    </nav>
  );
}

function RailItem({
  slide,
  current,
  selected,
  cover,
  dragging,
  onPick,
  onPointerDown,
}: {
  slide: SlideInfo;
  current: boolean;
  selected: boolean;
  cover: boolean;
  dragging: boolean;
  onPick: (e: ReactMouseEvent) => void;
  onPointerDown: (e: ReactPointerEvent) => void;
}) {
  const t = useTranslations('artifacts.deck');
  const label = slide.name ?? t('slideNumber', { n: slide.index + 1 });
  return (
    <li className="group/slide flex items-start gap-1.5" {...{ [DRAG_ITEM_ATTR]: slide.id }}>
      <div className="flex w-4.5 shrink-0 flex-col items-end gap-1 pt-0.5">
        <span
          className={cn(
            'text-xs tabular-nums',
            current ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          {slide.index + 1}
        </span>
        {cover ? (
          <BookmarkSimpleIcon
            weight="fill"
            aria-label={t('thumbnail')}
            className="text-muted-foreground size-3.5"
          />
        ) : null}
        {slide.skip ? (
          <EyeSlashIcon aria-label={t('skipped')} className="text-muted-foreground size-3.5" />
        ) : null}
      </div>
      <div className={cn('relative min-w-0 flex-1', dragging && 'opacity-40')}>
        <SlideContextMenu slide={slide}>
          <button
            type="button"
            data-thumb=""
            aria-current={current || undefined}
            aria-pressed={selected && !current ? true : undefined}
            aria-label={label}
            tabIndex={current ? 0 : -1}
            onClick={onPick}
            onPointerDown={onPointerDown}
            onDragStart={(e) => e.preventDefault()}
            className={cn(
              'focus-visible:ring-ring block w-full overflow-hidden rounded-md border outline-none select-none focus-visible:ring-2',
              current
                ? 'ring-ring ring-2 ring-offset-0'
                : selected
                  ? 'ring-ring/50 ring-2'
                  : 'hover:border-foreground/30',
            )}
          >
            <DeckThumb slideId={slide.id} className={slide.skip ? 'opacity-40' : undefined} />
          </button>
        </SlideContextMenu>
        <div className="bg-background/80 absolute end-1 top-1 rounded-md opacity-0 transition-opacity group-hover/slide:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
            <SlideMenu slide={slide} />
          </div>
      </div>
    </li>
  );
}

/**
 * Every slide in a 4, 3 or 2 column grid by width. A click selects (⇧ / ⌘ as in the rail), a
 * double click or Enter opens the slide, a drag reorders.
 */
export function DeckGrid() {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const current = useDeck((s) => s.currentSlideId);
  const selected = useDeck((s) => s.selection.slides);
  const cover = useDeck((s) => s.deck.thumbnailId);
  const scroller = useRef<HTMLDivElement>(null);
  // gap-x-5: 5 × 3.68px.
  const { drag, onPointerDown, pick, capture, slides } = useSlideList(scroller, 'grid', 18.4);
  const open = (id: string) => {
    store.getState().goTo(id);
    store.getState().setView('slide');
  };

  // Focus follows the current slide while the grid has the keyboard.
  useEffect(() => {
    const el = scroller.current;
    if (!current || !el) return;
    const item = el.querySelector(`[${DRAG_ITEM_ATTR}="${current}"]`);
    item?.scrollIntoView({ block: 'nearest' });
    if (el.contains(document.activeElement))
      item?.querySelector<HTMLElement>('[data-grid-item]')?.focus({ preventScroll: true });
  }, [current]);

  return (
    <ReorderFlipContext.Provider value={capture}>
      <div
        ref={scroller}
        tabIndex={-1}
        {...{ [RAIL_ATTR]: '' }}
        className="@container relative min-h-0 flex-1 overflow-y-auto outline-none"
        data-testid="deck-grid"
      >
        <ol
          aria-label={t('slides')}
          className="grid grid-cols-2 gap-x-5 gap-y-6 p-6 @3xl:grid-cols-3 @6xl:grid-cols-4"
        >
          {slides.map((slide) => {
            const isCurrent = slide.id === current;
            const isSelected = selected.includes(slide.id);
            return (
              <li
                key={slide.id}
                className={cn('group/grid relative min-w-0', drag?.ids.includes(slide.id) && 'opacity-40')}
                {...{ [DRAG_ITEM_ATTR]: slide.id }}
              >
                <SlideContextMenu slide={slide}>
                  <button
                    type="button"
                    data-grid-item=""
                    aria-current={isCurrent || undefined}
                    aria-pressed={isSelected && !isCurrent ? true : undefined}
                    tabIndex={isCurrent ? 0 : -1}
                    onClick={(e) => (e.detail === 0 ? open(slide.id) : pick(e, slide.id))}
                    onDoubleClick={() => open(slide.id)}
                    onPointerDown={(e) => onPointerDown(e, slide.id)}
                    onDragStart={(e) => e.preventDefault()}
                    className="group/btn flex w-full flex-col gap-2 text-start outline-none select-none"
                  >
                    <span
                      data-thumb=""
                      className={cn(
                        'block w-full overflow-hidden rounded-md border',
                        isCurrent
                          ? 'ring-ring ring-2'
                          : isSelected
                            ? 'ring-ring/50 ring-2'
                            : 'group-hover/btn:border-foreground/30',
                        'group-focus-visible/btn:ring-ring group-focus-visible/btn:ring-2',
                      )}
                    >
                      <DeckThumb slideId={slide.id} className={slide.skip ? 'opacity-40' : undefined} />
                    </span>
                    <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                      <span className="tabular-nums">{slide.index + 1}</span>
                      {slide.name ? <span className="text-foreground truncate">{slide.name}</span> : null}
                      {slide.id === cover ? (
                        <BookmarkSimpleIcon weight="fill" aria-label={t('thumbnail')} className="size-3.5 shrink-0" />
                      ) : null}
                      {slide.skip ? (
                        <EyeSlashIcon aria-label={t('skipped')} className="size-3.5 shrink-0" />
                      ) : null}
                    </span>
                  </button>
                </SlideContextMenu>
                <div className="bg-background/80 absolute end-1.5 top-1.5 rounded-md opacity-0 transition-opacity group-hover/grid:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
                    <SlideMenu slide={slide} />
                  </div>
              </li>
            );
          })}
        </ol>
        <DragLayer drag={drag} />
      </div>
    </ReorderFlipContext.Provider>
  );
}
