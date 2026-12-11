/**
 * Apps and Artifacts are one library in the sidebar (KRTX-5370): one row, to
 * the Apps page (its tabs filter by type). The Apps page's rail panel lists
 * the Apps and the artifacts; the row has no hover card (#13700). Before, the
 * sidebar had an Apps row AND an Artifacts row for the same things.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import type { App, Artifact } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1280, height: 800, url: 'http://localhost/workspaces/p1/sessions' });
// The DOM is happy-dom's, events included: React dispatches them on its nodes, and the rail panel
// watches its scroll size (ResizeObserver).
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  getComputedStyle: win.getComputedStyle.bind(win),
  ...Object.fromEntries(
    ['MutationObserver', 'ResizeObserver', 'Event', 'CustomEvent', 'FocusEvent', 'MouseEvent', 'PointerEvent', 'KeyboardEvent'].map((name) => [
      name,
      Reflect.get(win, name),
    ]),
  ),
});

const app = (overrides: Partial<App>): App => ({
  app_id: 'app-1', account_id: 'account-1', project_id: 'p1', slug: 'site', name: 'Site',
  url: 'https://site.apps.example.test', access_mode: 'public', access_revision: 1, desired_state: 'running',
  active_deployment_id: 'deployment-1', machine: { cpu: 1, memory_gb: 2, disk_gb: 10 }, idle_timeout_seconds: 300,
  last_request_at: null, created_at: '2026-10-07T00:00:00.000Z', updated_at: '2026-10-07T00:00:00.000Z',
  display: { listed: true },
  ...overrides,
});
const ADMIN_SERVICE = { name: 'http', protocol: 'http' as const, access: 'admins' as const, internal_port: 6791, processes: ['app'], url: null };
const doc: Artifact = {
  artifact_id: 'art-1', folder_id: null, project_id: 'p1', title: 'Launch plan', description: null, type: 'doc', kind: 'doc',
  path: 'artifacts/launch-plan', entry: 'index.md', visibility: 'project', shared_with_user_ids: [], pinned: false,
  created_by: { user_id: 'u1', name: 'Synthetic Person', email: null, avatar_url: null }, created_by_session_id: null,
  can_manage: true, view_url: 'https://files.example.test/launch-plan', web_url: 'https://app.example.test/a/art-1',
  public_url: null, public_content_url: null, created_at: '2026-10-07T00:00:00.000Z', updated_at: '2026-10-07T00:00:00.000Z',
};

// The project's data and the caller's rights, per test.
let apps: App[] = [];
let artifacts: Artifact[] = [];
let artifactsFlag = true;
/** The `library` flag: on, one Library row; off, an Apps row and an Artifacts row. */
let libraryFlag = true;
/** `kortix_bot`: on, the plain sidebar lists the Bots under its Bots row. */
let botFlag = false;
let bots: Array<{
  bot_id: string;
  name: string;
  builtin?: boolean;
  archived_at?: string | null;
  unread?: boolean;
  needs_you_count?: number;
  access: { use: boolean; configure: boolean; share: boolean };
}> = [];
/** The caller's open task counts (`useBotTaskCounts`), per test. */
let taskCounts = { needs_you: 0, ready: 0, working: 0, scheduled: 0 };
let allowed = new Set<string>();
// App read and artifact read are separate rights: either list can be refused (403) while the other loads.
type Read = 'ok' | 'loading' | 'denied';
let appRead: Read = 'ok';
let artifactRead: Read = 'ok';
const query = <T,>(read: Read, data: T) =>
  read === 'ok'
    ? { data, isLoading: false, isError: false, error: null, isPlaceholderData: false }
    : read === 'loading'
      ? { data: undefined, isLoading: true, isError: false, error: null, isPlaceholderData: false }
      : { data: undefined, isLoading: false, isError: true, error: new Error('403 Forbidden'), isPlaceholderData: false };

const realSdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdkReact,
  useProjectApps: () => query(appRead, apps),
  useArtifacts: (projectId: string | null) => (projectId ? query(artifactRead, artifacts) : query('ok', undefined)),
  useFeatureFlag: (_projectId: string, key: string) => ({
    enabled: (key === 'artifacts' && artifactsFlag) || (key === 'library' && libraryFlag) || (key === 'kortix_bot' && botFlag),
    isLoading: false,
  }),
  useBots: (projectId: string | null) => (projectId ? query('ok', bots) : query('ok', undefined)),
  usePrefetchBot: () => () => {},
  useBotTaskCounts: (projectId: string | null) => (projectId ? query('ok', taskCounts) : query('ok', undefined)),
}));
const realCan = await import('../../internal/lib/use-project-can');
mock.module('../../internal/lib/use-project-can', () => ({
  ...realCan,
  useProjectCan: (_projectId: string, action: string) => ({ allowed: allowed.has(action), isLoading: false }),
}));
// A desktop mouse.
const realMedia = await import('../../hooks/use-media-query');
mock.module('../../hooks/use-media-query', () => ({ ...realMedia, useMediaQuery: () => true }));

