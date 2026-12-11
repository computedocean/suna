'use client';

import { useSaveShortcut } from '../../internal/hooks/use-save-shortcut';
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

/**
 * /workspaces/[id]/admin/agents/[name]: one agent, as a page with a rail, in the Workspace settings pane.
 *
 * Customize is agent-first. My Kortix is the one agent a person talks to; every
 * other agent is a work product with only the access its work needs. So the
 * page is the agent: one identity header, one rail, and room to edit.
 *
 *   ┌ Agents › ▣ Researcher  Default  [Share] [Call] [Start session] [⋯] ┐
 *   ├ General      ┬ the row's content, one centered column              ┤
 *   │  Overview    │                                                     │
 *   │  Basics      │                                                     │
 *   │  People      │                                                     │
 *   │  Triggers    │                                                     │
 *   │ Access       │                                                     │
 *   │  Skills …    │                                                     │
 *   │ Runtime      │                                                     │
 *   │  Model …     │                                                     │
 *   └────────────────── [ ● Unsaved changes  Skills  Discard  Save ⌘S ]
 *
 * The URL names the tab and its view (`agent-tabs.ts`); every old
 * `?section=` link still resolves. The rail (2026-11-03, the Settings-style
 * rail is back) lists every view as its own row under three group labels:
 * General, Access, Runtime. People opens the Share dialog. A view renders the full resource screen in agent
 * scope (one component, two variants), embedded without its own title
 * (`CapabilityShellEmbedProvider`).
 *
 * The draft is shared across rows, so a row switch never drops an edit; the
 * row with an edit carries a dot, and the save bar names the changed rows. A
 * link off the page while dirty asks Stay / Leave / Save and leave.
 *
 * Two bodies under one frame:
 *  - **Editable**: a v2+ project and a caller with `project.agent.write`.
 *    Save round-trips the whole `agents.<name>` block through the agent-config
 *    route, which commits it to the project repo.
 *  - **Read-only**: a v1 project or a caller without write. The same tabs and
 *    the same Overview, with values in place of controls and a lock banner.
 * My Kortix (a platform agent) has no page here: the project home starts it,
 * and its route reads as not found.
 *
 * The page is keyed on the agent name by its route, so switching agents
 * remounts every draft.
 */

import {
  type AgentConfigBlock,
  getAgentConfig,
  getProjectDetail,
  isPrimaryAgent,
  type ProjectConfigSummary,
  readProjectFile,
} from '@kortix/sdk';
import { contract, qk, useBot, useFeatureFlag, useProjectAccountId } from '@kortix/sdk/react';
import { DotsThreeIcon, LockSimpleIcon, PlayIcon, StarIcon, TrashIcon } from '@phosphor-icons/react';
import { Badge } from '../../primitives/badge';
import { useQueries, useQuery } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';

