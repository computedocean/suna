import { describe, expect, jest, test } from 'bun:test';
import { IntlTestProvider } from '../../../test-utils/intl';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create } from 'react-test-renderer';

import { createFilesStore, FilesStoreProvider } from '../../../internal/stores/files-store';
import { FileExplorerSourceProvider, type FileExplorerSource } from '../explorer-source';
import { FileSearch } from './file-search';
import { isPartialListing, LoadMoreRow } from './load-more-row';

/**
 * KRTX-1723. `apps/web` has no DOM test environment (see
 * `drive-toolbar.test.tsx`), so these render statically: the first paint of
 * the search overlay and the listing footer.
 */
const messages = {
  hardcodedUi: {
    i18nComplete: { text0c953ab32c60: 'Something went wrong.' },
    featuresProjectFilesComponentsFileSearch: { searchContents: 'Search contents' },
    featuresProjectFilesComponentsDriveListView: {
      loadMoreItems: 'Load more items',
      loadMoreFailed: 'Could not load more items. Try again.',
      partialSortNote: 'Showing {value0} items. Sorting applies once every item is loaded.',
      showingFirstItems: 'Showing the first {value0} items',
    },
  },
};

function render(node: ReactNode) {
  return renderToStaticMarkup(
    <IntlTestProvider locale="en" messages={messages} onError={() => {}}>
      {node}
    </IntlTestProvider>,
  );
}

const idle = () => ({ data: undefined, isLoading: false, error: null });

function source(contentSearch: boolean): FileExplorerSource {
  return {
    capabilities: { write: false, search: true, hiddenToggle: false, gitStatusChip: false, contentSearch },
    useFileSearch: idle,
    useFileContentSearch: contentSearch ? idle : undefined,
  } as unknown as FileExplorerSource;
}

describe('FileSearch', () => {
  test('a source that searches contents offers the "Search contents" switch', () => {
    const html = render(
      <FileExplorerSourceProvider value={source(true)}>
        <FileSearch />
      </FileExplorerSourceProvider>,
    );
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-label="Search contents"');
    expect(html).toContain('aria-checked="false"');
  });

  test('a source without content search shows no switch', () => {
    const html = render(
      <FileExplorerSourceProvider value={source(false)}>
        <FileSearch />
      </FileExplorerSourceProvider>,
    );
    expect(html).not.toContain('role="switch"');
  });
});

test('a failed search says so instead of showing no results', async () => {
  jest.useFakeTimers();
  const failing: FileExplorerSource = { ...source(false), useFileSearch: (q) => ({ data: undefined, isLoading: false, error: q ? new Error('search failed') : null }) };
  let tree = create(<></>);
  await act(async () => { tree = create(
    <IntlTestProvider locale="en" messages={messages} onError={() => {}}>
      <FileExplorerSourceProvider value={failing}>
        <FileSearch />
      </FileExplorerSourceProvider>
    </IntlTestProvider>,
  ); });
  await act(async () => tree.root.findByType('input').props.onChange({ target: { value: 'notes' } }));
  await act(async () => { jest.advanceTimersByTime(200); });
  expect(JSON.stringify(tree.toJSON())).toContain('Something went wrong.');
  jest.useRealTimers();
});

