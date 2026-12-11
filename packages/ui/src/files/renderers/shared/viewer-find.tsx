'use client';

import {
  CaretDownIcon as Next,
  CaretUpIcon as Previous,
  MagnifyingGlassIcon as Search,
} from '@phosphor-icons/react';
import type * as React from 'react';

import { useTranslations } from '../../../i18n';
import { Button } from '../../../primitives/button';
import { Hint } from '../../../primitives/hint';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../../primitives/input-group';
import { Popover, PopoverContent, PopoverTrigger } from '../../../primitives/popover';

/**
 * Find in a document preview (PDF, CSV, XLSX): one row on the popover's own
 * opaque surface. The field with its clear, the match count, then previous
 * and next. Enter goes to the next match, Shift+Enter to the previous one,
 * Escape closes. The viewer owns the search; this owns only how it looks.
 */
export function ViewerFind({
  label,
  draft,
  onDraftChange,
  onEnter,
  onClear,
  total,
  activeIndex,
  busy,
  detail,
  onStep,
  disabled,
}: {
  /** "Search document", "Search table": the button's name and the placeholder. */
  label: string;
  draft: string;
  onDraftChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  /** Enter in the field; `backwards` with Shift. */
  onEnter: (backwards: boolean) => void;
  onClear: () => void;
  total: number;
  activeIndex: number;
  busy: boolean;
  /** Where the current match is, e.g. a sheet and cell. */
  detail?: React.ReactNode;
  onStep: (direction: 1 | -1) => void;
  disabled: boolean;
}) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const query = draft.trim();
  return (
    <Popover>
      <Hint label={label} side="bottom">
        {/* The span keeps the hint on a disabled trigger. */}
        <span className="inline-flex">
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="icon" aria-label={label} disabled={disabled}>
              <Search />
            </Button>
          </PopoverTrigger>
        </span>
      </Hint>
      <PopoverContent align="end" className="w-80 max-w-[calc(100vw-1rem)] p-1.5">
        <div role="search" className="flex items-center gap-1">
          <InputGroupSearch className="min-w-0 flex-1">
            <InputGroupSearchIcon>
              <Search />
            </InputGroupSearchIcon>
            <InputGroupSearchInput
              autoFocus
              aria-label={label}
              placeholder={label}
              value={draft}
              onChange={onDraftChange}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                onEnter(event.shiftKey);
              }}
              className="pe-9"
            />
            {draft ? <InputGroupSearchClear aria-label={t.raw('text83b12c2216ef')} onClick={onClear} /> : null}
          </InputGroupSearch>
          <span aria-live="polite" className="text-muted-foreground min-w-12 shrink-0 text-center text-xs tabular-nums">
            {total ? (
              <>
                <span className="text-foreground">{activeIndex + 1}</span>/{total}
              </>
            ) : busy ? (
              t.raw('textc31723ab3302')
            ) : query ? (
              t.raw('text2df01a03ff43')
            ) : null}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t.raw('text965bc32426d7')}
            disabled={busy || total === 0}
            onClick={() => onStep(-1)}
          >
            <Previous />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t.raw('textbf56a193cb9f')}
            disabled={busy || total === 0}
            onClick={() => onStep(1)}
          >
            <Next />
          </Button>
        </div>
        {detail ? <div className="text-muted-foreground truncate ps-9 pe-2 pt-1 text-xs">{detail}</div> : null}
      </PopoverContent>
    </Popover>
  );
}
