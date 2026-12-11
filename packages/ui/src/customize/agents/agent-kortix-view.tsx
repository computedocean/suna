'use client';

/**
 * The agent page's Kortix view: everything that decides what this agent may do
 * in Kortix, on one page.
 *
 *   Kortix API    on or off (`kortix_permissions`: `"*"` / none)
 *   Role          the most it can reach, like a person's role (the IAM ceiling)
 *   Rules         per topic and per action: Allow, Ask or Block, the agent's
 *                 own rule set on the `kortix` connector
 *
 * An action outside the role is locked in the rules: no rule can let it
 * through. People-only actions always ask. The rules save with the agent
 * page's Save bar, together with the switch.
 */

import { getProjectDetail, getRolePermissions, listConnectors, listOperations, listRoles, type AgentGrantSetV2 } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { useAgentRoles } from '../../access/access/agent-role';
import { RoleSelect, builtinRoleLabel, type RoleValue } from '../../access/access/role-select';
import { useTranslations as useI18nTranslations } from '../../i18n';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { Skeleton } from '../../primitives/skeleton';
import { Switch } from '../../primitives/switch';
import { errorToast, successToast } from '../../primitives/toast';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { useAgentConnectorAccess } from '../access/use-connector-access';
import { toArray } from '../shared/utils';
import { ConnectorTools, type RulesDraftHost } from '../connectors/detail/connector-tools';
import { EditorSection, SettingBlock, SettingRow } from '../sections/view/agent-editor-primitives';

/** Actions every agent with Kortix on holds, whatever its role (`agent-principal.ts`). */
const ALWAYS_REACHED = new Set(['none', 'project.read']);

/** The agent's operations its role does not reach. Null: no role bound, the default reaches them all. */
export function operationsOutsideRole(
  operations: ReadonlyArray<{ id: string; action: string; exposure: string }>,
  roleActions: ReadonlySet<string> | null,
): Set<string> | null {
  if (!roleActions) return null;
  return new Set(
    operations
      .filter((op) => op.exposure === 'agent' && !ALWAYS_REACHED.has(op.action) && !roleActions.has(op.action))
      .map((op) => op.id),
  );
}

