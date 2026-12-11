import type { ComponentProps } from 'react';
import type { Drive, DriveEntry } from '@kortix/sdk';
import { createFilesStore, FilesStoreProvider } from '@kortix/ui/internal/stores/files-store';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';

const win = new Window();
Object.defineProperty(globalThis, 'window', { value: win, configurable: true });
Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
let entries: DriveEntry[] = [];
const folderEntries = new Map<string, DriveEntry[]>();
let status = { isLoading: false, isError: false, isSuccess: true, isFetching: false };
const { getFileIcon } =
  await import('../../../../../packages/ui/src/files/project/components/file-icon');
// Keep whatever the registry holds (the real barrel, or an earlier file's
// mock) and re-add this graph's stubs: bun freezes a mocked module's static
// export shape at the first `mock.module` in the process, so the first
// registrant must spread the real barrel for later graphs to link.
const files = await import('@kortix/ui/files');
mock.module('@kortix/ui/files', () => ({
  ...files,
  getFileIcon,
  useDriveFolder: (_: string, path: string) => ({ data: { entries: path === '/' ? entries : folderEntries.get(path) ?? [] }, ...status, refetch: () => {} }),
}));
const store = createFilesStore();
const { createRoot } = await import('react-dom/client');
const { DriveFolderTree } = await import('./drive-folder-tree');
const drive: Drive = {
  driveId: 'synthetic-drive',
  accountId: 'synthetic-account',
  projectId: 'synthetic-project',
  kind: 'project',
  name: 'Test drive',
  sizeBytes: 0,
  sizeLimitBytes: null,
  fileCount: 0,
  lastChangeAt: null,
  createdAt: '',
  updatedAt: '',
  access: 'manage',
  personalFolder: null,
  sharedDrives: true,
};
let root: ReturnType<typeof createRoot> | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  folderEntries.clear();
  status = { isLoading: false, isError: false, isSuccess: true, isFetching: false };
  store.getState().goBackToBrowser();
});
function entry(name: string, type: DriveEntry['type']): DriveEntry {
  return { name, path: `/${name}`, type, size: 0, mtime: 0, access: 'manage' };
}
async function render(items: DriveEntry[], state = status, client = new QueryClient(), currentDrive = drive, repo?: ComponentProps<typeof DriveFolderTree>['repo']) {
  status = state;
  entries = items;
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <FilesStoreProvider store={store}>
          <DriveFolderTree drive={currentDrive} path="/" onOpen={() => {}} repo={repo} />
        </FilesStoreProvider>
      </QueryClientProvider>,
    ),
  );
}
test('a folder containing only files retains its collapse control', async () => {
  folderEntries.set('/Folder', [{ ...entry('notes.txt', 'file'), path: '/Folder/notes.txt' }]);
  await render([entry('Folder', 'dir')]);
  const toggle = document.querySelector<HTMLButtonElement>('button[aria-label="Open Folder"]');
  await act(async () => toggle?.click());
  expect(document.querySelector('button[title="notes.txt"]')).not.toBeNull();
  expect(toggle?.getAttribute('aria-expanded')).toBe('true');
  await act(async () => toggle?.click());
  expect(document.querySelector('button[title="notes.txt"]')).toBeNull();
});
test('mixed directories show folders before alphabetically ordered visible files', async () => {
  await render([
    entry('z.txt', 'file'),
    entry('a.txt', 'file'),
    entry('Folder', 'dir'),
    entry('.hidden', 'file'),
  ]);
  const names = Array.from(
    document.querySelectorAll('nav button[title]'),
    (button) => button.getAttribute('title'),
  );
  expect(names).toEqual(['Folder', 'a.txt', 'z.txt']);
});
test('empty directories do not claim they can expand', async () => {
  await render([]);
  expect(document.querySelector('button[aria-expanded]')).toBeNull();
});

test('selecting a file opens the shared preview with its sibling file list', async () => {
  await render([entry('a.txt', 'file'), entry('b.txt', 'file')]);
  const file = document.querySelector<HTMLButtonElement>('button[title="b.txt"]');
  await act(async () => file?.click());
  expect(store.getState().selectedFilePath).toBe('/b.txt');
  expect(store.getState().filePathList).toEqual(['/a.txt', '/b.txt']);
  expect(store.getState().currentFileIndex).toBe(1);
  expect(store.getState().view).toBe('viewer');
});

