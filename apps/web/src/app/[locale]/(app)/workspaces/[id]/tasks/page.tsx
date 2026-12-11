'use client';

import { useParams } from 'next/navigation';

import { TasksPage } from '@kortix/ui/workspace/bots/bots-page';

/**
 * /workspaces/[id]/tasks — the caller's Bot tasks (flag `kortix_bot`): the
 * list and one task's detail. `?task=<task_id>` opens a task,
 * `?view=scheduled|done` picks the view, `?bot=<slug>` keeps one Bot's. The
 * page renders the feature gate while the flag is off.
 */
export default function BotTasksPage() {
  const { id } = useParams<{ id: string }>();
  return <TasksPage projectId={id} />;
}
