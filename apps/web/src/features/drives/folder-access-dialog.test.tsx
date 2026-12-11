// KRTX-2201: the folder-access dialog keyed its form on the grants query's
// `dataUpdatedAt`. Every drive mutation on the Files page invalidates that
// query, so a background refetch while the dialog was open remounted the form
// and threw away the unsaved draft. The draft now lives from the opening until
// the dialog closes or the folder changes; until the person edits, it follows
// the server.
import { afterEach, expect, mock, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { folderAccessQueryOptions } from '@kortix/sdk/react';
import type { FolderAccessView } from '@kortix/sdk';
import { Window } from 'happy-dom';

const win = new Window({ width: 1440, height: 900 });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
  location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  // Base UI dispatches happy-dom's own event classes, not Bun's.
  if (/^[A-Z]/.test(key) && (!(key in globalThis) || key.endsWith('Event'))) {
    Reflect.set(globalThis, key, Reflect.get(win, key));
  }
}

/** What the server answers for a folder; a test edits it between fetches. */
const server = new Map<string, FolderAccessView>();
/** Held fetches: a test resolves them to control when a fetch lands. */
const pending: Array<() => void> = [];
let holdFetches = false;

function view(path: string, agents: string[]): FolderAccessView {
  return {
    path,
    access: 'manage',
    grantable: true,
    grants: agents.map((name) => ({
      grantId: `grant-${path}-${name}`,
      path,
      inherited: false,
      system: false,
      principalType: 'agent',
      principalId: `sa-${name}`,
      label: name,
      level: 'write',
    })),
  };
}

const files = await import('@kortix/ui/files');
mock.module('@kortix/ui/files', () => ({
  ...files,
  // The real query options (key, enabled), with the network replaced.
  useFolderAccess: (driveId: string | null, path: string, enabled = true) =>
    useQuery({
      ...folderAccessQueryOptions(driveId, path, enabled),
      queryFn: () =>
        new Promise<FolderAccessView>((resolve) => {
          const answer = () => {
            const grants = server.get(path);
            if (!grants) throw new Error(`no server answer for ${path}`);
            resolve(structuredClone(grants));
          };
          if (holdFetches) pending.push(answer);
          else answer();
        }),
    }),
  useShareFolder: () => ({ mutateAsync: async () => {} }),
  useUnshareFolder: () => ({ mutateAsync: async () => {} }),
}));
const access = await import('@kortix/ui/access');
mock.module('@kortix/ui/access', () => ({ ...access, PrincipalPicker: () => null }));
mock.module('@kortix/ui/access/access/agent-principals', () => ({
  useProjectAgentIdentities: () => ({ data: [] }),
}));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1' } }),
}));

// After the window exists: react-dom decides at load whether the DOM fires
// `input` events.
const { createRoot } = await import('react-dom/client');
const { FolderAccessDialog } = await import('./folder-access-dialog');
const { FolderAccessPanel } = await import('./folder-access-panel');

// The app's defaults (`react-query-provider.tsx`): a cached copy stays fresh
// for 5 minutes, so an opening with a fresh cache fetches nothing.
const appClient = () => new QueryClient({ defaultOptions: { queries: { staleTime: 5 * 60 * 1000 } } });
let root: Root | null = null;
let client = appClient();

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  client = appClient();
  server.clear();
  pending.length = 0;
  holdFetches = false;
  document.body.innerHTML = '';
});

