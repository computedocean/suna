'use client';

/**
 * The channels an agent answers on: its phone numbers, email inboxes and chat
 * threads (Slack, Teams). Each is the agent's own resource: changing or moving
 * one is configuring the agent, which another agent may do only as the agent
 * boundary allows (apps/api projects/lib/agent-boundary-targets.ts). A number
 * or inbox with no agent set answers as the workspace's default agent.
 * Read-only here: the workspace's Channels page adds, moves and removes them.
 */
import { UiLink as Link } from '../../providers/ui-provider';
import type { ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { useChannelBindings } from '../../internal/hooks/use-channel-bindings';
import { useEmailInboxes } from '../../internal/hooks/channels/use-email-inboxes';
import { usePhoneNumbers } from '../../internal/hooks/channels/use-phone-numbers';
import { channelsHref } from '../../internal/lib/capability-tab-routes';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';

export interface ChannelRow {
  id: string;
  name: string;
  detail: string | null;
}

type Numbers = Array<{ phone_number: string; label: string; agent_name: string | null }>;
type Inboxes = Array<{ connection_id: string; email: string; display_name: string | null; agent_name: string | null }>;
type Bindings = Array<{ bindingId: string; platform: string; channelId: string; channelName: string | null; threadTitle?: string | null; effectiveAgent: { agent: string } }>;

/**
 * The channels that answer as `agentName`. A number or inbox with no agent set
 * answers as the workspace's default agent; a chat thread as its effective agent.
 */
export function agentChannelRows(
  agentName: string,
  input: { numbers: Numbers; inboxes: Inboxes; bindings: Bindings; defaultAgent: string | null },
): { phone: ChannelRow[]; email: ChannelRow[]; threads: ChannelRow[] } {
  const answersAs = (agent: string | null) => (agent ?? input.defaultAgent) === agentName;
  return {
    phone: input.numbers
      .filter((number) => answersAs(number.agent_name))
      .map((number) => ({ id: number.phone_number, name: number.label || number.phone_number, detail: number.label ? number.phone_number : null })),
    email: input.inboxes
      .filter((inbox) => answersAs(inbox.agent_name))
      .map((inbox) => ({ id: inbox.connection_id, name: inbox.display_name || inbox.email, detail: inbox.display_name ? inbox.email : null })),
    threads: input.bindings
      .filter((binding) => binding.effectiveAgent.agent === agentName)
      .map((binding) => ({
        id: binding.bindingId,
        name: binding.threadTitle ?? binding.channelName ?? binding.channelId,
        detail: binding.platform === 'teams' ? 'Teams' : binding.platform === 'slack' ? 'Slack' : binding.platform,
      })),
  };
}

/**
 * The channels that answer as `agentName`, and how many channels the
 * workspace has in all ("2 of 5"). `total` is undefined while a read is in flight.
 */
export function useAgentChannelRows(projectId: string, agentName: string) {
  const numbers = usePhoneNumbers(projectId);
  const inboxes = useEmailInboxes(projectId);
  const bindings = useChannelBindings(projectId);
  const loading = numbers.isPending || inboxes.isPending || bindings.isPending;
  const allNumbers = numbers.data?.numbers ?? [];
  const allInboxes = inboxes.data ?? [];
  const allBindings = bindings.data?.bindings ?? [];
  const rows = agentChannelRows(agentName, {
    numbers: allNumbers,
    inboxes: allInboxes,
    bindings: allBindings,
    defaultAgent: bindings.data?.projectDefaultAgent ?? null,
  });
  return {
    ...rows,
    loading,
    count: rows.phone.length + rows.email.length + rows.threads.length,
    total: loading ? undefined : allNumbers.length + allInboxes.length + allBindings.length,
  };
}

export function AgentChannels({ projectId, agentName, agentLabel }: { projectId: string; agentName: string; agentLabel: string }) {
  const t = useTranslations('agentChannels');
  const { phone: phoneRows, email: inboxRows, threads: threadRows, loading } = useAgentChannelRows(projectId, agentName);

  const group = (title: string, rows: readonly ChannelRow[]): ReactNode =>
    rows.length === 0 ? null : (
      <section className="space-y-2" key={title}>
        <p className="text-foreground text-sm font-medium">{title}</p>
        <ul className="border-border divide-border divide-y rounded-lg border px-3">
          {rows.map((row) => (
            <li key={row.id} className="flex min-w-0 items-center gap-3 py-2.5">
              <span className="text-foreground min-w-0 flex-1 truncate text-sm">{row.name}</span>
              {row.detail ? <span className="text-muted-foreground shrink-0 font-mono text-xs">{row.detail}</span> : null}
            </li>
          ))}
        </ul>
      </section>
    );

  return (
    <div className="space-y-6" data-testid="agent-channels">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-foreground text-sm font-medium">{t('title')}</p>
          <p className="text-muted-foreground text-xs text-pretty">{t('description', { agent: agentLabel })}</p>
        </div>
        <Button variant="outline" className="shrink-0" asChild>
          <Link href={channelsHref(projectId)}>{t('manage')}</Link>
        </Button>
      </div>
      {loading ? (
        <div className="space-y-2">
          {[0, 1].map((row) => (
            <Skeleton key={row} className="h-12 rounded-lg" />
          ))}
        </div>
      ) : phoneRows.length + inboxRows.length + threadRows.length === 0 ? (
        <p className="text-muted-foreground text-sm" data-testid="agent-channels-empty">
          {t('empty', { agent: agentLabel })}
        </p>
      ) : (
        <>
          {group(t('phoneNumbers'), phoneRows)}
          {group(t('emailInboxes'), inboxRows)}
          {group(t('chatThreads'), threadRows)}
        </>
      )}
    </div>
  );
}
