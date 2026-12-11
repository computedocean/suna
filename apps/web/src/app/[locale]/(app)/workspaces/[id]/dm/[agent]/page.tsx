'use client';

import { notFound, useParams, useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { SpaceFileView } from '@/features/drives/space-file-view';
import { SpaceFolderView } from '@/features/drives/space-folder-view';
import { useProjectSendGate } from '@/hooks/projects/use-project-send-gate';
import { useFeatureFlag } from '@kortix/sdk/react';
import { isMyKortixAgentName, MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { uiRoutes } from '@kortix/ui';
import { AgentChatView } from '@kortix/ui/workspace';

/**
 * /workspaces/[id]/dm/[agent] — an agent's chat (flag `channels`): the
 * person's one chat with that agent, its DM space. Every message is a thread;
 * the agent's newest reply shows under it. My Kortix always opens the person's
 * own chat (`/chat`). Without `channels` the page does not exist. With Bots on
 * (`kortix_bot`) it opens the agent's Bot instead: one 1:1 chat per agent.
 */
export default function ProjectDmPage() {
  const { id, agent } = useParams<{ id: string; agent: string }>();
  const agentName = decodeURIComponent(agent);
  const router = useRouter();
  const channels = useFeatureFlag(id, 'channels');
  const bots = useFeatureFlag(id, 'kortix_bot');
  // A Bot's id is its agent's name; My Kortix's legacy name maps to its current one.
  const botId = bots.enabled && agentName.trim() ? (isMyKortixAgentName(agentName) ? MY_KORTIX_AGENT_NAME : agentName) : null;
  const botHref = botId ? (uiRoutes().bots?.(id, botId) ?? null) : null;
  const beforeSend = useProjectSendGate(id);
  const agentChat = channels.enabled && !isMyKortixAgentName(agentName);

  useEffect(() => {
    if (bots.isLoading) return;
    if (botHref) router.replace(botHref);
    else if (channels.enabled && !agentChat) router.replace(`${uiRoutes().project(id)}/chat`);
  }, [bots.isLoading, botHref, channels.enabled, agentChat, id, router]);

  if (botHref || bots.isLoading) return null;
  if (!channels.isLoading && !channels.enabled) notFound();
  if (!agentChat) return null;
  return (
    <AgentChatView
      projectId={id}
      agentName={agentName}
      beforeSend={beforeSend}
      renderFolder={(folder) => <SpaceFolderView projectId={id} {...folder} />}
      renderFile={(file) => <SpaceFileView projectId={id} {...file} />}
      chat
    />
  );
}