test('Users groups people and disambiguates names without merging identities', async () => {
  const person = entry('Sample Person', 'dir');
  folderEntries.set('/Users', [
    { ...person, path: '/Users/sample.a' },
    { ...person, path: '/Users/sample.b' },
  ]);
  await render([entry('Company', 'dir'), entry('Users', 'dir')]);
  const names = () => [...document.querySelectorAll('nav button[title]')].map((b) => b.getAttribute('title'));
  expect(names()).toEqual(['Company', 'Users']);
  const expand = document.querySelector<HTMLButtonElement>('button[aria-label="Open Users"]');
  await act(async () => expand?.click());
  expect(names()).toEqual(['Company', 'Users', 'Sample Person (sample.a)', 'Sample Person (sample.b)']);
});

for (const state of [
  { isLoading: true, isError: false, isSuccess: false, isFetching: true },
  { isLoading: false, isError: true, isSuccess: false, isFetching: false },
]) {
  test(`unknown root does not hide navigation: ${JSON.stringify(state)}`, async () => {
    await render([], state);
    expect(document.querySelector('nav')?.textContent).toContain('All files');
  });
}

test('members see one navigation without a separate share shelf or unrelated folders', async () => {
  const client = new QueryClient();
  const person = { ...entry('Sample Person', 'dir'), path: '/Users/sample', access: 'write' as const };
  client.setQueryData(qk.drives.files(drive.driveId, '/Users'), { entries: [person], access: 'none' });
  await render([entry('Users', 'dir'), entry('Marketing', 'dir')], status, client, {
    ...drive, personalFolder: person.path, access: 'none', sharedWithMe: [{ path: '/Marketing', access: 'read' }],
  });
  const nav = document.querySelector('nav');
  expect(nav?.textContent).toContain('My files');
  expect(nav?.textContent).toContain('Users');
  expect(nav?.textContent).not.toContain('Company');
  expect(nav?.textContent).not.toContain('Repo');
  expect(nav?.querySelectorAll('button[title="Marketing"]')).toHaveLength(1);
});


test('Repo is an optional source in the same navigation and opens independently', async () => {
  const onOpen = mock(() => {});
  await render([entry('Marketing', 'dir')], status, new QueryClient(), drive, { active: true, onOpen });
  const row = Array.from(document.querySelectorAll('nav button')).find((button) => button.textContent === 'Repo');
  expect(row?.getAttribute('aria-current')).toBe('location');
  if (!(row instanceof window.HTMLButtonElement)) throw new Error('Missing Repo button');
  await act(async () => row.click());
  expect(onOpen).toHaveBeenCalledTimes(1);
});

test('a private channel folder shows its name once, beside the channel glyph', async () => {
  await render([{ ...entry('#synthetic-channel', 'dir'), path: '/Channels/synthetic-id' }]);
  const names = [...document.querySelectorAll('nav button[title]')].map((b) => b.getAttribute('title'));
  expect(names).toEqual(['synthetic-channel']);
});

async function show(path: string, opts: { repo?: ComponentProps<typeof DriveFolderTree>['repo']; currentDrive?: Drive } = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <FilesStoreProvider store={store}>
          <DriveFolderTree drive={opts.currentDrive ?? drive} path={path} onOpen={() => {}} repo={opts.repo} />
        </FilesStoreProvider>
      </QueryClientProvider>,
    ),
  );
}
/** Every row the tree marks, by its name. */
const marked = () => [...document.querySelectorAll('nav [aria-current]')].map((b) => b.getAttribute('title') ?? b.textContent);

test('one row is marked: the previewed file while its row is in view, else the folder being browsed', async () => {
  folderEntries.set('/A', [{ ...entry('a.txt', 'file'), path: '/A/a.txt' }]);
  folderEntries.set('/B', [{ ...entry('b.txt', 'file'), path: '/B/b.txt' }]);
  entries = [entry('A', 'dir'), entry('B', 'dir')];
  await show('/A');
  expect(marked()).toEqual(['A']);
  // A file under the folder in view.
  await act(async () => document.querySelector<HTMLButtonElement>('button[title="a.txt"]')?.click());
  expect(marked()).toEqual(['a.txt']);
  // A file in another, expanded folder: only the file.
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Open B"]')?.click());
  await act(async () => store.getState().openFileWithList('/B/b.txt', ['/B/b.txt'], 0));
  expect(marked()).toEqual(['b.txt']);
  // Its folder collapsed: the row is gone, so the folder being browsed is marked.
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Close B"]')?.click());
  expect(marked()).toEqual(['A']);
  // The preview closed.
  await act(async () => store.getState().goBackToBrowser());
  expect(marked()).toEqual(['A']);
});

