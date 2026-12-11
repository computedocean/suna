'use client';

/**
 * The New slide dialog: every built-in layout as a live thumbnail in the open deck's own theme.
 * Arrows move between layouts, Enter or a click inserts one after the slide the dialog was
 * opened for, and the new slide becomes current. Focus goes back where it was on close.
 */

import { cn } from '@kortix/ui';
import { Modal, ModalContent, ModalDescription, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useDeck, useDeckStore } from './deck-context';
import { LAYOUTS } from './deck-layouts';
import { RAIL_ATTR } from './deck-selection';
import { SlideThumb } from './deck-thumb';

export function DeckLayoutDialog() {
  const dialog = useDeck((s) => s.layoutDialog);
  const close = useDeck((s) => s.closeLayoutDialog);
  const store = useDeckStore();
  // The control that opened the dialog, read as the store opens it (before the dialog takes focus).
  const opener = useRef<HTMLElement | null>(null);
  useEffect(
    () =>
      store.subscribe((s, prev) => {
        if (s.layoutDialog && !prev.layoutDialog) opener.current = document.activeElement as HTMLElement | null;
      }),
    [store],
  );
  /**
   * Back to the opener; when it is gone (a menu item), to the current slide's thumbnail. The
   * page stays inert while the dialog exits, so focus is retried each frame until it holds.
   */
  const restoreFocus = (e: Event) => {
    const from = opener.current;
    opener.current = null;
    const target = () =>
      from?.isConnected
        ? from
        : document.querySelector<HTMLElement>(`[${RAIL_ATTR}] [aria-current="true"]`);
    if (!target()) return;
    e.preventDefault();
    let tries = 0;
    const attempt = () => {
      const el = target();
      el?.focus({ preventScroll: true });
      if (el && document.activeElement !== el && ++tries < 30) requestAnimationFrame(attempt);
    };
    requestAnimationFrame(attempt);
  };
  return (
    <Modal open={dialog !== null} onOpenChange={(open) => !open && close()}>
      <LayoutPicker afterId={dialog?.afterId ?? null} onCloseAutoFocus={restoreFocus} />
    </Modal>
  );
}

/** The column count of a grid, read from the items' tops (it follows the CSS breakpoints). */
function columnsOf(grid: HTMLElement | null): number {
  const items = grid ? [...grid.querySelectorAll<HTMLElement>('[data-layout]')] : [];
  if (!items.length) return 1;
  const top = items[0].offsetTop;
  const n = items.findIndex((el) => el.offsetTop !== top);
  return n < 0 ? items.length : n;
}

function LayoutPicker({
  afterId,
  onCloseAutoFocus,
}: {
  afterId: string | null;
  onCloseAutoFocus: (e: Event) => void;
}) {
  const t = useTranslations('artifacts.deck');
  const store = useDeckStore();
  const grid = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  // One preview per layout for the life of the picker (it stays mounted between openings):
  // `html()` makes fresh ids every call. They are display only: `insert` adds a new slide by layout id.
  const previews = useMemo(() => LAYOUTS.map((l) => l.html()), []);

  const insert = (id: string) => {
    const s = store.getState();
    s.closeLayoutDialog();
    s.addSlide(id, afterId);
  };

  const focusAt = (i: number) => {
    const next = Math.max(0, Math.min(LAYOUTS.length - 1, i));
    setActive(next);
    grid.current?.querySelectorAll<HTMLElement>('[data-layout]')[next]?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const cols = columnsOf(grid.current);
    const step: Record<string, number> = {
      ArrowRight: 1,
      ArrowLeft: -1,
      ArrowDown: cols,
      ArrowUp: -cols,
    };
    if (e.key in step) {
      e.preventDefault();
      focusAt(active + step[e.key]);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusAt(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusAt(LAYOUTS.length - 1);
    }
  };

  return (
    <ModalContent
      className="lg:max-w-3xl"
      onCloseAutoFocus={onCloseAutoFocus}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        // The layout picked last time keeps the focus: adding several slides of one kind is quick.
        grid.current?.querySelectorAll<HTMLElement>('[data-layout]')[active]?.focus();
      }}
      data-testid="deck-layout-dialog"
    >
      <ModalHeader>
        <ModalTitle>{t('newSlide')}</ModalTitle>
        <ModalDescription className="sr-only">{t('newSlideHint')}</ModalDescription>
      </ModalHeader>
      <div
        ref={grid}
        role="listbox"
        aria-label={t('layouts.label')}
        onKeyDown={onKeyDown}
        className="grid max-h-[min(70vh,560px)] grid-cols-2 gap-x-3 gap-y-4 overflow-y-auto p-5 pt-4 sm:grid-cols-3 lg:grid-cols-4"
      >
        {LAYOUTS.map((layout, i) => (
          <button
            key={layout.id}
            type="button"
            role="option"
            aria-selected={i === active}
            data-layout={layout.id}
            tabIndex={i === active ? 0 : -1}
            onFocus={() => setActive(i)}
            onClick={() => insert(layout.id)}
            className="group/layout flex min-w-0 flex-col gap-1.5 rounded-md text-start outline-none"
          >
            <span
              className={cn(
                'block w-full overflow-hidden rounded-md border transition-colors',
                'group-hover/layout:border-foreground/30',
                // A listbox: the active option always shows, also after a pointer opened the dialog.
                'group-focus/layout:ring-ring group-focus/layout:ring-2',
              )}
            >
              <SlideThumb html={previews[i]} />
            </span>
            <span className="text-muted-foreground group-hover/layout:text-foreground group-focus/layout:text-foreground truncate text-xs">
              {t(`layouts.${layout.id}`)}
            </span>
          </button>
        ))}
      </div>
    </ModalContent>
  );
}