import { useLocale, useTranslations as useI18nTranslations } from '../../i18n';
import { AgentMark, agentDisplayName } from '../../internal/components/agent-mark';
import { useAgentConfig, useUpdateAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { useNewProjectSession } from '../../internal/hooks/projects/use-new-project-session';
import { AgentCallButton } from '../../session/voice/voice-call';
import { agentHref, capabilityTabHref } from '../../internal/lib/capability-tab-routes';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import Hint from '../../primitives/hint';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../primitives/alert';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link, useUiPathname, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import { configEntitySourcePath } from '../sections/component/config-entity-source-path';
import {
  type AgentConfigSectionKey,
  AGENT_CONFIG_SECTIONS,
  AgentConfigSections,
  agentEditorOptionQueries,
  registryGrantOptions,
  useAgentDraft,
  useAgentEditorOptions,
  useLocalizedAgentConfigCatalog,
} from '../sections/view/agent-editor';
import { EditorSectionStyleProvider } from '../sections/view/agent-editor-primitives';
import { ToolsSection } from '../sections/view/permission-editor';
import { useAgentGrant } from '../shared/agent-resource-scope';
import { CapabilityShellEmbedProvider } from '../shared/capability-page-shell';
import { LeaveGuardProvider, useUnsavedChangesGuard } from '../shared/leave-guard';
import { toArray } from '../shared/utils';
import { ExtensionsPage, SkillsPage, ToolsPage } from '../skills/skills-page';
import { SecretsPage } from '../secrets/secrets-page';
import { TriggersPage } from '../triggers/triggers-page';
import { editConfigPrompt, useConfigureThread } from '../use-configure-thread';
import { Switch } from '../../primitives/switch';
import { AgentKortixView } from './agent-kortix-view';
import { AgentChannels } from './agent-channels';
import type { RulesDraftHost } from '../connectors/detail/connector-tools';
import { AgentConnections } from '../access/agent-connections';
import { agentGrantHref } from '../connectors/add-for-agent';
import { useBuiltInConnectorRows } from './built-in-connector-rows';
import { AgentModel, AgentScope } from './agent-detail-aside';
import { AgentDrivesSection } from './agent-drives-section';
import { AgentOverview } from './agent-overview';
import {
  AgentBreadcrumbHeader,
  AgentPageSkeleton,
  AgentRail,
  type AgentRailGroup,
  type AgentRailItem,
  AgentStatePage,
  AgentTabBody,
  LeaveDialog,
  SaveBar,
} from './agent-page-chrome';
import { AgentModelView } from './agent-model-view';
import { AgentApprovalRules } from './agent-approval-rules';
import { AgentShareControl } from './agent-share-control';
import {
  ACCESS_VIEWS,
  AGENT_TABS,
  type AgentLocation,
  type AgentTab,
  agentLocationHref,
  changedItems,
  closestAgentName,
  resolveAgentLocation,
  railKeyOf,
  sectionLocationHref,
} from './agent-tabs';
import { useSpacesEnabled } from '../../internal/lib/space-scope';
import { useDefaultAgent } from './use-default-agent';
import { AgentEditor, type AgentConfigError, agentEditorMode } from './agent-editor';
import {
  agentBlockFromScope,
  CENTER_COLUMN,
  Embedded,
  grantsAppRead,
  ProjectModelsLink,
  RAIL_COLUMN,
  type RenderAgentApps,
  stripFrontmatter,
  useCanManageMembers,
  useOverviewFacts,
} from './agent-editor-parts';

export type { RenderAgentApps } from './agent-editor-parts';

type Agent = ProjectConfigSummary['agents'][number];

export function AgentPage({
  projectId,
  agentName,
  renderApps,
}: {
  projectId: string;
  agentName: string;
  renderApps?: RenderAgentApps;
}) {
  const t = useI18nTranslations('agentEditor.tabs');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const accountId = useProjectAccountId(projectId);
  const canWrite =
    useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;

  const detailQuery = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  const config = detailQuery.data?.config ?? null;
  // A platform agent (My Kortix) has nothing to edit here: not found.
  const agent = toArray(config?.agents).find((a) => a.name === agentName && !a.platform) ?? null;

  // Every read starts on the first render, in parallel: the skeleton lasts as
  // long as the slowest single read, not three in a row.
  const configQuery = useAgentConfig(projectId, agentName);
  const editorOptionQueries = agentEditorOptionQueries(projectId);
  useQueries({
    queries: [editorOptionQueries.secrets, editorOptionQueries.connectors, editorOptionQueries.environments].map(
      (query) => ({ ...query, enabled: canWrite }),
    ),
  });

  // Agents = Bots (`kortix_bot`): the one agent editor. Off: this page, unchanged.
  const oneEditor = useFeatureFlag(projectId, 'kortix_bot');

  if (detailQuery.isLoading || (agent && configQuery.isLoading) || oneEditor.isLoading) {
    return <AgentPageSkeleton />;
  }

  const retry = (
    <Button variant="outline" onClick={() => void detailQuery.refetch()}>
      {tI18nComplete.raw('text942087cc2d41')}
    </Button>
  );

  if (detailQuery.isError || !config) {
    return (
      <AgentStatePage title={agentDisplayName(agentName)}>
        <ErrorState
          size="sm"
          title={t('loadError')}
          description={<ErrorDetails error={detailQuery.error} />}
          action={retry}
        />
      </AgentStatePage>
    );
  }

  if (!agent) {
    // Only agents this page opens: a platform agent (My Kortix) is not found here either.
    const suggestion = closestAgentName(
      agentName,
      toArray(config.agents)
        .filter((a) => !a.platform)
        .map((a) => a.name),
    );
    return (
      <AgentStatePage title={t('notFoundHeader')}>
        <EmptyState
          size="sm"
          title={t('notFoundTitle')}
          description={
            <span className="space-y-1">
              <span className="block">
                {t.rich('notFoundBody', { name: () => <span className="font-mono">{agentName}</span> })}
              </span>
              {suggestion ? (
                <span className="block">
                  {t.rich('didYouMean', {
                    link: () => (
                      <Link
                        href={agentHref(projectId, suggestion)}
                        className="text-foreground underline underline-offset-4"
                      >
                        {agentDisplayName(suggestion)}
                      </Link>
                    ),
                  })}
                </span>
              ) : null}
            </span>
          }
          action={
            <Button asChild variant="outline">
              <Link href={capabilityTabHref(projectId, 'agent')}>{t('allAgents')}</Link>
            </Button>
          }
        />
      </AgentStatePage>
    );
  }

  // A writer whose agent-config read failed would otherwise land on the
  // read-only page with no word on why: say what failed, offer the retry.
  if (canWrite && configQuery.isError) {
    return (
      <AgentStatePage title={agentDisplayName(agent.name, agent.title)}>
        <ErrorState
          size="sm"
          title={t('configLoadError', { name: agentDisplayName(agent.name, agent.title) })}
          description={<ErrorDetails error={configQuery.error} />}
          action={
            <Button variant="outline" onClick={() => void configQuery.refetch()}>
              {tI18nComplete.raw('text942087cc2d41')}
            </Button>
          }
        />
      </AgentStatePage>
    );
  }

  const editable = canWrite && configQuery.data?.editable === true;
  if (oneEditor.enabled) {
    return (
      <AgentEditorPage
        projectId={projectId}
        agent={agent}
        config={config}
        block={configQuery.data?.block ?? (editable ? {} : agentBlockFromScope(agent))}
        editable={editable}
        canWrite={canWrite}
        configError={configQuery.isError ? { retry: () => void configQuery.refetch() } : null}
        renderApps={renderApps}
      />
    );
  }
  return editable ? (
    <EditableAgentPage
      projectId={projectId}
      agent={agent}
      config={config}
      initial={configQuery.data?.block ?? {}}
      renderApps={renderApps}
    />
  ) : (
    <ReadOnlyAgentPage
      projectId={projectId}
      agent={agent}
      config={config}
      block={configQuery.data?.block ?? agentBlockFromScope(agent)}
      canWrite={canWrite}
    />
  );
}

/**
 * The page host of the one agent editor (`agent-editor.tsx`): the breadcrumb
 * and the page's actions over the editor. An agent shown in the sidebar is a
 * Bot: its Bot read carries the switches only Bots have (Abilities, its
 * folder, Personal or Team) and lets its Personal owner edit without
 * `project.agent.write`.
 */
function AgentEditorPage({
  projectId,
  agent,
  config,
  block,
  editable,
  canWrite,
  configError,
  renderApps,
}: {
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  block: AgentConfigBlock;
  /** `project.agent.write` and an editable agent-config answer. */
  editable: boolean;
  canWrite: boolean;
  /** The agent-config read failed: the editor starts from the Bot read. */
  configError: AgentConfigError | null;
  renderApps?: RenderAgentApps;
}) {
  const primary = isPrimaryAgent(agent);
  const botQuery = useBot(projectId, agent.name, { enabled: primary });
  const share = useShareDialog(false);
  const agentRailOn = useFeatureFlag(projectId, 'agent_rail').enabled;
  if (primary && botQuery.isPending) return <AgentPageSkeleton />;
  const bot = botQuery.data ?? null;
  const name = agentDisplayName(agent.name, agent.title);
  return (
    <AgentEditor
      key={agent.name}
      host="page"
      projectId={projectId}
      agent={agent}
      config={config}
      initial={block}
      mode={agentEditorMode({ canWriteConfig: editable, bot })}
      bot={bot}
      configError={configError}
      renderApps={renderApps}
      header={(draft) => (
        <AgentBreadcrumbHeader
          bare={agentRailOn}
          listHref={capabilityTabHref(projectId, 'agent')}
          slug={agent.name}
          title={name}
          badges={<HeaderBadges agent={agent} config={config} block={draft} />}
          actions={<AgentActions compact={agentRailOn} projectId={projectId} agent={agent} config={config} canWrite={canWrite} share={share} />}
        />
      )}
    />
  );
}

/** The raw failure, folded, in mono. No fold when there is nothing to show. */
function ErrorDetails({ error }: { error: unknown }) {
  const t = useI18nTranslations('agentEditor.tabs');
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!message) return null;
  return (
    <details className="mt-2 text-left">
      <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-xs transition-colors">
        {t('details')}
      </summary>
      <p className="text-muted-foreground mt-2 font-mono text-xs break-words">{message}</p>
    </details>
  );
}