test('a file the grid opens by relative path, or one inside a flattened channel drive, is the marked row', async () => {
  folderEntries.set('/A', [{ ...entry('a.txt', 'file'), path: '/A/a.txt' }]);
  folderEntries.set('/Channels/c1', [{ ...entry('x.txt', 'file'), path: '/Channels/c1/x.txt' }]);
  // `useHeldDrives` puts a channel's drive straight under All files: no `/Channels` row.
  entries = [entry('A', 'dir'), { ...entry('#chan', 'dir'), path: '/Channels/c1' }];
  await show('/A');
  await act(async () => store.getState().openFileWithList('A/a.txt', ['A/a.txt'], 0));
  expect(marked()).toEqual(['a.txt']);
  await act(async () => store.getState().goBackToBrowser());
  await act(async () => root?.unmount());
  await show('/');
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Open chan"]')?.click());
  await act(async () => document.querySelector<HTMLButtonElement>('button[title="x.txt"]')?.click());
  expect(marked()).toEqual(['x.txt']);
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Close chan"]')?.click());
  expect(marked()).toEqual(['All files']);
});

test('a previewed file that leaves its folder listing hands the mark back to the folder', async () => {
  entries = [entry('A', 'dir')];
  folderEntries.set('/A', [{ ...entry('a.txt', 'file'), path: '/A/a.txt' }, { ...entry('b.txt', 'file'), path: '/A/b.txt' }]);
  await show('/A');
  await act(async () => document.querySelector<HTMLButtonElement>('button[title="a.txt"]')?.click());
  expect(marked()).toEqual(['a.txt']);
  // A refresh: someone else moved a.txt away while its preview stays open.
  folderEntries.set('/A', [{ ...entry('b.txt', 'file'), path: '/A/b.txt' }]);
  await act(async () => root?.render(
    <QueryClientProvider client={new QueryClient()}>
      <FilesStoreProvider store={store}>
        <DriveFolderTree drive={drive} path="/A" onOpen={() => {}} />
      </FilesStoreProvider>
    </QueryClientProvider>,
  ));
  expect(document.querySelector('button[title="a.txt"]')).toBeNull();
  expect(marked()).toEqual(['A']);
});

for (const [label, folder, holderRow] of [
  ['a folder', '/A', entry('A', 'dir')],
  ['a flattened channel drive', '/Channels/c1', { ...entry('#chan', 'dir'), path: '/Channels/c1' }],
] as const) {
  test(`a previewed file whose ancestor leaves the tree hands the mark back to All files: ${label}`, async () => {
    entries = [holderRow];
    folderEntries.set(folder, [{ ...entry('a.txt', 'file'), path: `${folder}/a.txt` }]);
    await show('/');
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label^="Open "]')?.click());
    await act(async () => document.querySelector<HTMLButtonElement>('button[title="a.txt"]')?.click());
    expect(marked()).toEqual(['a.txt']);
    // A refresh drops the folder from All files; its own listing stays cached.
    entries = [];
    await act(async () => root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <FilesStoreProvider store={store}>
          <DriveFolderTree drive={drive} path="/" onOpen={() => {}} />
        </FilesStoreProvider>
      </QueryClientProvider>,
    ));
    expect(document.querySelector('button[title="a.txt"]')).toBeNull();
    expect(marked()).toEqual(['All files']);
  });
}

test('Repo open marks only Repo; your own folder is marked once, on My files', async () => {
  folderEntries.set('/Users', [{ ...entry('me', 'dir'), path: '/Users/me' }]);
  entries = [entry('Users', 'dir')];
  await show('/Users/me', { currentDrive: { ...drive, personalFolder: '/Users/me' } });
  expect(marked()).toEqual(['My files']);
  await act(async () => root?.unmount());
  await show('/Users/me', { currentDrive: { ...drive, personalFolder: '/Users/me' }, repo: { active: true, onOpen: () => {} } });
  expect(marked()).toEqual(['Repo']);
});