// More's fold animates with motion: no animation runs in happy-dom (a cancelled one rejects on unmount).
const { MotionGlobalConfig } = await import('motion/react');
MotionGlobalConfig.skipAnimations = true;
const { PROJECT_ACTIONS } = await import('../../internal/lib/project-actions');
const { SidebarProvider } = await import('../../primitives/sidebar');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { ProjectBotNavItems, ProjectNavItems } = await import('./project-nav-items');
const { ProjectBotsNavItem } = await import('./footer/project-bots-nav');
const { RailPagePanel, railPanelPageOf } = await import('./rail-page-panel');
const { useRailPins } = await import('./rail-pins');

let root: Root | undefined;
afterEach(async () => {
  const mounted = root;
  root = undefined;
  if (mounted) await act(async () => mounted.unmount());
  document.body.replaceChildren();
  apps = [];
  artifacts = [];
  artifactsFlag = true;
  libraryFlag = true;
  allowed = new Set();
  appRead = 'ok';
  artifactRead = 'ok';
  botFlag = false;
  bots = [];
  taskCounts = { needs_you: 0, ready: 0, working: 0, scheduled: 0 };
});

async function mountNav(nav: React.ReactNode = <ProjectNavItems projectId="p1" review={false} customize={false} />) {
  const host = document.createElement('ul');
  document.body.appendChild(host);
  const mounted = createRoot(host);
  root = mounted;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={client}>
        <IntlTestProvider>
          <SidebarProvider defaultOpen>{nav}</SidebarProvider>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  });
  return host;
}

/** The `sidebar_rail` panel of the Apps page (an artifact route opens it too): its row links. */
async function mountRailPanel() {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => {
    mounted.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })}>
        <IntlTestProvider>
          <SidebarProvider defaultOpen>
            <RailPagePanel projectId="p1" page="apps" />
          </SidebarProvider>
        </IntlTestProvider>
      </QueryClientProvider>,
    );
  });
  return host;
}

/** The sidebar's links to the Apps page or the Artifacts gallery. */
const libraryRows = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('a[href]'))
    .filter((a) => /^\/workspaces\/p1\/(apps|artifacts)$/.test(a.getAttribute('href') ?? ''))
    .map((a) => `${a.textContent?.trim()} ${a.getAttribute('href')}`);

/** The links a rail panel lists. */
const panelLinks = (panel: HTMLElement) => Array.from(panel.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));

test('a project with an App and an artifact has ONE library row, to the Apps page', async () => {
  apps = [app({})];
  artifacts = [doc];
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY, PROJECT_ACTIONS.PROJECT_APP_ADMIN]);
  const host = await mountNav();
  expect(libraryRows(host)).toEqual(['Library /workspaces/p1/apps']);
});

test('an admins-only App is in the rail panel for an admin and absent for a member who is not one', async () => {
  apps = [app({}), app({ app_id: 'app-2', slug: 'ops', name: 'Ops', services: [ADMIN_SERVICE] })];
  artifacts = [doc];
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY, PROJECT_ACTIONS.PROJECT_APP_ADMIN]);
  expect(panelLinks(await mountRailPanel())).toContain('/workspaces/p1/apps?app=app-2');
  const admin = root;
  root = undefined;
  if (admin) await act(async () => admin.unmount());
  document.body.replaceChildren();
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY]);
  expect(panelLinks(await mountRailPanel())).toEqual(['/workspaces/p1/apps?app=app-1', '/workspaces/p1/artifacts/art-1']);
});

test('a member who cannot deploy, in a project with artifacts and no Apps, keeps the one row', async () => {
  artifacts = [doc];
  const host = await mountNav();
  expect(libraryRows(host)).toEqual(['Library /workspaces/p1/apps']);
});

test('library flag off: an Apps row and an Artifacts row, each to its own page', async () => {
  libraryFlag = false;
  apps = [app({})];
  artifacts = [doc];
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY]);
  const host = await mountNav();
  expect(libraryRows(host)).toEqual(['Apps /workspaces/p1/apps', 'Artifacts /workspaces/p1/artifacts']);
});