// ─── Shared hooks ────────────────────────────────────────────────────────────

function useAgentLocation(tabs: readonly AgentTab[], views: readonly AgentConfigSectionKey[]): AgentLocation {
  const params = useUiSearchParams();
  return resolveAgentLocation(
    { tab: params.get('tab'), view: params.get('view'), section: params.get('section') },
    tabs,
    views,
  );
}

/**
 * The breadcrumb's badges beside the name: only states worth flagging.
 * Default and Off.
 */
function HeaderBadges({ agent, config, block }: { agent: Agent; config: ProjectConfigSummary; block: AgentConfigBlock }) {
  const t = useI18nTranslations('agentEditor.tabs');
  const tPage = useI18nTranslations('agentEditor.page');
  const enabled = block.enabled !== false;
  const isDefault = config.default_agent === agent.name;
  return (
    <>
      {isDefault ? (
        <Badge variant="secondary" size="xs">
          {tPage('default')}
        </Badge>
      ) : null}
      {!enabled ? (
        <Badge variant="muted" size="xs">
          {t('off')}
        </Badge>
      ) : null}
    </>
  );
}

interface ShareState {
  open: boolean;
  setOpen: (open: boolean) => void;
}

/**
 * The header's Share dialog. The old `?tab=people` link opens it; closing it
 * drops that query, so a reload or a later tab click does not reopen it.
 */
function useShareDialog(openedByLink: boolean): ShareState {
  const pathname = useUiPathname();
  const router = useUiRouter();
  const [open, setOpenState] = useState(openedByLink);
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      if (!next && openedByLink) router.replace(pathname);
    },
    [openedByLink, router, pathname],
  );
  return { open, setOpen };
}

/**
 * The rail's rows. Overview, Basics, People and Triggers are General; every
 * grant is Access; Model, Tools and Workspace are Runtime. Each row carries
 * the URL of its tab and view (`agent-tabs.ts`), so a row is a link a person
 * can be sent to. People opens the Share dialog, and only for a caller who
 * may manage members (`onPeople`).
 */
