/**
 * Needs you: the caller's Bot tasks (flag `kortix_bot`, agent-bots/tasks.ts).
 * A task that is ready for review waits on its person (`task_ready`); a task
 * with an open ask is listed through that ask by the asks store. Only the
 * person's own tasks, of the Bots they may use now (the task routes' scope):
 * a session credential reads none here. Resolved: the
 * tasks the person marked done since the start of their day.
 */
import { actorForUser } from '../../../iam/actor';
import { doneBotTasksSince, readyBotTasksOf, type NeedsYouTaskFact } from '../agent-bots/tasks';
import type { ProjectRow } from '../serializers';
import { NEEDS_YOU_HREF, NEEDS_YOU_ID, type SourceItem, itemDetail, itemTitle } from './map';
import type { NeedsYouCaller } from './stores';

/** Done tasks read for `resolved_today`. */
const RESOLVED_TASKS_LIMIT = 50;

function taskItem(fact: NeedsYouTaskFact, resolved: boolean): SourceItem {
  return {
    id: NEEDS_YOU_ID.task(fact.taskId),
    kind: 'task_ready',
    title: itemTitle(fact.title, 'Task'),
    detail: itemDetail(fact.summary),
    session_id: fact.sessionId,
    created_at: fact.readyAt.toISOString(),
    resolved_at: resolved ? (fact.doneAt?.toISOString() ?? null) : null,
    href: NEEDS_YOU_HREF.task(fact.taskId),
  };
}

/** The request's actor for the agent gate; a person's own JWT actor when the route passed none. */
const iamOf = (project: ProjectRow, caller: NeedsYouCaller) => caller.actor ?? actorForUser(caller.userId, project.accountId);

export async function readOpenTasks(project: ProjectRow, caller: NeedsYouCaller): Promise<SourceItem[]> {
  if (caller.boundSessionId || caller.readsTaskContent === false) return [];
  return (await readyBotTasksOf(project, caller.userId, iamOf(project, caller))).map((fact) => taskItem(fact, false));
}

export async function readResolvedTasks(project: ProjectRow, caller: NeedsYouCaller, dayStart: Date): Promise<SourceItem[]> {
  if (caller.boundSessionId || caller.readsTaskContent === false) return [];
  return (await doneBotTasksSince(project, caller.userId, iamOf(project, caller), dayStart, RESOLVED_TASKS_LIMIT)).map((fact) => taskItem(fact, true));
}
