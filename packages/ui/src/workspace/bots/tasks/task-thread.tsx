'use client';

import { getSessionLogPage, type BotTaskDetail, type SessionLogMessage } from '@kortix/sdk';
import { useBotTaskReplies, type UseSessionResult } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { uiRoutes } from '../../../lib/routes';
import { cn } from '../../../lib/utils';
import { Bubble, BubbleContent } from '../../../primitives/bubble';
import { SessionIdsProvider } from '../../../providers/session-ids';
import { useUiViewerId } from '../../../providers/ui-provider';
import { MESSAGE_TEXT_CLASS } from '../../../session/turn/message-row';
import { ThrottledMarkdown } from '../../../session/turn/throttled-markdown';
import { BotAsks, useBotAsk } from '../bot-asks';
import { conversationItems, conversationRows } from '../bot-conversation-items';
import { NO_UNREAD, RowView } from '../bot-conversation-rows';
import { taskThread } from './task-model';

/** Log pages read for one task's thread, at most: 4 × 500 messages. */
const LOG_PAGES = 4;
const LOG_LIMIT = 500;
/** How often the thread re-reads while the task works. */
const LIVE_MS = 5_000;
const NO_KEYS: ReadonlySet<string> = new Set();

/** The markdown of a Bot reply: body type, headings at the body rung (the chat's reply style). */
export const RESULT_CLASS = cn(
  MESSAGE_TEXT_CLASS,
  'min-w-0 [&_.kortix-markdown]:text-sm',
  '[&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm',
  '[&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_h4]:font-medium [&_h5]:font-medium [&_h6]:font-medium',
);

/** Every stored message of the task session, oldest first, from the API's store: no box wakes for it. */
async function readTaskLog(projectId: string, sessionId: string): Promise<SessionLogMessage[]> {
  const pages: SessionLogMessage[][] = [];
  let before: number | undefined;
  for (let i = 0; i < LOG_PAGES; i++) {
    const page = await getSessionLogPage(projectId, sessionId, { limit: LOG_LIMIT, ...(before === undefined ? {} : { before_seq: before }) });
    if (!page || page.messages.length === 0) break;
    pages.unshift(page.messages);
    if (!page.has_more) break;
    before = page.messages[0]!.seq;
  }
  return pages.flat();
}

/**
 * The task's result and its thread: the report in one Bot bubble, then the
 * later turns of the task session (the person's replies and the Bot's
 * answers, tool calls hidden), drawn with the Bot chat's own rows. Replies
 * this page sent show at once and leave when the transcript holds them.
 * Reads the session log from the API, never `/start`: opening a done task
 * does not wake its box.
 */
export function TaskThread({ projectId, task, live }: { projectId: string; task: BotTaskDetail; live: boolean }) {
  const viewerId = useUiViewerId();
  const sessionId = task.session_id;
  const log = useQuery({
    queryKey: ['bot-task-thread', projectId, sessionId ?? ''],
    queryFn: () => readTaskLog(projectId, sessionId as string),
    enabled: !!sessionId,
    refetchInterval: live ? LIVE_MS : false,
    refetchIntervalInBackground: false,
    staleTime: live ? 0 : 30_000,
    retry: 1,
  });
  const sent = useBotTaskReplies(projectId, task.task_id).data;
  const thread = useMemo(() => taskThread(conversationItems(log.data ?? []), task.report, sent ?? []), [log.data, task.report, sent]);
  const rows = useMemo(() => conversationRows(thread.replies, viewerId), [thread.replies, viewerId]);
  const workHref = sessionId ? uiRoutes().session(projectId, sessionId) : '';

  return (
    <>
      {task.report && thread.showReport ? (
        <Bubble variant="secondary" align="start" className="mr-0 max-w-full min-w-0 rounded-xl">
          <div className={RESULT_CLASS}>
            <ThrottledMarkdown content={task.report} isStreaming={false} />
          </div>
        </Bubble>
      ) : null}
      {sessionId && rows.length > 0 ? (
        <div className="flex flex-col gap-3">
          {rows.map((row) => (
            <RowView
              key={row.key}
              row={row}
              enter={NO_KEYS}
              workHref={workHref}
              sessionId={sessionId}
              typing={false}
              unread={NO_UNREAD}
              unsent={null}
            />
          ))}
        </div>
      ) : null}
      {thread.pending.length > 0 ? (
        <div className="flex flex-col items-end gap-1">
          {thread.pending.map((bubble) => (
            <Bubble key={bubble.message_id} align="end" className={cn('max-w-[80%] min-w-0', bubble.state === 'sending' && 'opacity-70')}>
              <BubbleContent className={MESSAGE_TEXT_CLASS}>{bubble.text}</BubbleContent>
            </Bubble>
          ))}
        </div>
      ) : null}
    </>
  );
}

/**
 * The task's open asks (a question, a permission, a connector approval),
 * answered here through the asks API. The task's session is not opened: the
 * asks are its parked ones (`useSessionNeedsYou`), so the runtime-only
 * parts of the session (live questions, permissions, stop) stay empty.
 */
export function TaskAsks({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  return (
    <SessionIdsProvider projectId={projectId} sessionId={sessionId}>
      <TaskAsksInner projectId={projectId} sessionId={sessionId} />
    </SessionIdsProvider>
  );
}

const NONE: never[] = [];
const refuse = () => Promise.reject(new Error('This task is not open in a live session.'));

function TaskAsksInner({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const session = useMemo(
    () =>
      ({
        projectId,
        sessionId,
        runtimeSessionId: null,
        questions: NONE,
        permissions: NONE,
        answerQuestion: refuse,
        rejectQuestion: refuse,
        answerPermission: refuse,
        cancel: () => Promise.resolve(),
      }) as unknown as UseSessionResult,
    [projectId, sessionId],
  );
  const ask = useBotAsk(session);
  return (
    <div className="flex flex-col gap-3 empty:hidden">
      <BotAsks session={session} ask={ask} />
    </div>
  );
}