function useRailGroups(
  pathname: string,
  views: readonly AgentConfigSectionKey[],
  counts: { triggerCount?: number },
  onPeople?: () => void,
  /** A program agent (`run`): its Model row is its Program. */
  program = false,
): AgentRailGroup[] {
  const t = useI18nTranslations('agentEditor.tabs');
  const tModel = useI18nTranslations('agentEditor.modelView');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const catalog = useLocalizedAgentConfigCatalog();
  const tCapabilities = useI18nTranslations('agentCapabilities');
  const labelOf = (key: AgentConfigSectionKey) =>
    key === 'model' && program
      ? tModel('programTitle')
      : key === 'tools'
      ? tCapabilities('toolsTitle')
      : (catalog.sections.find((s) => s.key === key)?.label ?? key);
  const viewRows = (keys: readonly AgentConfigSectionKey[]): AgentRailItem[] =>
    keys
      .filter((key) => views.includes(key))
      .map((key) => ({ key, label: labelOf(key), href: sectionLocationHref(pathname, key) }));
  const [general, access, runtime] = catalog.groups;
  return [
    {
      key: 'general',
      label: general,
      items: [
        { key: 'overview', label: t('tabOverview'), href: agentLocationHref(pathname, 'overview') },
        { key: 'basics', label: labelOf('basics'), href: agentLocationHref(pathname, 'basics') },
        ...(onPeople ? [{ key: 'people' as const, label: labelOf('people'), href: pathname, onSelect: onPeople }] : []),
        {
          key: 'triggers',
          label: t('tabTriggers'),
          href: agentLocationHref(pathname, 'triggers'),
          count: counts.triggerCount || undefined,
        },
      ],
    },
    { key: 'access', label: access, items: viewRows(RAIL_ACCESS) },
    { key: 'abilities', label: t('railAbilities'), items: viewRows(RAIL_ABILITIES) },
    { key: 'runtime', label: runtime, items: viewRows(['model', 'workspace']) },
  ];
}

/**
 * Access is what the agent may reach, in the words a person's access uses:
 * the other agents first (what it may change about them, which it may call),
 * then what it works through, and the raw Kortix API rules last. Abilities
 * are what it knows how to do. The URLs keep their tabs (`agent-tabs.ts`);
 * only the rail groups.
 */
const RAIL_ACCESS = ['agents', 'connectors', 'channels', 'secrets', 'apps', 'drives', 'actions'] as const satisfies readonly AgentConfigSectionKey[];
const RAIL_ABILITIES = ['skills', 'commands', 'extensions', 'tools'] as const satisfies readonly AgentConfigSectionKey[];

