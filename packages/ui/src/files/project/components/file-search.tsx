'use client';

import { useTranslations } from '../../../i18n';

import { Button } from '../../../primitives/button';
import { FLOATING_PANEL_SURFACE } from '../../../primitives/menu-recipe';
import { Switch } from '../../../primitives/switch';
import { useFilesStore } from '../../../internal/stores/files-store';
import { cn } from '../../../lib/utils';
import {
  FolderSimpleIcon as Folder,
  MagnifyingGlassIcon as Search,
  XIcon as X,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useFileExplorerSource, type FileExplorerSource } from '../explorer-source';
import { getFileIcon } from './file-icon';

const NAME_LIMIT = 30;
const CONTENT_LIMIT = 50;

/** A filename hit, or a content hit with the line it matched. */
interface SearchItem {
  key: string;
  path: string;
  line?: { number: number; text: string };
}

/** Stand-in for a source without content search: a hook that never fetches. */
const useNoContentSearch: NonNullable<FileExplorerSource['useFileContentSearch']> = () => ({
  data: undefined,
  isLoading: false,
  error: null,
});

export function FileSearch() {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedRow, setSelectedRow] = useState(0);
  // Search file contents (`git grep`) instead of names, where the source can.
  const [contentMode, setContentMode] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closeSearch = useFilesStore((s) => s.closeSearch);
  const openFile = useFilesStore((s) => s.openFile);
  const navigateToPath = useFilesStore((s) => s.navigateToPath);

  // Debounce the query. A new search starts on its first row: here, never on
  // a new `results` array, which a source may hand back on every render.
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(query);
      setSelectedRow(0);
    }, 200);
    return () => clearTimeout(timer);
  }, [query]);

  // Auto-focus on mount
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const source = useFileExplorerSource();
  const canSearchContents = !!source.capabilities.contentSearch;
  const searchContents = canSearchContents && contentMode;
  const useFileContentSearch = source.useFileContentSearch ?? useNoContentSearch;
  const nameSearch = source.useFileSearch(debouncedQuery, {
    limit: NAME_LIMIT,
    enabled: debouncedQuery.length > 0 && !searchContents,
  });
  const contentSearch = useFileContentSearch(debouncedQuery, {
    limit: CONTENT_LIMIT,
    enabled: debouncedQuery.length > 0 && searchContents,
  });
  const { isLoading, error } = searchContents ? contentSearch : nameSearch;
  const limit = searchContents ? CONTENT_LIMIT : NAME_LIMIT;

  const results = useMemo<SearchItem[] | undefined>(() => {
    if (searchContents) {
      return contentSearch.data?.map((match) => ({
        key: `${match.path}:${match.lineNumber}`,
        path: match.path,
        line: { number: match.lineNumber, text: match.lineText },
      }));
    }
    return nameSearch.data?.map((path) => ({ key: path, path }));
  }, [searchContents, contentSearch.data, nameSearch.data]);
  // The same query can come back with fewer rows: never point past the last one.
  const selectedIndex = Math.min(selectedRow, Math.max((results?.length ?? 0) - 1, 0));

  const handleSelect = useCallback(
    (item: SearchItem) => {
      if (item.path.endsWith('/')) {
        navigateToPath(item.path.slice(0, -1));
      } else {
        openFile(item.path, item.line?.number);
      }
      closeSearch();
    },
    [openFile, navigateToPath, closeSearch],
  );

  // Scroll the item at the given index into view within the list container
  const scrollItemIntoView = useCallback((index: number) => {
    const container = listRef.current;
    if (!container) return;
    const items = container.querySelectorAll('[data-search-item]');
    items[index]?.scrollIntoView({ block: 'nearest' });
  }, []);

  // Handle keyboard navigation directly on the input
  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeSearch();
        return;
      }

      if (!results || results.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = selectedIndex < results.length - 1 ? selectedIndex + 1 : 0;
        setSelectedRow(next);
        // Use requestAnimationFrame so the DOM has updated before scrolling
        requestAnimationFrame(() => scrollItemIntoView(next));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const next = selectedIndex > 0 ? selectedIndex - 1 : results.length - 1;
        setSelectedRow(next);
        requestAnimationFrame(() => scrollItemIntoView(next));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (results[selectedIndex]) {
          handleSelect(results[selectedIndex]);
        }
      }
    },
    [closeSearch, results, selectedIndex, handleSelect, scrollItemIntoView],
  );

  const listId = useId();
  // Names the field and its list (the placeholder alone is no name).
  const prompt = tHardcodedUi.raw(
    searchContents
      ? 'featuresProjectFilesComponentsFileSearch.searchContentsPlaceholder'
      : 'featuresProjectFilesComponentsFileSearch.line109JsxAttrPlaceholderSearchFiles',
  );
  const optionId = (index: number) => `${listId}-${index}`;
  const status = (message: string, role?: 'status') => (
    <div role={role} className="text-muted-foreground px-3 py-6 text-center text-sm">
      {message}
    </div>
  );

  return (
    // Over the listing and its previews, under the header row (`pt-12`) that
    // holds its button: a click outside closes, nothing dims or blurs them.
    // The panel is the popover surface, opaque in both themes.
    <div
      role="presentation"
      className="absolute inset-0 z-50 px-2 pt-12 pb-2"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeSearch();
        else e.stopPropagation();
      }}
    >
      <div className={cn(FLOATING_PANEL_SURFACE, 'mx-auto flex max-h-full w-full max-w-lg flex-col overflow-hidden shadow-md')}>
        <div className="border-border flex h-11 shrink-0 items-center gap-2 border-b ps-3 pe-1.5">
          <Search aria-hidden className="text-muted-foreground size-4 shrink-0" />
          <input
            type="text"
            ref={inputRef}
            role="combobox"
            aria-expanded={!!results?.length}
            aria-controls={listId}
            aria-activedescendant={results?.[selectedIndex] ? optionId(selectedIndex) : undefined}
            aria-autocomplete="list"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleInputKeyDown}
            aria-label={prompt}
            placeholder={prompt}
            className="placeholder:text-muted-foreground h-full min-w-0 flex-1 bg-transparent text-base outline-none md:text-sm"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={closeSearch}
            aria-label={tI18nHardcoded.raw(
              'autoFeaturesProjectFilesComponentsFileSearchJsxAttrAriaLabel732c1816',
            )}
          >
            <X />
          </Button>
        </div>

        {canSearchContents && (
          <div className="border-border shrink-0 border-b px-3 py-2">
            <Switch
              label={tHardcodedUi.raw('featuresProjectFilesComponentsFileSearch.searchContents')}
              aria-label={tHardcodedUi.raw(
                'featuresProjectFilesComponentsFileSearch.searchContents',
              )}
              checked={contentMode}
              onCheckedChange={(checked) => {
                setContentMode(checked);
                setSelectedRow(0);
                inputRef.current?.focus();
              }}
            />
          </div>
        )}

        <div ref={listRef} id={listId} role="listbox" aria-label={prompt} className="min-h-0 overflow-y-auto p-1 sm:max-h-80">
          {debouncedQuery.length === 0 &&
            status(
              tHardcodedUi.raw(
                searchContents
                  ? 'featuresProjectFilesComponentsFileSearch.typeToSearchContents'
                  : 'featuresProjectFilesComponentsFileSearch.line124JsxTextTypeToSearchFiles',
              ),
            )}

          {isLoading && debouncedQuery.length > 0 && status(tI18nHardcoded.raw('i18nComplete.text78c9d9f6ace0'))}

          {Boolean(error) && debouncedQuery.length > 0 && status(tHardcodedUi.raw('i18nComplete.text0c953ab32c60'), 'status')}

          {results &&
            results.length === 0 &&
            debouncedQuery.length > 0 &&
            status(
              tHardcodedUi.raw(
                searchContents
                  ? 'featuresProjectFilesComponentsFileSearch.noMatchingLines'
                  : 'featuresProjectFilesComponentsFileSearch.line136JsxTextNoFilesFound',
              ),
            )}

          {results?.map((item, index) => {
            const isDir = item.path.endsWith('/');
            const path = isDir ? item.path.slice(0, -1) : item.path;
            const cut = path.lastIndexOf('/');
            const name = path.slice(cut + 1);
            // The folder it sits in: the name is already on the row.
            const where = path.slice(0, cut).replace(/^\//, '');
            const selected = index === selectedIndex;
            return (
              <button
                key={item.key}
                id={optionId(index)}
                type="button"
                role="option"
                aria-selected={selected}
                tabIndex={-1}
                data-search-item
                onClick={() => handleSelect(item)}
                onMouseEnter={() => setSelectedRow(index)}
                className={cn(
                  'flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left text-sm',
                  selected && 'bg-hover',
                )}
              >
                <span className="flex w-full min-w-0 items-center gap-2">
                  {isDir ? (
                    <Folder aria-hidden className="text-muted-foreground size-4 shrink-0" />
                  ) : (
                    getFileIcon(name, { className: 'text-muted-foreground size-4 shrink-0' })
                  )}
                  {/* The name keeps at least half the row; its folder takes what is left. */}
                  <span className="text-foreground min-w-1/2 truncate">{name}</span>
                  {where ? (
                    <span className="text-muted-foreground min-w-0 flex-1 truncate ps-2 text-end text-xs">{where}</span>
                  ) : null}
                </span>
                {item.line && (
                  <span className="text-muted-foreground flex w-full min-w-0 gap-2 ps-6 font-mono text-xs">
                    <span className="shrink-0 tabular-nums">{item.line.number}</span>
                    <span className="truncate">{item.line.text}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {results && results.length >= limit && (
          <div className="text-muted-foreground border-border shrink-0 border-t px-3 py-2 text-xs">
            {tHardcodedUi('featuresProjectFilesComponentsFileSearch.firstMatches', {
              value0: limit,
            })}
          </div>
        )}
      </div>
    </div>
  );
}
