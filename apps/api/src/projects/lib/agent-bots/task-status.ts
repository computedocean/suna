/**
 * Bot tasks (flag `kortix_bot`): the pure half. The status a person sees is
 * derived on every read from the stored state and the facts of the task
 * session, never stored (`deriveBotTaskStatus`). Pure: no I/O.
 */
import { BOT_TASK_LIMITS, type BotRunStep, type BotTaskCounts, type BotTaskState, type BotTaskStatus } from '@kortix/api-contract';

/** What the status of one task is derived from. */
export interface BotTaskStatusFacts {
  state: BotTaskState;
  archivedAt: Date | null;
  /** The status of the task's run; null when it has no run yet (its session is being created). */
  runStatus: 'running' | 'done' | 'failed' | null;
  /** When the task was written, and the time of the read: a task with no run past the grace is failed. */
  createdAt: Date;
  now: Date;
  /** An open ask (question, permission, approval, access) on the task session. */
  hasOpenAsk: boolean;
  /** An active reminder on the task session. */
  hasActiveReminder: boolean;
}

/**
 * How long a started task may have no run (its session is being created) before it reads as failed:
 * a create that never made a session, a run link that was never written, a run that was deleted.
 */
export const BOT_TASK_START_GRACE_MS = 10 * 60_000;

/**
 * The status of a task. First match wins:
 * archived, done, suggested (stored); needs_you (an open ask); working (the run
 * is running, or no run exists yet within {@link BOT_TASK_START_GRACE_MS});
 * failed (no run past the grace); scheduled (an active reminder); failed;
 * ready_for_review (the run is done).
 */
export function deriveBotTaskStatus(facts: BotTaskStatusFacts): BotTaskStatus {
  if (facts.archivedAt || facts.state === 'archived') return 'archived';
  if (facts.state === 'done') return 'done';
  if (facts.state === 'suggested') return 'suggested';
  if (facts.hasOpenAsk) return 'needs_you';
  // A started task whose session is not created yet is working ("Planning the steps…"), for a while.
  if (facts.runStatus === null) return facts.now.getTime() - facts.createdAt.getTime() < BOT_TASK_START_GRACE_MS ? 'working' : 'failed';
  if (facts.runStatus === 'running') return 'working';
  if (facts.hasActiveReminder) return 'scheduled';
  if (facts.runStatus === 'failed') return 'failed';
  return 'ready_for_review';
}

/** The step in progress, else the first pending one; null without a plan or when every step is done. */
export function currentStepOf(steps: readonly BotRunStep[]): string | null {
  return steps.find((step) => step.status === 'in_progress')?.title ?? steps.find((step) => step.status === 'pending')?.title ?? null;
}

/** The first sentence (or line) of a report, whitespace folded, at most `BOT_TASK_LIMITS.summary_chars`. Null when empty. */
export function taskSummaryOf(report: string | null | undefined): string | null {
  const flat = (report ?? '').trim();
  if (!flat) return null;
  const line = (flat.split(/\n/, 1)[0] ?? '').replace(/[#>*_`]+/g, ' ').replace(/\s+/g, ' ').trim();
  const sentence = /^(.*?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  if (!sentence) return null;
  const chars = [...sentence];
  const max = BOT_TASK_LIMITS.summary_chars;
  return chars.length <= max ? sentence : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** The open tasks by status. `ready` counts `ready_for_review`; the sidebar Tasks count is `needs_you + ready`. */
export function botTaskCounts(statuses: Iterable<BotTaskStatus>): BotTaskCounts {
  const counts: BotTaskCounts = { needs_you: 0, ready: 0, working: 0, scheduled: 0 };
  for (const status of statuses) {
    if (status === 'needs_you') counts.needs_you += 1;
    else if (status === 'ready_for_review') counts.ready += 1;
    else if (status === 'working') counts.working += 1;
    else if (status === 'scheduled') counts.scheduled += 1;
  }
  return counts;
}