test('library flag off: a member who cannot deploy, with artifacts and no Apps, sees only Artifacts', async () => {
  libraryFlag = false;
  artifacts = [doc];
  const host = await mountNav();
  expect(libraryRows(host)).toEqual(['Artifacts /workspaces/p1/artifacts']);
});

test('library flag off: an open artifact makes Artifacts the current row, not Apps', async () => {
  libraryFlag = false;
  artifacts = [doc];
  allowed = new Set([PROJECT_ACTIONS.PROJECT_APP_DEPLOY]);
  window.history.pushState({}, '', '/workspaces/p1/artifacts/art-1');
  try {
    const host = await mountNav();
    expect(host.querySelector('a[href="/workspaces/p1/artifacts"]')?.getAttribute('data-active')).toBe('true');
    expect(host.querySelector('a[href="/workspaces/p1/apps"]')?.getAttribute('data-active')).not.toBe('true');
  } finally {
    window.history.pushState({}, '', '/workspaces/p1/sessions');
  }
});

test('no Artifacts, no App and no right to deploy: no row at all', async () => {
  artifactsFlag = false;
  const host = await mountNav();
  expect(libraryRows(host)).toEqual([]);
});

test('the row is the current page on an artifact opened from the library', async () => {
  artifacts = [doc];
  window.history.pushState({}, '', '/workspaces/p1/artifacts/art-1');
  try {
    const host = await mountNav();
    expect(host.querySelector('a[href="/workspaces/p1/apps"]')?.getAttribute('data-active')).toBe('true');
  } finally {
    window.history.pushState({}, '', '/workspaces/p1/sessions');
  }
});

test('the Artifacts gallery and an artifact are in the Apps library; other routes are not', () => {
  expect(railPanelPageOf('p1', '/workspaces/p1/artifacts')).toBe('apps');
  expect(railPanelPageOf('p1', '/workspaces/p1/artifacts/art-1')).toBe('apps');
  expect(railPanelPageOf('p1', '/workspaces/p1/apps')).toBe('apps');
  expect(railPanelPageOf('p1', '/workspaces/p1/goals')).toBe('goals');
  expect(railPanelPageOf('p1', '/workspaces/p1/artifactsx')).toBeNull();
  expect(railPanelPageOf('p1', '/workspaces/p2/artifacts')).toBeNull();
});

test('a stored rail pin of the Artifacts page becomes a pin of Apps, once', async () => {
  const seen: string[][] = [];
  function Pins() {
    seen.push(useRailPins('p1').pins);
    return null;
  }
  for (const [stored, pins] of [
    ['["artifacts","review"]', ['apps', 'review']],
    ['["apps","artifacts"]', ['apps']],
    ['["goals"]', ['goals']],
  ] as const) {
    localStorage.setItem('kortix:rail-pins:v2:p1', stored);
    const mounted = createRoot(document.createElement('div'));
    await act(async () => mounted.render(<Pins />));
    expect(seen.at(-1)).toEqual([...pins]);
    await act(async () => mounted.unmount());
  }
  localStorage.removeItem('kortix:rail-pins:v2:p1');
});

test('a reader refused App read (403) still finds their artifacts in the rail panel and keeps the library row', async () => {
  apps = [app({})];
  artifacts = [doc];
  appRead = 'denied';
  const panel = await mountRailPanel();
  expect(panelLinks(panel)).toEqual(['/workspaces/p1/artifacts/art-1']);
  expect(panel.querySelector('.animate-pulse')).toBeNull();
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  expect(libraryRows(await mountNav())).toEqual(['Library /workspaces/p1/apps']);
});