/** The rail beside the one scroller. */
function RailLayout({ rail, children }: { rail: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      {rail}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}

// ─── Header actions ──────────────────────────────────────────────────────────

/**
 * Share, Call, Start session, and the ⋯ menu. Share renders for everyone and gates
 * itself on `project.members.manage`. The ⋯ menu needs `project.agent.write`.
 * Call (behind the project's `voice_call` flag) starts a session on this agent
 * with its call open, so it is offered only where Start session is.
 * Start session boots a session
 * on THIS agent through the sidebar's New session hook. A subagent is called
 * by other agents, never picked for a session, so its button is disabled with
 * the reason. Below `sm` Start session is an icon button.
 * Every control is the header row's 33px and `secondary`, as on every admin
 * page header: text buttons take no size, icon buttons `size="icon"`.
 */
function AgentActions({
  projectId,
  agent,
  config,
  canWrite,
  share,
  compact = false,
}: {
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  canWrite: boolean;
  /** The Share dialog, owned by the page so the Overview can open it too. */
  share: ShareState;
  /** The agent rail (`agent_rail`): its sidebar's New session starts a session, so Call and Start session are left out. */
  compact?: boolean;
}) {
  const t = useI18nTranslations('agentEditor.tabs');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const startSession = useNewProjectSession(projectId);
  const configure = useConfigureThread(projectId);
  const makeDefault = useDefaultAgent(projectId);
  const isDefault = config.default_agent === agent.name;
  const startBlocked = agent.enabled === false ? t('startDisabled') : null;
  const startLabel = tI18nComplete.raw('textb1c52ee3677d');
  const start = (
    <>
      <Button
        variant="secondary"
        disabled={startBlocked !== null}
        onClick={() => startSession({ create: { agent_name: agent.name } })}
        className="hidden sm:inline-flex"
      >
        <PlayIcon weight="fill" className="size-3.5 shrink-0" />
        {startLabel}
      </Button>
      <Button
        variant="secondary"
        size="icon"
        aria-label={startLabel}
        disabled={startBlocked !== null}
        onClick={() => startSession({ create: { agent_name: agent.name } })}
        className="sm:hidden"
      >
        <PlayIcon weight="fill" className="size-3.5" />
      </Button>
    </>
  );

  return (
    <>
      <AgentShareControl projectId={projectId} agentName={agent.name} open={share.open} onOpenChange={share.setOpen} />
      {/* A call starts its own session on this agent, so it is offered where Start session is. */}
      {startBlocked || compact ? null : <AgentCallButton projectId={projectId} agentName={agent.name} />}
      {compact ? null : startBlocked ? (
        <Hint label={startBlocked}>
          <span className="inline-flex">{start}</span>
        </Hint>
      ) : (
        start
      )}
      {canWrite ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary" size="icon" aria-label={tI18nComplete.raw('textf8d46c2570e7')}>
              <DotsThreeIcon className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              disabled={isDefault || agent.enabled === false || makeDefault.isPending}
              onSelect={() => makeDefault.mutate(agent.name)}
            >
              <StarIcon className="size-4" />
              {isDefault ? tI18nComplete.raw('texte8cb80e5c5cb') : tI18nComplete.raw('texte8f43f910a4e')}
            </DropdownMenuItem>
            {/* Both open the composer with the request to My Kortix, which proposes the change as a change request. */}
            <DropdownMenuItem
              disabled={configure.pending}
              onSelect={() => configure.compose(editConfigPrompt('agent', agent.name, agent.path))}
            >
              {/* A 16px tile, the menu's icon slot (Star, Trash): the labels share one edge. The row names the agent, so no hint. */}
              <AgentMark slug={MY_KORTIX_AGENT_NAME} tile={16} hint={false} />
              {t('askToEditAgent')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={configure.pending}
              onSelect={() => configure.compose(t('deletePrompt', { name: agent.name, path: agent.path }))}
            >
              <TrashIcon className="size-4" />
              {t('deleteAgent', { name: agentDisplayName(agent.name, agent.title) })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {configure.composer}
    </>
  );
}

// ─── Editable body ───────────────────────────────────────────────────────────

function EditableAgentPage({
  projectId,
  agent,
  config,
  initial,
  renderApps,
}: {
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  initial: AgentConfigBlock;
  renderApps?: RenderAgentApps;
}) {
  const tCapabilities = useI18nTranslations('agentCapabilities');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const locale = useLocale();
  const editor = useAgentDraft(initial);
  const options = useAgentEditorOptions(projectId);
  const update = useUpdateAgentConfig(projectId, agent.name);
  const configure = useConfigureThread(projectId);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const pathname = useUiPathname();
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled;
  const programAgentsOn = useFeatureFlag(projectId, 'program_agents').enabled;
  const views = useMemo<AgentConfigSectionKey[]>(
    () => AGENT_CONFIG_SECTIONS.map((s) => s.key).filter((k) => drivesOn || k !== 'drives'),
    [drivesOn],
  );
  const location = useAgentLocation(AGENT_TABS, views);
  const share = useShareDialog(location.open === 'share');
  const registryOptions = useMemo(
    () => registryGrantOptions({ manifest_raw: config.manifest_raw, agents: toArray(config.agents) }, agent.name),
    [config.manifest_raw, config.agents, agent.name],
  );
  const skillsOptions = toArray(config.skills).map((skill) => ({
    id: skill.name,
    label: skill.name,
    description: skill.description ?? undefined,
  }));
  const surface = { kind: 'agent', agentName: agent.name } as const;
  const defaultAgent = config.default_agent;
  const name = agentDisplayName(agent.name, agent.title);
  const sourcePath = editor.draft.file ?? configEntitySourcePath(agent.path);

  const { draft, set } = editor;
  const secretsGrant = useAgentGrant(draft.secrets, (v) => set('secrets', v));
  const appsGrant = useAgentGrant(draft.apps, (v) => set('apps', v));
  const builtInRow = useBuiltInConnectorRows(draft.kortix_permissions ?? draft.kortix_cli, (v) => set('kortix_permissions', v));
  const tAccess = useI18nTranslations('agentAccess');

  const facts = useOverviewFacts(projectId, agent.name, config, draft);
  const spacesOn = useSpacesEnabled(projectId);

  // The Connectors view saves at once; a change that also edits kortix.yaml
  // (a connector removed) becomes this draft's baseline.
  const onConnectionsSaved = useCallback(async () => {
    const fresh = await getAgentConfig(projectId, agent.name).catch(() => null);
    if (fresh?.block) editor.rebase(fresh.block);
  }, [projectId, agent.name, editor]);
  // The Kortix view's rules: their draft saves with this page's Save bar too.
  const [rulesDraft, setRulesDraft] = useState<RulesDraftHost | null>(null);
  // The view whose Kortix rules the draft holds: the Agents view or the Kortix API view.
  const [rulesDraftView, setRulesDraftView] = useState<'actions' | 'agents'>('actions');
  // Stable: the rules editor reports its draft from an effect that depends on this callback.
  const onActionsDraft = useCallback((host: RulesDraftHost | null) => {
    setRulesDraft(host);
    setRulesDraftView('actions');
  }, []);
  const onAgentsDraft = useCallback((host: RulesDraftHost | null) => {
    setRulesDraft(host);
    setRulesDraftView('agents');
  }, []);
  const [rulesSaving, setRulesSaving] = useState(false);
  const dirty = editor.isDirty || rulesDraft !== null;
  const pending = update.isPending || rulesSaving;

  const onSave = useCallback(async (): Promise<boolean> => {
    if (!dirty || pending) return !dirty;
    try {
      if (editor.isDirty) {
        const response = await update.mutateAsync(editor.draft);
        editor.commit(response.block ?? editor.draft);
      }
      if (rulesDraft) {
        setRulesSaving(true);
        try {
          await rulesDraft.save();
        } finally {
          setRulesSaving(false);
        }
      }
      successToast(tI18nComplete('text6b0bbffdbd6e', { value0: name }));
      return true;
    } catch (e) {
      errorToast((e as Error)?.message ?? tI18nComplete.raw('text166442c65e8e'));
      return false;
    }
  }, [dirty, pending, editor, update, rulesDraft, name, tI18nComplete]);
  const saveNow = useCallback(() => void onSave(), [onSave]);

  // Tab links change only the query on this path: the draft survives them, so
  // the guard lets them through.
  const leaveGuard = useUnsavedChangesGuard(dirty, pathname);
  useSaveShortcut(dirty, saveNow);

  const canManageMembers = useCanManageMembers(projectId);
  // The agent rail (`agent_rail`): the workspace sidebar lists this page's rows on desktop.
  const agentRailOn = useFeatureFlag(projectId, 'agent_rail').enabled;
  const railGroups = useRailGroups(
    pathname,
    views,
    facts,
    canManageMembers ? () => share.setOpen(true) : undefined,
    programAgentsOn && typeof editor.draft.run === 'string',
  );
  const railItems = railGroups.flatMap((group) => group.items);
  const dirtyItems = useMemo(() => {
    const items = changedItems(editor.draft, editor.baseline);
    return rulesDraft && !items.includes(rulesDraftView) ? [...items, rulesDraftView] : items;
  }, [editor.draft, editor.baseline, rulesDraft, rulesDraftView]);
  const changed = new Intl.ListFormat(locale, { type: 'conjunction' }).format(
    dirtyItems.map((key) => railItems.find((item) => item.key === key)?.label ?? key),
  );

  const editorSection = (view: AgentConfigSectionKey) => (
    <AgentConfigSections
      section={view}
      editor={editor}
      options={options}
      skillsOptions={skillsOptions}
      registryOptions={registryOptions}
      apps={null}
      drives={
        <AgentDrivesSection projectId={projectId} agentName={agent.name} />
      }
      sectionStyle="tab"
    />
  );

  const body = (() => {
    const view = location.view;
    switch (location.tab) {
      case 'basics':
        return (
          <AgentTabBody>
            <AgentOverview
              part="basics"
              projectId={projectId}
              agent={agent}
              config={config}
              block={draft}
              prompt={editor.oc.prompt ?? ''}
              editor={editor}
              sourcePath={sourcePath}
              showSpace={spacesOn}
            />
          </AgentTabBody>
        );
      case 'overview':
        return (
          <AgentTabBody>
            <AgentOverview
              agent={agent}
              config={config}
              block={draft}
              prompt={editor.oc.prompt ?? ''}
              editor={editor}
              sourcePath={sourcePath}
              showSpace={spacesOn}
              onAskMyKortix={() => configure.compose(editConfigPrompt('agent', agent.name, agent.path))}
              focusInstructions={location.open === 'instructions'}
            />
          </AgentTabBody>
        );
      case 'access':
      case 'runtime': {
        if (!view) return null;
        // Every Access view is the ONE component Project admin shows for the
        // same library, in agent mode: the agent's grant row and a switch per
        // item over the project's catalog (Marko, 2026-10-27).
        if (view === 'skills' || view === 'tools' || view === 'extensions') {
          const Page = view === 'skills' ? SkillsPage : view === 'tools' ? ToolsPage : ExtensionsPage;
          return (
            <Embedded agentName={agent.name} column={RAIL_COLUMN}>
              <Page
                projectId={projectId}
                agent={{ name: agent.name, editor }}
                footer={
                  view === 'tools' ? (
                    <AgentApprovalRules
                      projectId={projectId}
                      editor={editor}
                      rules={
                        <EditorSectionStyleProvider value="panel">
                          <ToolsSection
                            permission={editor.oc.permission}
                            onChange={(next) => editor.setOc('permission', next)}
                            title={tCapabilities('rulesTitle')}
                          />
                        </EditorSectionStyleProvider>
                      }
                    />
                  ) : undefined
                }
              />
            </Embedded>
          );
        }
        if (view === 'channels')
          return (
            <AgentTabBody className={RAIL_COLUMN}>
              <AgentChannels projectId={projectId} agentName={agent.name} agentLabel={name} />
            </AgentTabBody>
          );
        if (view === 'actions' || view === 'agents')
          return (
            <AgentTabBody className={`${RAIL_COLUMN} space-y-5`}>
              <AgentKortixView
                key={view}
                projectId={projectId}
                agentName={agent.name}
                agentLabel={name}
                kortixPermissions={draft.kortix_permissions ?? draft.kortix_cli}
                onKortixChange={(on) => set('kortix_permissions', on ? 'all' : 'none')}
                canManageRole={canManageMembers}
                canEditRules
                part={view === 'agents' ? 'agents' : 'operations'}
                onDraft={view === 'agents' ? onAgentsDraft : onActionsDraft}
              />
            </AgentTabBody>
          );
        if (view === 'connectors') {
          return (
            <AgentTabBody className={`${RAIL_COLUMN} space-y-5`}>
              <AgentConnections projectId={projectId} agentName={agent.name} agentLabel={name} kortixHref={sectionLocationHref(pathname, 'actions')} onSaved={onConnectionsSaved} />
            </AgentTabBody>
          );
        }
        if (view === 'secrets')
          return (
            <Embedded agentName={agent.name} column={RAIL_COLUMN}>
              <SecretsPage projectId={projectId} surface={surface} grant={secretsGrant} />
            </Embedded>
          );
        if (view === 'apps' && renderApps)
          return (
            <Embedded agentName={agent.name} column={RAIL_COLUMN}>
              {renderApps({ agentName: agent.name, grant: appsGrant, needsAppRead: !grantsAppRead(draft.kortix_permissions ?? draft.kortix_cli) })}
            </Embedded>
          );
        if (view === 'drives')
          return (
            <Embedded agentName={agent.name} column={RAIL_COLUMN}>
              <AgentDrivesSection projectId={projectId} agentName={agent.name} />
            </Embedded>
          );
        // Model is this agent's model only. The project-wide gateway screens
        // (providers, routing, costs, logs) live once, in Project admin.
        if (view === 'model')
          return (
            <AgentTabBody>
              <AgentModelView
                oc={editor.oc}
                setOc={editor.setOc}
                footer={<ProjectModelsLink projectId={projectId} />}
                program={
                  programAgentsOn && typeof editor.draft.run === 'string'
                    ? {
                        command: editor.draft.run,
                        onChange: (next) => editor.set('run', next),
                        timeout: editor.draft.timeout,
                        onTimeoutChange: (next) => editor.set('timeout', next),
                      }
                    : undefined
                }
              />
            </AgentTabBody>
          );
        return (
          <AgentTabBody className={`${view === 'workspace' ? CENTER_COLUMN : RAIL_COLUMN} space-y-5`}>
            <CapabilityShellEmbedProvider value={{ agentName: agent.name }}>{editorSection(view)}</CapabilityShellEmbedProvider>
          </AgentTabBody>
        );
      }
      case 'triggers':
        return (
          <Embedded agentName={agent.name}>
            <TriggersPage projectId={projectId} surface={surface} defaultAgent={defaultAgent} />
          </Embedded>
        );
    }
  })();

  return (
    // Embedded screens leave through the router too (a configure session):
    // they ask the same question as a link click.
    <LeaveGuardProvider value={leaveGuard.confirmLeave}>
      <div className="relative flex h-full min-h-0 flex-1 flex-col">
        <AgentBreadcrumbHeader
          bare={agentRailOn}
          listHref={capabilityTabHref(projectId, 'agent')}
          slug={agent.name}
          title={name}
          badges={<HeaderBadges agent={agent} config={config} block={draft} />}
          actions={
            <AgentActions
              compact={agentRailOn}
              projectId={projectId}
              agent={agent}
              config={config}
              canWrite
              share={share}
            />
          }
        />
        <RailLayout rail={<AgentRail groups={railGroups} active={railKeyOf(location)} dirty={dirtyItems} desktop={!agentRailOn} />}>
          {body}
        </RailLayout>
        <SaveBar
          dirty={dirty}
          pending={pending}
          changed={changed}
          onDiscard={() => setConfirmDiscard(true)}
          onSave={saveNow}
        />
        <ConfirmDialog
          open={confirmDiscard}
          onOpenChange={setConfirmDiscard}
          title={tI18nComplete.raw('text3b13192b9d88')}
          description={tI18nComplete('text8a36cce34f68', { value0: name })}
          confirmLabel={tI18nComplete.raw('texteb1a70e39274')}
          cancelLabel={tI18nComplete.raw('texte76fd2add010')}
          confirmVariant="destructive"
          onConfirm={() => {
            setConfirmDiscard(false);
            editor.discard();
            rulesDraft?.discard();
          }}
        />
        <LeaveDialog
          open={leaveGuard.asking}
          changed={changed}
          pending={pending}
          onStay={leaveGuard.stay}
          onLeave={leaveGuard.leave}
          onSaveAndLeave={async () => {
            if (await onSave()) leaveGuard.leave();
          }}
        />
        {configure.composer}
      </div>
    </LeaveGuardProvider>
  );
}

// ─── Read-only body ──────────────────────────────────────────────────────────

/** A reader's tabs and views: what can be shown without the editor. */
const READ_ONLY_VIEWS: readonly AgentConfigSectionKey[] = ['agents', 'actions', 'model'];

function ReadOnlyAgentPage({
  projectId,
  agent,
  config,
  block,
  canWrite,
}: {
  projectId: string;
  agent: Agent;
  config: ProjectConfigSummary;
  block: AgentConfigBlock;
  /** A writer on a read-only answer keeps Make default and Ask My Kortix to edit. */
  canWrite: boolean;
}) {
  const t = useI18nTranslations('agentEditor.tabs');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const pathname = useUiPathname();
  const sourcePath = configEntitySourcePath(agent.path);
  // The served block carries the prompt when the read returned it; otherwise
  // read the agent's source file.
  const fileQuery = useQuery({
    queryKey: ['entity-file-content', projectId, sourcePath],
    queryFn: () => readProjectFile(projectId, sourcePath),
    staleTime: 30_000,
    enabled: block.behavior?.prompt === undefined,
  });
  const prompt = block.behavior?.prompt ?? (fileQuery.data ? stripFrontmatter(fileQuery.data.content) : null);
  const views = useMemo(() => {
    const own = ACCESS_VIEWS.filter((v) => v === 'agents' || v === 'skills' || v === 'connectors' || v === 'secrets' || v === 'apps' || v === 'actions');
    return [...own, 'model'] as AgentConfigSectionKey[];
  }, []);
  const location = useAgentLocation(AGENT_TABS, READ_ONLY_VIEWS);
  const share = useShareDialog(location.open === 'share');
  const facts = useOverviewFacts(projectId, agent.name, config, block);
  const spacesOn = useSpacesEnabled(projectId);
  const canManageMembers = useCanManageMembers(projectId);
  const agentRailOn = useFeatureFlag(projectId, 'agent_rail').enabled;
  const railGroups = useRailGroups(pathname, READ_ONLY_VIEWS, facts, canManageMembers ? () => share.setOpen(true) : undefined);
  const name = agentDisplayName(agent.name, agent.title);
  // A reader has a page for Kortix permissions and Model only. Every other
  // Access row shows its grant by name on the Overview and links nowhere.
  const banner = (
    <BannerAlert variant="default" ><BannerAlertMedia><LockSimpleIcon /></BannerAlertMedia><BannerAlertTitle>{t('readOnlyTitle')}</BannerAlertTitle><BannerAlertDescription>
      {t.rich('readOnlyBody', { code: (chunks) => <span className="font-mono">{chunks}</span> })}
    </BannerAlertDescription></BannerAlert>
  );

  const body = (() => {
    switch (location.tab) {
      case 'basics':
        return (
          <AgentTabBody className="space-y-6">
            {banner}
            <AgentOverview
              part="basics"
              projectId={projectId}
              agent={agent}
              config={config}
              block={block}
              prompt={prompt}
              sourcePath={sourcePath}
              showSpace={spacesOn}
            />
          </AgentTabBody>
        );
      case 'overview':
        return (
          <AgentTabBody className="space-y-6">
            {banner}
            <AgentOverview
              agent={agent}
              config={config}
              block={block}
              prompt={prompt}
              sourcePath={sourcePath}
              showSpace={spacesOn}
            />
          </AgentTabBody>
        );
      case 'access':
      case 'runtime':
        return (
          <AgentTabBody className={`${location.view === 'model' || location.view === 'workspace' ? CENTER_COLUMN : RAIL_COLUMN} space-y-6`}>
            {banner}
            <EditorSectionStyleProvider value="panel">
              {location.view === 'model' ? (
                <div className="space-y-3">
                  <AgentModel projectId={projectId} agentName={agent.name} />
                  <p className="text-muted-foreground text-xs text-pretty">{tI18nComplete.raw('text9dee2a1acfd9')}</p>
                </div>
              ) : (
                <div className="space-y-8">
                  {location.view === 'actions' || location.view === 'agents' ? (
                    <AgentKortixView
                      key={location.view}
                      part={location.view === 'agents' ? 'agents' : 'operations'}
                      projectId={projectId}
                      agentName={agent.name}
                      agentLabel={agentDisplayName(agent.name, agent.title)}
                      kortixPermissions={block.kortix_permissions ?? block.kortix_cli}
                      canManageRole={false}
                      canEditRules={false}
                    />
                  ) : (
                    /* The manifest allowlist, read-only for a reader. */
                    <AgentScope projectId={projectId} agentName={agent.name} scope={agent.scope} />
                  )}
                </div>
              )}
            </EditorSectionStyleProvider>
          </AgentTabBody>
        );
      case 'triggers':
        // The same Triggers screen; its own controls decide what a reader may change.
        return (
          <Embedded agentName={agent.name}>
            <TriggersPage
              projectId={projectId}
              surface={{ kind: 'agent', agentName: agent.name }}
              defaultAgent={config.default_agent}
            />
          </Embedded>
        );
    }
  })();

  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col">
      <AgentBreadcrumbHeader
        bare={agentRailOn}
        listHref={capabilityTabHref(projectId, 'agent')}
        slug={agent.name}
        title={name}
        badges={<HeaderBadges agent={agent} config={config} block={block} />}
        actions={
          <AgentActions
            compact={agentRailOn}
            projectId={projectId}
            agent={agent}
            config={config}
            canWrite={canWrite}
            share={share}
          />
        }
      />
      <RailLayout rail={<AgentRail groups={railGroups} active={railKeyOf(location)} desktop={!agentRailOn} />}>
        {body}
      </RailLayout>
    </div>
  );
}