export function AgentKortixView({
  projectId,
  agentName,
  agentLabel,
  kortixPermissions,
  onKortixChange,
  canManageRole,
  canEditRules,
  onDraft,
  part = 'operations',
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The agent's `kortix_permissions`: the editor's draft, or the committed block when read-only. */
  kortixPermissions: AgentGrantSetV2 | undefined;
  /** Turns Kortix on (`"*"`) or off. Absent when read-only. */
  onKortixChange?: (on: boolean) => void;
  canManageRole: boolean;
  canEditRules: boolean;
  /** The page's Save bar saves the rules. */
  onDraft?: (host: RulesDraftHost | null) => void;
  /**
   * `agents`: only what this agent may do to other agents (the Agents view).
   * `operations`: the Kortix API switch, role and operation rules.
   * `all`: both under one rules editor, so one draft holds them (the one
   * agent editor's In Kortix row). With the Kortix API off it still shows
   * what the agent may do to other agents.
   * `access`: the Kortix API switch and the role, no rules (the editor's In
   * Kortix row). `rules`: the rules alone, as `all` holds them (its Rules row).
   */
  part?: 'agents' | 'operations' | 'all' | 'access' | 'rules';
}) {
  const t = useI18nTranslations('agentRole');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const detail = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), ...contract('config') });
  const accountId = detail.data?.project?.account_id;
  const { roles, isLoading, hidden, setRole } = useAgentRoles(accountId, projectId);
  const mine = roles.find((r) => r.agentName === agentName);
  const legacyList = Array.isArray(kortixPermissions) && kortixPermissions.length > 0 ? kortixPermissions : null;
  const kortixOn = !(kortixPermissions === undefined || kortixPermissions === 'none' || (Array.isArray(kortixPermissions) && kortixPermissions.length === 0));

  // The role's actions, read from the role itself: the ceiling the API checks.
  const roleList = useQuery({
    queryKey: ['iam-roles', accountId],
    queryFn: () => listRoles(accountId!),
    enabled: Boolean(accountId) && mine !== undefined && mine.value.kind !== 'none',
    staleTime: 60_000,
  });
  const roleId = roleIdOf(mine?.value, roleList.data);
  const rolePermissions = useQuery({
    queryKey: ['iam-role-permissions', accountId, roleId],
    queryFn: () => getRolePermissions(accountId!, roleId!),
    enabled: Boolean(accountId && roleId),
    staleTime: 60_000,
  });
  const roleLabel = roleLabelOf(mine?.value, roleList.data, tI18nComplete) ?? t('defaultRole');
  const outsideRole = useMemo(
    () =>
      mine?.value.kind === 'none' || !rolePermissions.data
        ? null
        : operationsOutsideRole(listOperations(), new Set(rolePermissions.data.actions)),
    [mine?.value.kind, rolePermissions.data],
  );

  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const kortix = connectors.data?.connectors.find((c) => c.slug === KORTIX_CONNECTOR_SLUG);
  const access = useAgentConnectorAccess(projectId, agentName);
  const kortixCell = access.data?.connectors.find((c) => c.slug === KORTIX_CONNECTOR_SLUG);
  // Every way the role read can end: no identity yet or hidden (no role to
  // lock by), no role bound, the role's actions, or a failed read. Each one
  // settles; only a read in flight waits.
  const roleReady =
    !detail.isPending &&
    !isLoading &&
    (!mine ||
      mine.value.kind === 'none' ||
      rolePermissions.isSuccess ||
      rolePermissions.isError ||
      roleList.isError ||
      (roleList.isSuccess && !roleId));
  // The rules are gated on the server (`project.connector.write`): a viewer
  // who may not edit them, or whose read answers 403, is told who sets them.
  // A 403 is an answer, not a load to wait for.
  const rulesHidden = !canEditRules || (access.error as { status?: number } | null)?.status === 403;
  // Both reads answered and the `kortix` rules are still not there: say so,
  // never a skeleton that waits forever (prod 2026-12-10).
  const rulesFailed =
    !rulesHidden &&
    (connectors.isError || access.isError || (connectors.isSuccess && access.isSuccess && (!kortix || !kortixCell)));
  // The agents kortix.yaml declares, for "Configure other agents".
  const otherAgents = useMemo(
    () =>
      toArray(detail.data?.config?.agents)
        .filter((agent) => agent.name !== agentName)
        .map((agent) => ({ name: agent.name, label: agentDisplayName(agent.name, agent.title) })),
    [detail.data?.config?.agents, agentName],
  );

  const rulesEditor = (editorPart: 'agents' | 'operations' | undefined) =>
    rulesHidden ? (
      <p className="text-muted-foreground text-sm text-pretty" data-testid="agent-rules-hidden">
        {tI18nComplete.raw('textdb7d057a2f68')} {kortix?.name ?? 'Kortix'} {tI18nComplete.raw('text24984f203fd7')}
      </p>
    ) : rulesFailed ? (
      <ErrorState
        size="sm"
        title={tI18nComplete.raw('textff6065190563')}
        description={(access.error as Error | null)?.message || tI18nComplete.raw('texta47c08d35337')}
        action={
          <Button variant="outline" onClick={() => void Promise.all([connectors.refetch(), access.refetch()])}>
            {tI18nComplete.raw('text942087cc2d41')}
          </Button>
        }
      />
    ) : !kortix || !kortixCell || !roleReady ? (
      <div className="space-y-2">
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} className="h-12 rounded-lg" />
        ))}
      </div>
    ) : (
      <ConnectorTools
        projectId={projectId}
        connector={kortix}
        displayName={kortix.name ?? 'Kortix'}
        canWrite={canEditRules}
        onChanged={() => void connectors.refetch()}
        agent={{
          name: agentName,
          label: agentLabel,
          ruleSet: kortixCell.policy_set,
          ruleSets: kortixCell.policy_sets,
          outsideRole,
          roleLabel,
          otherAgents,
        }}
        onDraft={onDraft}
        part={editorPart}
      />
    );

  // The boundary holds whether or not the agent calls the Kortix API itself.
  if (part === 'agents') return <div data-testid="agent-agents">{rulesEditor('agents')}</div>;

  const rulesBody = !kortixOn ? (
    <>
      <p className="text-muted-foreground text-sm text-pretty" data-testid="agent-kortix-off">
        {t('kortixOff', { agent: agentLabel })}
      </p>
      {part === 'operations' ? null : rulesEditor('agents')}
    </>
  ) : (
    rulesEditor(part === 'operations' ? 'operations' : undefined)
  );
  if (part === 'rules') {
    return (
      <div data-testid="agent-kortix-rules">
        {/* Bare: the rules draw their own tables, so no box around them. */}
        <EditorSection title={t('rulesTitle')} description={t('rulesDescription', { agent: agentLabel })} bare>
          {rulesBody}
        </EditorSection>
      </div>
    );
  }

  return (
    <div className="space-y-8" data-testid="agent-kortix">
      <EditorSection title={t('sectionTitle')} description={t('description', { agent: agentLabel })}>
        <SettingRow label={t('kortixApi')} help={t('kortixApiHelp', { agent: agentLabel })}>
          <Switch
            aria-label={t('kortixApi')}
            checked={kortixOn}
            disabled={!onKortixChange}
            onCheckedChange={(on) => onKortixChange?.(on)}
          />
        </SettingRow>
        <SettingRow label={t('role')} help={t('roleHelp')}>
          <div className="flex sm:justify-end" data-testid="agent-role-select">
            {isLoading || detail.isPending ? (
              <Skeleton className="h-8 w-40 rounded-lg" />
            ) : hidden || !accountId ? (
              <span className="text-muted-foreground text-sm">{t('roleHidden')}</span>
            ) : !mine ? (
              <span className="text-muted-foreground text-sm">{t('noIdentity')}</span>
            ) : (
              <RoleSelect
                scope="project"
                accountId={accountId}
                ariaLabel={t('role')}
                value={mine.value}
                allowNone
                noneLabel={t('defaultRole')}
                disabled={!canManageRole || setRole.isPending}
                onChange={(next) =>
                  setRole.mutate(
                    { agentName, next },
                    {
                      onSuccess: () => successToast(t('roleSaved', { agent: agentLabel })),
                      onError: (e) => errorToast((e as Error).message || t('roleFailed')),
                    },
                  )
                }
              />
            )}
          </div>
        </SettingRow>
      </EditorSection>

      {legacyList ? (
        <EditorSection title={t('legacyTitle')} description={t('legacyDescription', { count: legacyList.length })}>
          <SettingBlock label={t('legacyListLabel')} help={t('legacyListHelp')}>
            <ul className="flex flex-wrap gap-1" data-testid="agent-legacy-permissions">
              {legacyList.map((action) => (
                <li key={action}>
                  <Badge variant="outline" size="xs" className="font-mono">
                    {action}
                  </Badge>
                </li>
              ))}
            </ul>
          </SettingBlock>
        </EditorSection>
      ) : null}

      {part === 'access' ? null : (
        <EditorSection title={t('rulesTitle')} description={t('rulesDescription', { agent: agentLabel })}>
          {rulesBody}
        </EditorSection>
      )}
    </div>
  );
}

function roleIdOf(value: RoleValue | undefined, roles: ReadonlyArray<{ role_id: string; key: string; is_system: boolean }> | undefined): string | null {
  if (!value || value.kind === 'none') return null;
  if (value.kind === 'custom') return value.roleId;
  return roles?.find((r) => r.is_system && r.key === value.role)?.role_id ?? null;
}

function roleLabelOf(
  value: RoleValue | undefined,
  roles: ReadonlyArray<{ role_id: string; name: string }> | undefined,
  tI18nComplete: Parameters<typeof builtinRoleLabel>[2],
): string | null {
  if (!value || value.kind === 'none') return null;
  if (value.kind === 'builtin') return builtinRoleLabel('project', value.role, tI18nComplete);
  return roles?.find((r) => r.role_id === value.roleId)?.name ?? null;
}
