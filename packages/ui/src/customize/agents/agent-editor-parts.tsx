'use client';

/**
 * The agent page's shared parts: the reads behind its counts, the frame an
 * embedded resource screen sits in, and small pure helpers. The flag-off page
 * (`agent-page.tsx`) and the one agent editor (`agent-editor.tsx`) both use
 * them.
 */

import {
  type AgentConfigBlock,
  type AgentGrantSetV2,
  isPrimaryAgent,
  listProjectResourceGrants,
  type ProjectConfigSummary,
} from '@kortix/sdk';
import { contract, qk, useProjectAccountId, useUnifiedTriggers } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { adminPath } from '../../lib/routes';
import { UiLink as Link } from '../../providers/ui-provider';
import { agentEditorOptionQueries } from '../sections/view/agent-editor';
import type { AgentGrant } from '../shared/agent-resource-scope';
import { CapabilityShellEmbedProvider } from '../shared/capability-page-shell';
import { toArray } from '../shared/utils';
import type { OverviewFacts } from './agent-overview';

/**
 * A host's Apps screen in agent mode: the ONE Apps component (it lives in
 * the host app) with this agent's grant. Without it Access → Apps is hidden.
 */
export type RenderAgentApps = (args: { agentName: string; grant: AgentGrant; needsAppRead: boolean }) => ReactNode;

/** Whether the caller may share the agent: the rail's People row needs it. */
export function useCanManageMembers(projectId: string): boolean {
  const accountId = useProjectAccountId(projectId);
  return useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, { accountId }).allowed === true;
}

/** How many triggers start this agent (kortix.yaml and runtime), and how
 *  many grants name it. `GET /triggers/all` leaves out what the caller may not read. */
export function useAgentUseCounts(projectId: string, agentName: string, config: ProjectConfigSummary) {
  const accountId = useProjectAccountId(projectId);
  const canManageMembers =
    useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, { accountId }).allowed === true;
  const triggers = useUnifiedTriggers(projectId);
  const grants = useQuery({
    queryKey: qk.project.resourceGrants(projectId),
    queryFn: () => listProjectResourceGrants(projectId),
    enabled: canManageMembers,
    retry: false,
    ...contract('inventory'),
  });
  // A trigger stored as `default` starts the project's default agent.
  const fallback = config.default_agent ?? null;
  return {
    triggerCount: triggers.data
      ? triggers.data.triggers.filter(
          (a) => a.target.kind === 'agent' && (a.target.agent === 'default' && fallback ? fallback : a.target.agent) === agentName,
        ).length
      : undefined,
    peopleCount: grants.data
      ? grants.data.grants.filter((g) => g.resource_type === 'agent' && g.resource_id === agentName).length
      : undefined,
  };
}

/** The Overview's catalog totals and the connectors that need a sign-in. */
export function useOverviewFacts(
  projectId: string,
  agentName: string,
  config: ProjectConfigSummary,
  block: AgentConfigBlock,
): OverviewFacts {
  const queries = agentEditorOptionQueries(projectId);
  const connectors = useQuery(queries.connectors);
  const secrets = useQuery(queries.secrets);
  const counts = useAgentUseCounts(projectId, agentName, config);
  const all = connectors.data?.connectors ?? [];
  const granted = block.connectors;
  const needsSignIn = all
    .filter((c) => c.status === 'needs_auth' && (granted === 'all' || (Array.isArray(granted) && granted.includes(c.slug))))
    .map((c) => c.slug);
  const secretIds = new Set((secrets.data?.items ?? []).map((s) => s.identifier));
  return {
    totals: {
      skills: toArray(config.skills).length,
      ...(connectors.data ? { connectors: all.length } : {}),
      ...(secrets.data ? { secrets: secretIds.size } : {}),
    },
    needsSignIn,
    ...counts,
  };
}

/**
 * The one column every Access and Runtime view sits in, embedded resource
 * screen or settings form alike: the same width, the same top offset.
 * Triggers is not a view: it keeps the full width its list
 * and detail split needs.
 */
/** A view beside the Capabilities or Access rail, centered in the space right of the rail. */
export const RAIL_COLUMN = 'mx-auto max-w-3xl';
/** A one-view tab (Workspace, Model): centered, the Overview's column. */
export const CENTER_COLUMN = 'mx-auto max-w-3xl';

/** Frames a full resource screen in agent scope, with `lead` atop its scroller. */
export function Embedded({
  agentName,
  lead,
  column,
  children,
}: {
  agentName: string;
  lead?: ReactNode;
  /** The view column (`RAIL_COLUMN`); omitted for Triggers. */
  column?: string;
  children: ReactNode;
}) {
  return (
    // A view in a column sits beside the rail, which names no view: the screen shows its own title.
    <CapabilityShellEmbedProvider value={{ agentName, lead, className: column, titled: column !== undefined }}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </CapabilityShellEmbedProvider>
  );
}

/** Runtime > Model's one way out to the project-wide model screens. */
export function ProjectModelsLink({ projectId }: { projectId: string }) {
  const t = useI18nTranslations('agentEditor.tabs');
  return (
    <p className="text-muted-foreground text-sm text-pretty">
      {t.rich('projectModelsLink', {
        link: (chunks) => (
          <Link
            href={adminPath(projectId, 'models')}
            className="text-foreground decoration-border hover:decoration-foreground underline underline-offset-4 transition-colors"
          >
            {chunks}
          </Link>
        ),
      })}
    </p>
  );
}

/** A markdown file's body without its frontmatter. */
export function stripFrontmatter(content: string): string {
  return content.replace(/^---\n[\s\S]*?\n---\n?/, '');
}

/** Whether a Kortix permissions grant lets the agent open project Apps. */
export function grantsAppRead(grant: AgentGrantSetV2 | null | undefined): boolean {
  return grant === 'all' || (Array.isArray(grant) && grant.includes('project.app.read'));
}

/** The block a reader sees when the agent-config read returned nothing. */
export function agentBlockFromScope(agent: ProjectConfigSummary['agents'][number]): AgentConfigBlock {
  const scope = agent.scope;
  return {
    enabled: agent.enabled,
    space: agent.space ?? undefined,
    sandbox: agent.sandbox ?? undefined,
    connectors: scope?.connectors,
    secrets: scope?.env,
    apps: scope?.apps,
    kortix_permissions: scope?.kortix_permissions ?? scope?.kortix_cli,
    behavior: {
      description: agent.description ?? undefined,
      model: agent.model ?? undefined,
      ...(isPrimaryAgent(agent) ? { primary: true } : {}),
    },
  };
}
