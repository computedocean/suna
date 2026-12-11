'use client';

/**
 * A slide's actions: the ⋯ menu on a thumbnail and the same items on right-click. Every
 * action applies to the whole selection when the slide is part of it, else to that slide.
 */

import { Button } from '@kortix/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from '@kortix/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import { errorToast, successToast } from '@kortix/ui/toast';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BookmarkSimpleIcon,
  CopyIcon,
  CopySimpleIcon,
  DotsThreeIcon,
  EyeIcon,
  EyeSlashIcon,
  LinkSimpleIcon,
  PlusIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useCallback, useRef, type ComponentType, type ReactNode } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useModKey } from '../doc-chrome';
import { useDeck, useDeckStore } from './deck-context';
import type { SlideInfo } from './deck-model';
import { actionTargets, RAIL_ATTR, stepBlock } from './deck-selection';
import type { DeckStore } from './deck-store';
import { slidesClipData, writeClipboard } from './use-deck-clipboard';
import { useReorderFlipCapture } from './use-slide-drag';

/** `<page URL without its hash>#slide-<id>`. */
export function slideLink(id: string): string {
  const url = new URL(window.location.href);
  url.hash = `slide-${id}`;
  return url.toString();
}

/** Copy a link to one slide and say so. */
export async function copySlideLink(id: string, text: { copied: string; failed: string }) {
  const ok = await writeClipboard({ text: slideLink(id) });
  if (ok) successToast(text.copied);
  else errorToast(text.failed);
}

/** Copy slides as slides (another deck) and as titles (anything else). */
export async function copySlides(
  store: DeckStore,
  ids: string[],
  untitled: (n: number) => string,
  failed: string,
) {
  const data = slidesClipData(store, ids, untitled);
  if (!data) return;
  if (!(await writeClipboard(data))) errorToast(failed);
}

/**
 * On close, focus goes to the current slide's thumbnail in the same list, not to the ⋯
 * trigger: a menu trigger takes the arrow keys, and ⌥↑ / ⌥↓ must keep moving slides.
 */
function focusCurrentThumb(e: Event, from: Element | null) {
  const list = from?.closest(`[${RAIL_ATTR}]`);
  const thumb = list?.querySelector<HTMLElement>('[aria-current="true"]');
  if (!thumb) return;
  e.preventDefault();
  thumb.focus({ preventScroll: true });
}

/** The labels a menu shows for shortcuts, per platform. */
function useShortcuts() {
  const mod = useModKey();
  const mac = mod === '⌘';
  return {
    duplicate: `${mod}D`,
    copy: `${mod}C`,
    link: mac ? '⌥⌘L' : 'Ctrl+Alt+L',
    up: mac ? '⌥↑' : 'Alt+↑',
    down: mac ? '⌥↓' : 'Alt+↓',
    del: mac ? '⌫' : 'Del',
  };
}

interface MenuParts {
  Item: ComponentType<{
    onSelect?: () => void;
    disabled?: boolean;
    variant?: 'default' | 'destructive';
    children: ReactNode;
  }>;
  Separator: ComponentType;
  Shortcut: ComponentType<{ children: ReactNode }>;
}

const DROPDOWN: MenuParts = {
  Item: DropdownMenuItem as MenuParts['Item'],
  Separator: DropdownMenuSeparator,
  Shortcut: DropdownMenuShortcut,
};
const CONTEXT: MenuParts = {
  Item: ContextMenuItem as MenuParts['Item'],
  Separator: ContextMenuSeparator,
  Shortcut: ContextMenuShortcut,
};

