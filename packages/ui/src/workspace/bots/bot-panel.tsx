'use client';

import { ApiError, type Bot, type DriveEntry } from '@kortix/sdk';
import { useNeedsYou } from '@kortix/sdk/react';
import { FileTextIcon, FolderSimpleIcon, GlobeSimpleIcon, TerminalIcon } from '@phosphor-icons/react';

import { useDriveAvailability, useDriveFolder, useProjectDrive } from '../../files/drives/use-drives';
import { drivePathToParam } from '../../files/drives/drive-path-param';
import { useTranslations } from '../../i18n';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';
import { cn } from '../../lib/utils';
import { Close } from '../../icons/close';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../primitives/tabs';
import { UiLink as Link } from '../../providers/ui-provider';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { BotNeedsYou } from './bot-inbox';
import { botNeedsYouCount } from './bot-nav-model';
import { BotRuns } from './bot-runs';

export type BotPanelTab = 'work' | 'files' | 'needs';

export const BOT_PANEL_TABS: ReadonlySet<BotPanelTab> = new Set(['work', 'files', 'needs']);

/** Most entries the Files tab lists; the rest are one click away in Files. */
const FILES_MAX = 20;

/**
 * The Files page at one Drive folder (`?path=`), or null when the host serves
 * no Files page. `path` is a Drive path (`/Agents/<slug>`). Pure.
 */
export function botDriveHref(projectId: string, path: string): string | null {
  const base = uiRoutes().drive?.(projectId);
  if (!base) return null;
  const param = drivePathToParam(path, null);
  return param ? `${base}${base.includes('?') ? '&' : '?'}path=${param}` : base;
}

/** The folder an entry sits in, as a Drive path. Pure. */
function parentPath(path: string): string {
  const at = path.replace(/\/+$/, '').lastIndexOf('/');
  return at > 0 ? path.slice(0, at) : '/';
}

/**
 * The Bot's details, on the right of its DM: what the Bot is for, then Tasks
 * (its working sessions), Folder (its own Drive folder) and Needs you (what
 * its sessions wait on the viewer for). The header opens the chat's Browser,
 * Files and Terminal here. The Bot's configuration lives in the Bot modal the
 * header's gear opens, not here.
 */
export function BotPanel({
  projectId,
  bot,
  tab,
  onTabChange,
  onClose,
}: {
  projectId: string;
  bot: Bot;
  tab: BotPanelTab;
  onTabChange: (tab: BotPanelTab) => void;
  onClose: () => void;
}) {
  const t = useTranslations('botPage.panel');
  const tTabs = useTranslations('botPage');
  const tPage = useTranslations('bots.page');
  // Files only where the workspace has Drive and the Bot keeps its own folder (My Kortix keeps none).
  const drive = useDriveAvailability(projectId);
  const filesShown = drive.enabled && !bot.builtin && !!bot.drive_path;
  const fallback: BotPanelTab = 'work';
  const current: BotPanelTab = BOT_PANEL_TABS.has(tab) && (tab !== 'files' || filesShown) ? tab : fallback;
  // The feed's own count, as the header and the sidebar row show it.
  const waiting = botNeedsYouCount(bot, useNeedsYou(projectId).data?.by_bot);
  // The chat's computer, as on a session page: its browser, its files (the Bot's folder is
  // /drives/agent), its terminal. Each opens in this panel's place.
  const computer = useOptionalSessionPanel();
  const tools = computer
    ? [
        { key: 'browser', label: t('browser'), icon: <GlobeSimpleIcon />, open: () => computer.openBrowser() },
        { key: 'files', label: t('files'), icon: <FolderSimpleIcon />, open: () => computer.openFiles() },
        { key: 'terminal', label: t('terminal'), icon: <TerminalIcon />, open: () => computer.openTerminal() },
      ]
    : [];

  return (
    <aside aria-label={t('label', { name: bot.name })} className="bg-background relative flex min-h-0 w-full flex-1 flex-col">
      {/* The chat's bar (`SESSION_BAR_CLASS`): the two rules meet as one line. */}
      <div className={cn(SESSION_BAR_CLASS, 'kx-titlebar-row relative gap-2 px-2')}>
        <div className="flex min-w-0 flex-1 items-center px-3">
          <h2 className="text-sm font-medium">{t('title')}</h2>
        </div>
        {tools.map((tool) => (
          <Hint key={tool.key} label={tool.label} side="bottom">
            <Button variant="ghost" size="icon" aria-label={tool.label} onClick={tool.open}>
              {tool.icon}
            </Button>
          </Hint>
        ))}
        <Hint label={t('close')} side="bottom">
          <Button variant="ghost" size="icon" aria-label={t('close')} onClick={onClose}>
            <Close />
          </Button>
        </Hint>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* The header already shows the Bot's mark and name: only what it is for. */}
        {bot.description ? <p className="text-muted-foreground line-clamp-2 px-5 pt-4 pb-1 text-sm text-pretty">{bot.description}</p> : null}
        <Tabs value={current} onValueChange={(next) => onTabChange(next as BotPanelTab)} className="gap-0">
          {/* Small button tabs (the sidebar's secondary tabs) in a bordered row; `px-2.5` on the
              row puts the first label on the panel's content edge, as the header's. */}
          <div className="border-border flex shrink-0 items-center border-b px-2.5 py-2">
            <TabsList type="secondary" size="sm" className="w-full justify-start gap-0.5 overflow-x-auto">
              <TabsTrigger value="work" className="w-fit flex-none px-2.5">
                {tTabs('tabs.work')}
              </TabsTrigger>
              {filesShown ? (
                <TabsTrigger value="files" className="w-fit flex-none px-2.5">
                  {tPage('files.tab')}
                </TabsTrigger>
              ) : null}
              <TabsTrigger value="needs" className="w-fit flex-none gap-1.5 px-2.5">
                {tTabs('tabs.needsYou')}
                {waiting > 0 ? <CountBadge count={waiting} tone="waiting" /> : null}
              </TabsTrigger>
            </TabsList>
          </div>
          <TabsContent value="work">
            <BotRuns projectId={projectId} bot={bot} />
          </TabsContent>
          {filesShown && bot.drive_path ? (
            <TabsContent value="files">
              <BotFiles projectId={projectId} bot={bot} path={bot.drive_path} />
            </TabsContent>
          ) : null}
          <TabsContent value="needs">
            <BotNeedsYou projectId={projectId} botId={bot.bot_id} />
          </TabsContent>
        </Tabs>
      </div>
    </aside>
  );
}