test('a reader refused artifact read (403) still finds the Apps in the rail panel', async () => {
  apps = [app({})];
  artifacts = [doc];
  artifactRead = 'denied';
  const panel = await mountRailPanel();
  expect(Array.from(panel.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'))).toEqual(['/workspaces/p1/apps?app=app-1']);
});

test('the rail panel shows loading rows while either list is still on its way, then both', async () => {
  apps = [app({})];
  artifacts = [doc];
  appRead = 'loading';
  const panel = await mountRailPanel();
  expect(panel.querySelectorAll('a[href]').length).toBe(0);
  expect(panel.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  appRead = 'ok';
  const loaded = await mountRailPanel();
  expect(Array.from(loaded.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'))).toEqual([
    '/workspaces/p1/apps?app=app-1',
    '/workspaces/p1/artifacts/art-1',
  ]);
});

test('kortix_bot on: the Bots block lists each live Bot under its heading, My Kortix first', async () => {
  botFlag = true;
  const access = { use: true, configure: true, share: true };
  bots = [
    { bot_id: 'kortix', name: 'My Kortix', builtin: true, access },
    { bot_id: 'scout', name: 'Scout', access },
    { bot_id: 'gone', name: 'Gone', archived_at: '2026-12-01T00:00:00.000Z', access },
  ];
  const host = await mountNav(<ProjectBotsNavItem projectId="p1" />);
  const hrefs = Array.from(host.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
  // The heading (its name and its All Bots grid), then one row per live Bot (an archived one is not drawn).
  expect(hrefs).toEqual(['/workspaces/p1/bot', '/workspaces/p1/bot', '/workspaces/p1/bot/kortix', '/workspaces/p1/bot/scout']);
  expect(host.querySelector('a[href="/workspaces/p1/bot/scout"]')?.textContent).toContain('Scout');
  expect(host.querySelector('button[aria-label="New agent"]')).not.toBeNull();
  expect(host.querySelector('[aria-busy]')).toBeNull();
});

test('kortix_bot on: a Bot row shows only an unread dot or nothing, never a needs-you count', async () => {
  botFlag = true;
  const access = { use: true, configure: true, share: true };
  bots = [
    { bot_id: 'scout', name: 'Scout', unread: true, needs_you_count: 4, access },
    { bot_id: 'ledger', name: 'Ledger', needs_you_count: 2, access },
  ];
  const host = await mountNav(<ProjectBotsNavItem projectId="p1" />);
  const scout = host.querySelector('a[href="/workspaces/p1/bot/scout"]')!;
  const ledger = host.querySelector('a[href="/workspaces/p1/bot/ledger"]')!;
  expect(scout.querySelector('[role="img"][aria-label="Unread"]')).not.toBeNull();
  expect(scout.textContent).not.toContain('4');
  expect(ledger.textContent).toBe('Ledger');
});

test('kortix_bot on: Tasks leads with needs you + ready for review, then the flag-off rows and their More menu', async () => {
  botFlag = true;
  taskCounts = { needs_you: 2, ready: 1, working: 5, scheduled: 1 };
  artifacts = [doc];
  const host = await mountNav(<ProjectBotNavItems projectId="p1" />);
  const off = await mountNav();
  const hrefs = Array.from(host.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
  const offHrefs = Array.from(off.querySelectorAll('a[href]')).map((a) => a.getAttribute('href'));
  // Tasks first, then exactly the rows "Customize sidebar" draws with the flag off.
  expect(hrefs).toEqual(['/workspaces/p1/tasks', ...offHrefs.filter((href) => !href?.startsWith('/workspaces/p1/bot'))]);
  // Working and Scheduled are not counted: only what waits on the person.
  expect(host.querySelector('a[href="/workspaces/p1/tasks"]')?.textContent).toBe('Tasks3');
  // More is the flag-off menu (rows moved under it, then "Customize sidebar"), not a fold.
  const mores = Array.from(host.querySelectorAll('button')).filter((button) => button.textContent?.includes('More'));
  expect(mores).toHaveLength(1);
  // A menu, or below 768px its drawer.
  expect(mores[0]!.getAttribute('aria-haspopup')).toMatch(/^(menu|dialog)$/);
  // No Bots row among the nav rows: the Bots block has its own place after them.
  expect(host.querySelector('a[href^="/workspaces/p1/bot"]')).toBeNull();
});

test('kortix_bot on: no task waits on the person, the Tasks row has no count', async () => {
  botFlag = true;
  taskCounts = { needs_you: 0, ready: 0, working: 3, scheduled: 2 };
  const host = await mountNav(<ProjectBotNavItems projectId="p1" />);
  expect(host.querySelector('a[href="/workspaces/p1/tasks"]')?.textContent).toBe('Tasks');
});

test('kortix_bot off: no Bots row and no spinner', async () => {
  bots = [{ bot_id: 'scout', name: 'Scout', access: { use: true, configure: true, share: true } }];
  taskCounts = { needs_you: 2, ready: 1, working: 0, scheduled: 0 };
  const host = await mountNav();
  expect(host.querySelector('a[href^="/workspaces/p1/bot"]')).toBeNull();
  // The plain rows: no Tasks row and no agents' More fold. The plain More row (a menu: Customize sidebar) stays.
  expect(host.querySelector('a[href^="/workspaces/p1/tasks"]')).toBeNull();
  const mores = Array.from(host.querySelectorAll('button')).filter((button) => button.textContent?.includes('More'));
  expect(mores.every((button) => /^(menu|dialog)$/.test(button.getAttribute('aria-haspopup') ?? ''))).toBe(true);
  expect(host.querySelector('[aria-busy]')).toBeNull();
});