async function render(path: string, open: boolean) {
  const mounted = (root ??= createRoot(document.body.appendChild(document.createElement('div'))));
  await act(async () =>
    mounted.render(
      <QueryClientProvider client={client}>
        <FolderAccessDialog driveId="drive-1" projectId="project-1" path={path} open={open} onOpenChange={() => {}} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

/** The access panel beside the explorer, for one folder. */
async function renderPanel(path: string) {
  const mounted = (root ??= createRoot(document.body.appendChild(document.createElement('div'))));
  await act(async () =>
    mounted.render(
      <QueryClientProvider client={client}>
        <FolderAccessPanel driveId="drive-1" path={path} onManage={() => {}} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

function button(label: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (node) => node.getAttribute('aria-label') === label || node.textContent?.trim() === label,
  );
}

/** The agents the form lists on the folder, as the draft holds them. */
function listedAgents(): string[] {
  return Array.from(document.querySelectorAll('[role="dialog"] li > span > span.font-medium')).map((label) =>
    (label.textContent ?? '').replace('Agent: ', ''),
  );
}

async function removeAgent(name: string) {
  const remove = button(`Remove access for ${name}`);
  if (!remove) throw new Error(`the form lists no ${name} row`);
  await act(async () => remove.click());
}

test('a refetch while the dialog is open keeps the unsaved draft', async () => {
  server.set('/Sales', view('/Sales', ['scout', 'writer']));
  await render('/Sales', true);
  expect(listedAgents()).toEqual(['scout', 'writer']);

  await removeAgent('scout');
  expect(listedAgents()).toEqual(['writer']);
  expect(button('Save')?.disabled).toBe(false);

  // Any drive mutation on the page (an upload, a delete) refetches the grants.
  const before = client.getQueryState(folderAccessQueryOptions('drive-1', '/Sales').queryKey)?.dataUpdatedAt ?? 0;
  await act(async () => new Promise((resolve) => setTimeout(resolve, 2)));
  await act(async () => client.invalidateQueries());
  await settle();
  const after = client.getQueryState(folderAccessQueryOptions('drive-1', '/Sales').queryKey)?.dataUpdatedAt ?? 0;
  expect(after).toBeGreaterThan(before);

  expect(listedAgents()).toEqual(['writer']);
  expect(button('Save')?.disabled).toBe(false);
});

test('every opening starts a fresh draft, and an untouched draft follows a refetch that lands after opening', async () => {
  server.set('/Sales', view('/Sales', ['scout']));
  await render('/Sales', true);
  await removeAgent('scout');
  await render('/Sales', false);

  // Reopened with a fresh cache: no fetch, the form shows at once, last opening's edit is gone.
  await render('/Sales', true);
  expect(listedAgents()).toEqual(['scout']);
  expect(button('Save')?.disabled).toBe(true);
  await render('/Sales', false);

  // A drive mutation while closed invalidates the grants, which changed on the server.
  server.set('/Sales', view('/Sales', ['scout', 'writer']));
  await act(async () => client.invalidateQueries());
  holdFetches = true;
  await render('/Sales', true);
  expect(listedAgents()).toEqual(['scout']);

  await act(async () => pending.shift()?.());
  await settle();
  expect(listedAgents()).toEqual(['scout', 'writer']);
  expect(button('Save')?.disabled).toBe(true);
});

test('switching the folder while open gives a fresh draft for the new folder', async () => {
  server.set('/Sales', view('/Sales', ['scout']));
  server.set('/Ops', view('/Ops', ['runner']));
  await render('/Sales', true);
  await removeAgent('scout');

  await render('/Ops', true);
  expect(listedAgents()).toEqual(['runner']);
  expect(button('Save')?.disabled).toBe(true);
});

test('a grant Kortix derives (grantId null, the caller’s /Project level): a read-only row that says why, no level control and no remove button', async () => {
  const shared = view('/Project', ['scout']);
  server.set('/Project', {
    ...shared,
    grants: [
      { grantId: null, path: '/Project', inherited: false, system: true, principalType: 'user', principalId: 'user-1', label: 'ana@example.test', level: 'write' },
      ...shared.grants,
    ],
  });
  await render('/Project', true);
  const rows = Array.from(document.querySelectorAll('[role="dialog"] li')).map((li) => li.textContent ?? '');
  // The avatar's initial, then the label, the reason and the level: text only, no control.
  expect(rows).toContain('AYouFollows repository accessCan edit');
  // The stored share keeps its controls; the derived grant has none.
  expect(button('Remove access for scout')).toBeDefined();
  expect(button('Remove access for You')).toBeUndefined();
  expect(button('Remove access for ana@example.test')).toBeUndefined();
  expect(document.querySelector('[aria-label="Access for ana@example.test"]')).toBeNull();
  expect(document.querySelector('[aria-label="Access for You"]')).toBeNull();
});

// Review round 2: /Project follows repository access. No surface calls it "Admins only", and
// where it cannot be shared it says why, with the caller's own access under it.
const PROJECT_TEXT =
  "This folder follows repository access: whoever may read the workspace's repository opens it, and whoever may push to it edits it. It can't be shared here.";
const TREE_TEXT = "This folder holds the tree together and can't be shared. Share a folder inside it.";
/** The caller's /Project level, as the API answers it (`grantId: null`), on `path` or inherited from /Project. */
function projectView(path: string, grantable: boolean): FolderAccessView {
  return {
    path,
    access: 'write',
    grantable,
    grants: [{ grantId: null, path: '/Project', inherited: path !== '/Project', system: true, principalType: 'user', principalId: 'user-1', label: 'ana@example.test', level: 'write' }],
  };
}
const rowTexts = () => Array.from(document.querySelectorAll('li')).map((li) => li.textContent ?? '');

test('/Project with path_access off (not grantable): the dialog and the panel say it follows repository access, and show your own access', async () => {
  for (const path of ['/Project', '/Project/docs']) {
    server.set(path, projectView(path, false));
    await render(path, true);
    expect(document.body.textContent).toContain(PROJECT_TEXT);
    expect(document.body.textContent).not.toContain(TREE_TEXT);
    expect(rowTexts()).toContain('AYouFollows repository accessCan edit');
    await act(async () => root?.unmount());
    root = null;
    await renderPanel(path);
    expect(document.body.textContent).toContain(PROJECT_TEXT);
    expect(rowTexts()).toContain('AYouFollows repository accessCan edit');
    expect(document.body.textContent).not.toContain('Admins only');
    await act(async () => root?.unmount());
    root = null;
  }
});

test('/Project with path_access on (grantable): no "Admins only" anywhere; the choice and the result name repository access', async () => {
  for (const path of ['/Project', '/Project/docs']) {
    server.set(path, projectView(path, true));
    await render(path, true);
    expect(document.body.textContent).not.toContain('Admins only');
    expect(document.body.textContent).toContain('Whoever may read the repository opens it. No agent gets it until you add one.');
    expect(document.querySelector('[data-testid="folder-access-result"]')?.textContent).toBe("Whoever may read the workspace's repository can open this folder.");
    await act(async () => root?.unmount());
    root = null;
    await renderPanel(path);
    expect(document.body.textContent).not.toContain('Admins only');
    await act(async () => root?.unmount());
    root = null;
  }
});

test('any other folder keeps its words: a folder nobody shares is "Admins only", /Users holds the tree together', async () => {
  server.set('/Sales', view('/Sales', []));
  await render('/Sales', true);
  expect(document.body.textContent).toContain('Admins only');
  await act(async () => root?.unmount());
  root = null;
  await renderPanel('/Sales');
  expect(document.body.textContent).toContain('Admins only');
  await act(async () => root?.unmount());
  root = null;
  server.set('/Users', { ...view('/Users', []), grantable: false });
  await render('/Users', true);
  expect(document.body.textContent).toContain(TREE_TEXT);
  expect(document.body.textContent).not.toContain(PROJECT_TEXT);
});
