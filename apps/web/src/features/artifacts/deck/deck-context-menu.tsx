'use client';

/**
 * Right-click on the stage: the selected elements' actions. The overlay selects the element
 * under the pointer first (when it is not selected already), so the menu always acts on what
 * the outline shows.
 */

import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
} from '@kortix/ui/context-menu';
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowLineDownIcon,
  ArrowLineUpIcon,
  ArrowUpIcon,
  ClipboardTextIcon,
  CopyIcon,
  CopySimpleIcon,
  ImageIcon,
  ScissorsIcon,
  SelectionAllIcon,
  SelectionSlashIcon,
  SparkleIcon,
  TableIcon,
  TrashIcon,
} from '@phosphor-icons/react';

import { useContext } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useModKey } from '../doc-chrome';
import { DeckAskContext } from './deck-ask';
import type { TableOp } from './deck-insert';
import type { ReorderDirection } from './deck-model';

export interface ElementActions {
  cut(): void;
  copy(): void;
  paste(inPlace: boolean): void;
  duplicate(): void;
  remove(): void;
  reorder(direction: ReorderDirection): void;
  group(): void;
  ungroup(): void;
  ask(): void;
  /** A row or column edit at the cell under the pointer, or `delete` the whole table. */
  table(op: TableOp | 'delete'): void;
  /** Pick a file for the selected image: the same box, the new picture. */
  replaceImage(): void;
}

export interface ElementMenuState {
  /** Elements are selected. */
  any: boolean;
  /** Two or more siblings are selected. */
  canGroup: boolean;
  /** A group is selected. */
  canUngroup: boolean;
  /** One table is selected (or being edited). */
  table: boolean;
  /** One uploaded or linked image is selected. */
  image: boolean;
  editable: boolean;
}

export function ElementContextMenu({
  actions,
  state,
  onCloseAutoFocus,
}: {
  actions: ElementActions;
  state: ElementMenuState;
  onCloseAutoFocus?: (e: Event) => void;
}) {
  const t = useTranslations('artifacts.deck');
  const canAsk = !!useContext(DeckAskContext);
  const mod = useModKey();
  const mac = mod === '⌘';
  const k = (key: string, alt = false, shift = false) =>
    mac
      ? `${alt ? '⌥' : ''}${shift ? '⇧' : ''}⌘${key}`
      : `Ctrl+${shift ? 'Shift+' : ''}${alt ? 'Alt+' : ''}${key}`;
  const { any, canGroup, canUngroup, editable, table, image } = state;
  const edit = editable && any;
  return (
    <ContextMenuContent className="min-w-56" onCloseAutoFocus={onCloseAutoFocus}>
      {table && editable ? (
        <>
          <ContextMenuItem onClick={() => actions.table('rowAbove')}>
            <ArrowUpIcon /> {t('tableRowAbove')}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => actions.table('rowBelow')}>
            <ArrowDownIcon /> {t('tableRowBelow')}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => actions.table('colLeft')}>
            <ArrowLeftIcon /> {t('tableColLeft')}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => actions.table('colRight')}>
            <ArrowRightIcon /> {t('tableColRight')}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => actions.table('deleteRow')}>
            <TrashIcon /> {t('tableDeleteRow')}
          </ContextMenuItem>
          <ContextMenuItem onClick={() => actions.table('deleteCol')}>
            <TrashIcon /> {t('tableDeleteCol')}
          </ContextMenuItem>
          <ContextMenuItem variant="destructive" onClick={() => actions.table('delete')}>
            <TableIcon /> {t('tableDelete')}
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      ) : null}
      {image && editable ? (
        <>
          <ContextMenuItem onClick={actions.replaceImage}>
            <ImageIcon /> {t('replaceImage')}
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      ) : null}
      <ContextMenuItem disabled={!edit} onClick={actions.cut}>
        <ScissorsIcon /> {t('cut')}
        <ContextMenuShortcut>{k('X')}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem disabled={!any} onClick={actions.copy}>
        <CopyIcon /> {t('copy')}
        <ContextMenuShortcut>{k('C')}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem disabled={!editable} onClick={() => actions.paste(false)}>
        <ClipboardTextIcon /> {t('paste')}
        <ContextMenuShortcut>{k('V')}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem disabled={!edit} onClick={actions.duplicate}>
        <CopySimpleIcon /> {t('duplicate')}
        <ContextMenuShortcut>{k('D')}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem variant="destructive" disabled={!edit} onClick={actions.remove}>
        <TrashIcon /> {t('delete')}
        <ContextMenuShortcut>{mac ? '⌫' : 'Del'}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem disabled={!edit} onClick={() => actions.reorder('front')}>
        <ArrowLineUpIcon /> {t('bringToFront')}
        <ContextMenuShortcut>{k(']', true)}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem disabled={!edit} onClick={() => actions.reorder('forward')}>
        <ArrowUpIcon /> {t('bringForward')}
        <ContextMenuShortcut>{k(']')}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem disabled={!edit} onClick={() => actions.reorder('backward')}>
        <ArrowDownIcon /> {t('sendBackward')}
        <ContextMenuShortcut>{k('[')}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem disabled={!edit} onClick={() => actions.reorder('back')}>
        <ArrowLineDownIcon /> {t('sendToBack')}
        <ContextMenuShortcut>{k('[', true)}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem disabled={!editable || !canGroup} onClick={actions.group}>
        <SelectionAllIcon /> {t('group')}
        <ContextMenuShortcut>{k('G')}</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem disabled={!editable || !canUngroup} onClick={actions.ungroup}>
        <SelectionSlashIcon /> {t('ungroup')}
        <ContextMenuShortcut>{k('G', false, true)}</ContextMenuShortcut>
      </ContextMenuItem>
      {canAsk ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={!any} onClick={actions.ask}>
            <SparkleIcon weight="fill" /> {t('askAbout')}
          </ContextMenuItem>
        </>
      ) : null}
    </ContextMenuContent>
  );
}
