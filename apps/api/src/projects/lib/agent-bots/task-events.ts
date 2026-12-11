/**
 * Bot task product events (flag `kortix_bot`). Ids and kinds only: never a
 * title, a step, reply text or a Bot slug. The Bot is sent as `bot_kind`
 * (`my_kortix` or `custom`). Sent after the database write, never awaited,
 * never throws (shared/product-analytics.ts).
 */
import { MY_KORTIX_AGENT_NAME } from '@kortix/shared';
import { captureProductEvent, type ProductEvent, type ProductEventProperties } from '../../../shared/product-analytics';

export type BotTaskEvent = Extract<ProductEvent, `bot_task_${string}`>;

/** `my_kortix` for the built-in Bot, `custom` for every other agent. Pure. */
export function botKindOf(agentName: string): 'my_kortix' | 'custom' {
  return agentName === MY_KORTIX_AGENT_NAME ? 'my_kortix' : 'custom';
}

export function captureBotTaskEvent(input: {
  event: BotTaskEvent;
  /** The person whose chat the task belongs to. */
  userId: string;
  accountId?: string;
  projectId: string;
  taskId: string;
  agentName: string;
  properties?: ProductEventProperties;
  /** Default: `<task_id>`, one event per task. */
  dedupeKey?: string;
}): void {
  captureProductEvent({
    userId: input.userId,
    accountId: input.accountId,
    event: input.event,
    dedupeKey: input.dedupeKey ?? input.taskId,
    properties: { project_id: input.projectId, task_id: input.taskId, bot_kind: botKindOf(input.agentName), ...input.properties },
  });
}