function SlideMenuItems({ slide, parts }: { slide: SlideInfo; parts: MenuParts }) {
  const t = useTranslations('artifacts.deck');
  const keys = useShortcuts();
  const store = useDeckStore();
  const capture = useReorderFlipCapture();
  const slides = useDeck((s) => s.slides);
  const selection = useDeck((s) => s.selection.slides);
  const cover = useDeck((s) => s.deck.thumbnailId);
  const editable = useDeck((s) => s.editable);
  const order = slides.map((s) => s.id);
  const targets = actionTargets(order, selection, slide.id);
  const many = targets.length > 1;
  const set = new Set(targets);
  const allSkipped = slides.filter((s) => set.has(s.id)).every((s) => s.skip);
  const same = (next: string[]) => next.every((id, i) => id === order[i]);
  const cantUp = same(stepBlock(order, targets, -1));
  const cantDown = same(stepBlock(order, targets, 1));
  const lastSlide = targets.length >= slides.length;
  const isCover = cover === slide.id;
  const { Item, Separator, Shortcut } = parts;
  const s = () => store.getState();
  const linkText = { copied: t('linkCopied'), failed: t('copyFailed') };
  const untitled = (n: number) => t('slideNumber', { n });

  const copyItems = (
    <>
      <Item onSelect={() => void copySlides(store, targets, untitled, t('copyFailed'))}>
        <CopyIcon /> {t('copy')}
        <Shortcut>{keys.copy}</Shortcut>
      </Item>
      <Item disabled={many} onSelect={() => void copySlideLink(slide.id, linkText)}>
        <LinkSimpleIcon /> {t('copyLink')}
        <Shortcut>{keys.link}</Shortcut>
      </Item>
    </>
  );
  // A reader can take slides out of the deck, never change it.
  if (!editable) return copyItems;

  return (
    <>
      <Item onSelect={() => s().duplicateSlides(targets)}>
        <CopySimpleIcon /> {many ? t('duplicateMany', { n: targets.length }) : t('duplicate')}
        <Shortcut>{keys.duplicate}</Shortcut>
      </Item>
      {copyItems}
      <Separator />
      <Item onSelect={() => s().skipSlides(targets, !allSkipped)}>
        {allSkipped ? <EyeIcon /> : <EyeSlashIcon />} {allSkipped ? t('unskip') : t('skip')}
      </Item>
      <Item disabled={many} onSelect={() => s().setThumbnail(isCover ? null : slide.id)}>
        <BookmarkSimpleIcon /> {isCover ? t('unsetThumbnail') : t('setThumbnail')}
      </Item>
      <Separator />
      <Item onSelect={() => s().openLayoutDialog(targets.at(-1) ?? slide.id)}>
        <PlusIcon /> {t('addSlideAfter')}
      </Item>
      <Item
        disabled={cantUp}
        onSelect={() => {
          capture();
          s().stepSlides(targets, -1);
        }}
      >
        <ArrowUpIcon /> {t('moveUp')}
        <Shortcut>{keys.up}</Shortcut>
      </Item>
      <Item
        disabled={cantDown}
        onSelect={() => {
          capture();
          s().stepSlides(targets, 1);
        }}
      >
        <ArrowDownIcon /> {t('moveDown')}
        <Shortcut>{keys.down}</Shortcut>
      </Item>
      <Separator />
      <Item variant="destructive" disabled={lastSlide} onSelect={() => s().deleteSlides(targets)}>
        <TrashIcon />{' '}
        {lastSlide
          ? t('deleteLastHint')
          : many
            ? t('deleteMany', { n: targets.length })
            : t('deleteSlide')}
        {lastSlide ? null : <Shortcut>{keys.del}</Shortcut>}
      </Item>
    </>
  );
}

/** The ⋯ button on a thumbnail. */
export function SlideMenu({ slide }: { slide: SlideInfo }) {
  const t = useTranslations('artifacts.deck');
  const label = slide.name ?? t('slideNumber', { n: slide.index + 1 });
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={trigger}
          size="icon-sm"
          variant="ghost"
          aria-label={t('slideActions', { name: label })}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <DotsThreeIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-(--radix-dropdown-menu-content-available-height) min-w-56 overflow-y-auto"
        onCloseAutoFocus={(e) => focusCurrentThumb(e, trigger.current)}
      >
        <SlideMenuItems slide={slide} parts={DROPDOWN} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Right-click on a thumbnail: the same items (Copy and Copy link only in a read-only deck). A
 * slide outside the selection becomes the selection first, as a click would make it.
 */
export function SlideContextMenu({ slide, children }: { slide: SlideInfo; children: ReactNode }) {
  const store = useDeckStore();
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (!open) return;
      const s = store.getState();
      if (s.selection.slides.includes(slide.id)) return;
      s.goTo(slide.id);
      s.selectSlides([slide.id]);
    },
    [store, slide.id],
  );
  const area = useRef<HTMLSpanElement>(null);
  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild ref={area}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        className="min-w-56"
        onCloseAutoFocus={(e) => focusCurrentThumb(e, area.current)}
      >
        <SlideMenuItems slide={slide} parts={CONTEXT} />
      </ContextMenuContent>
    </ContextMenu>
  );
}