test('arrow keys move the selection when a source answers with a new array on every render', async () => {
  jest.useFakeTimers();
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  // A fresh array each call, like a hook that maps its query result inline.
  const unstable: FileExplorerSource = {
    ...source(false),
    useFileSearch: (q) => ({ data: q ? ['/a/one.txt', '/a/two.txt', '/a/three.txt'] : undefined, isLoading: false, error: null }),
  };
  const store = createFilesStore();
  let tree = create(<></>);
  await act(async () => { tree = create(
    <IntlTestProvider locale="en" messages={messages} onError={() => {}}>
      <FilesStoreProvider store={store}>
        <FileExplorerSourceProvider value={unstable}>
          <FileSearch />
        </FileExplorerSourceProvider>
      </FilesStoreProvider>
    </IntlTestProvider>,
  ); });
  const input = () => tree.root.findByType('input');
  await act(async () => input().props.onChange({ target: { value: 't' } }));
  await act(async () => { jest.advanceTimersByTime(200); });
  const selected = () => tree.root.findAll((n) => n.props.role === 'option' && n.props['aria-selected'] === true).map((n) => n.props.id);
  const options = () => tree.root.findAll((n) => n.type === 'button' && n.props.role === 'option').map((n) => n.props.id);
  expect(selected()).toEqual([options()[0]]);
  // The field and its list carry a name; the list is the one the field controls.
  const listbox = tree.root.find((n) => n.props.role === 'listbox');
  expect(input().props['aria-label']).toBeTruthy();
  expect(listbox.props['aria-label']).toBe(input().props['aria-label']);
  expect(input().props['aria-controls']).toBe(listbox.props.id);
  await act(async () => input().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  await act(async () => input().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  expect(selected()).toEqual([options()[2]]);
  expect(input().props['aria-activedescendant']).toBe(options()[2]);
  // Enter opens the selected file, not the first one.
  await act(async () => input().props.onKeyDown({ key: 'Enter', preventDefault() {} }));
  expect(store.getState().selectedFilePath).toBe('/a/three.txt');
  expect(store.getState().view).toBe('viewer');
  await act(async () => input().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  expect(selected()).toEqual([options()[0]]);
  // A new query starts on its first row again.
  await act(async () => input().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  await act(async () => input().props.onChange({ target: { value: 'tw' } }));
  await act(async () => { jest.advanceTimersByTime(200); });
  expect(selected()).toEqual([options()[0]]);
  // An arrow pressed while the next query waits out its debounce moves the old rows;
  // the new results still start on their first row.
  await act(async () => input().props.onChange({ target: { value: 'two' } }));
  await act(async () => input().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  await act(async () => { jest.advanceTimersByTime(200); });
  expect(selected()).toEqual([options()[0]]);
  globalThis.requestAnimationFrame = raf;
  jest.useRealTimers();
});

test('the same query coming back with fewer rows keeps a valid selection', async () => {
  jest.useFakeTimers();
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  let hits = ['/a/one.txt', '/a/two.txt', '/a/three.txt'];
  const shrinking: FileExplorerSource = {
    ...source(false),
    useFileSearch: (q) => ({ data: q ? hits : undefined, isLoading: false, error: null }),
  };
  const ui = () => (
    <IntlTestProvider locale="en" messages={messages} onError={() => {}}>
      <FileExplorerSourceProvider value={shrinking}>
        <FileSearch />
      </FileExplorerSourceProvider>
    </IntlTestProvider>
  );
  let tree = create(<></>);
  await act(async () => { tree = create(ui()); });
  const input = () => tree.root.findByType('input');
  await act(async () => input().props.onChange({ target: { value: 't' } }));
  await act(async () => { jest.advanceTimersByTime(200); });
  await act(async () => input().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  await act(async () => input().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  // A refresh of the same query returns one row.
  hits = ['/a/one.txt'];
  await act(async () => tree.update(ui()));
  const options = tree.root.findAll((n) => n.type === 'button' && n.props.role === 'option');
  expect(options.map((n) => n.props['aria-selected'])).toEqual([true]);
  expect(input().props['aria-activedescendant']).toBe(options[0]?.props.id);
  globalThis.requestAnimationFrame = raf;
  jest.useRealTimers();
});

describe('LoadMoreRow', () => {
  const fetchNextPage = async () => undefined;

  test('a listing with more pages ends in "Load more items"', () => {
    const html = render(<LoadMoreRow listing={{ hasNextPage: true, fetchNextPage }} />);
    expect(html).toContain('Load more items');
    expect(html).not.toContain('disabled=""');
  });

  test('the button is disabled while the next page loads', () => {
    const html = render(
      <LoadMoreRow listing={{ hasNextPage: true, fetchNextPage, isFetchingNextPage: true }} />,
    );
    expect(html).toContain('disabled=""');
  });

  test('a complete listing, or one that cannot page, renders nothing', () => {
    expect(render(<LoadMoreRow listing={{ hasNextPage: false, fetchNextPage }} />)).toBe('');
    expect(render(<LoadMoreRow listing={{}} />)).toBe('');
  });

  test('a partial listing says how many items show and that sorting waits for the rest', () => {
    const html = render(
      <LoadMoreRow listing={{ data: new Array(500).fill(null), hasNextPage: true, fetchNextPage }} />,
    );
    expect(html).toContain('Showing 500 items. Sorting applies once every item is loaded.');
    expect(html).not.toContain('role="alert"');
  });

  test('a failed "Load more" says so above the button, which retries it', () => {
    const html = render(
      <LoadMoreRow listing={{ hasNextPage: true, fetchNextPage, nextPageError: new Error('503') }} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not load more items. Try again.');
    expect(html).toContain('Load more items');
    expect(html).not.toContain('disabled=""');
    // While the retry runs, the busy button replaces the old failure.
    const retrying = render(
      <LoadMoreRow
        listing={{ hasNextPage: true, fetchNextPage, nextPageError: new Error('503'), isFetchingNextPage: true }}
      />,
    );
    expect(retrying).not.toContain('role="alert"');
  });

  test('a folder an older API cut, with no next page, says it shows only the first items', () => {
    const html = render(<LoadMoreRow listing={{ data: new Array(5000).fill(null), truncated: true }} />);
    expect(html).toContain('Showing the first 5000 items');
    expect(html).not.toContain('Load more items');
  });

  test('a listing is partial while it has a next page or is cut', () => {
    expect(isPartialListing({ hasNextPage: true })).toBe(true);
    expect(isPartialListing({ truncated: true })).toBe(true);
    expect(isPartialListing({ hasNextPage: false, truncated: false })).toBe(false);
    expect(isPartialListing({})).toBe(false);
  });
});
