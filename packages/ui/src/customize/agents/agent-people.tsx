'use client';

/**
 * Who may use an agent. An agent's access is its IAM grants; there is no
 * second access model.
 *
 * An agent shown in the sidebar (a Bot) says whether it is Personal or a
 * Team agent. The sharing state comes from `bot.visibility`; `bot.personal`
 * only says the viewer created it (sharing keeps the owner, so it stays true).
 *
 * - Personal and not shared (`visibility: 'private'`): granted to its creator
 *   alone. "Share with workspace", for a person who may write agents (the
 *   right a Team agent needs), sits behind a confirm. It sends
 *   `visibility: 'workspace'`, which grants the agent to the whole workspace.
 * - Team: one row. A Team agent the viewer created says they own it.
 *
 * "Manage access" opens the Share dialog (`AgentShareDialog`): the same grants,
 * the same rules. It needs `project.members.manage`. Every person who may use
 * an agent gets their own one-to-one chat with it, so sharing never shows
 * anyone else's messages.
 */

import type { Bot } from '@kortix/sdk';
import { useProjectAccountId, useUpdateBot } from '@kortix/sdk/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { errorToast, successToast } from '../../primitives/toast';
import { AgentShareDialog } from './agent-share-dialog';

export function AgentPeople({
  projectId,
  agentName,
  agentLabel,
  bot,
  peopleCount,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The agent's Bot read; null for an agent that is not in the sidebar. */
  bot: Bot | null;
  /** How many grants name the agent, when the viewer may read them. */
  peopleCount?: number;
}) {
  const t = useTranslations('agentSettings.people');
  const accountId = useProjectAccountId(projectId);
  const mayWriteAgents = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;
  // The share dialog edits agent grants, which needs `project.members.manage`; without it the dialog renders nothing.
  const mayManageMembers = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, { accountId }).allowed === true;
  const mayManageAccess = mayManageMembers && (bot ? bot.access.share : true);
  const update = useUpdateBot(projectId);
  const mayShareWithWorkspace = !!bot && mayWriteAgents && bot.access.share;
  const [confirming, setConfirming] = useState(false);
  const [sharing, setSharing] = useState(false);
  const personal = !!bot?.personal && bot.visibility !== 'workspace';

  const manage = mayManageAccess ? (
    <Button variant={personal && mayShareWithWorkspace ? 'ghost' : 'secondary'} onClick={() => setSharing(true)}>
      {t('manage')}
    </Button>
  ) : null;

  const row = personal ? (
    <SettingsRow label={t('personalTitle')} description={t('personalHint', { name: agentLabel })}>
      {manage}
      {mayShareWithWorkspace ? (
        <Button variant="secondary" onClick={() => setConfirming(true)}>
          {t('shareWithWorkspace')}
        </Button>
      ) : null}
    </SettingsRow>
  ) : bot ? (
    <SettingsRow label={t('teamTitle')} description={t(bot.personal ? 'ownedHint' : 'teamHint', { name: agentLabel })}>
      {manage}
    </SettingsRow>
  ) : (
    <SettingsRow
      label={t('grantsTitle')}
      description={peopleCount === undefined ? t('grantsHint', { name: agentLabel }) : t('grantsCount', { count: peopleCount, name: agentLabel })}
    >
      {manage}
    </SettingsRow>
  );

  return (
    <>
      <SettingsRowGroup>{row}</SettingsRowGroup>
      {mayManageAccess ? <AgentShareDialog projectId={projectId} agentName={agentName} open={sharing} onOpenChange={setSharing} /> : null}
      {bot ? (
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={t('shareTitle', { name: agentLabel })}
          description={t('shareDescription', { name: agentLabel })}
          confirmLabel={t('share')}
          isPending={update.isPending}
          onConfirm={() =>
            update.mutate(
              { botId: bot.bot_id, input: { visibility: 'workspace' } },
              {
                onSuccess: () => {
                  setConfirming(false);
                  successToast(t('shared', { name: agentLabel }));
                },
                onError: () => errorToast(t('shareFailed')),
              },
            )
          }
        />
      ) : null}
    </>
  );
}