/**
 * "Files": the Bot's own Drive folder (`drive_path`, mounted at
 * `/drives/agent` in its sessions), folders first, then the newest files, at
 * most `FILES_MAX` rows. A row opens Files at that folder (a file: at the
 * folder that holds it). A folder the Bot has not written yet reads as empty.
 * When the folder is switched off, one line says so.
 */
function BotFiles({ projectId, bot, path }: { projectId: string; bot: Bot; path: string }) {
  const t = useTranslations('bots.page.files');
  const tPage = useTranslations('botPage');
  const drive = useProjectDrive(projectId);
  const driveId = drive.data?.driveId ?? null;
  const folder = useDriveFolder(bot.drive_enabled === false ? null : driveId, path);
  const openHref = botDriveHref(projectId, path);

  if (bot.drive_enabled === false) {
    return <p className="text-muted-foreground px-5 py-4 text-sm">{t('off', { name: bot.name })}</p>;
  }
  if (drive.isLoading || (driveId && folder.isLoading)) {
    return (
      <div aria-busy className="flex justify-center py-10">
        <Loading className="size-5" />
      </div>
    );
  }
  // No folder yet: the Bot creates it on its first write.
  const missing = folder.error instanceof ApiError && folder.error.status === 404;
  if ((drive.isError && !drive.data) || (folder.isError && !folder.data && !missing)) {
    return (
      <ErrorState
        size="sm"
        className="py-16"
        title={t('loadFailed')}
        action={
          <Button variant="outline" onClick={() => void (drive.isError ? drive.refetch() : folder.refetch())}>
            {tPage('tryAgain')}
          </Button>
        }
      />
    );
  }
  const entries = [...(folder.data?.entries ?? [])].sort(
    (a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || b.mtime - a.mtime,
  );
  const shown = entries.slice(0, FILES_MAX);
  return (
    <div className="space-y-3 px-2.5 py-2">
      {shown.length === 0 ? (
        <p className="text-muted-foreground px-2.5 py-4 text-sm">{t('empty', { name: bot.name })}</p>
      ) : (
        <ul aria-label={t('label')}>
          {shown.map((entry) => (
            <FileRow key={entry.path} projectId={projectId} entry={entry} />
          ))}
        </ul>
      )}
      {openHref ? (
        <div className="px-2.5">
          <Button asChild variant="outline">
            <Link href={openHref}>
              {entries.length > FILES_MAX ? t('openAll', { count: entries.length }) : t('open')}
            </Link>
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** One entry on one `h-8` line: a folder or file glyph and the name. */
function FileRow({ projectId, entry }: { projectId: string; entry: DriveEntry }) {
  const isDir = entry.type === 'dir';
  const href = botDriveHref(projectId, isDir ? entry.path : parentPath(entry.path));
  const Glyph = isDir ? FolderSimpleIcon : FileTextIcon;
  const name = <span className="text-foreground min-w-0 flex-1 truncate text-sm">{entry.name}</span>;
  return (
    <li className="hover:bg-hover duration-fast relative flex h-8 items-center gap-2 rounded-lg px-2.5 transition-colors">
      <Glyph aria-hidden className="text-muted-foreground size-4 shrink-0" />
      {href ? (
        <Link
          href={href}
          className="focus-visible:after:ring-ring flex min-w-0 flex-1 outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2"
        >
          {name}
        </Link>
      ) : (
        name
      )}
    </li>
  );
}
