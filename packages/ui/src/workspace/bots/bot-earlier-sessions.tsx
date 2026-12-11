'use client';

import { getSessionLogPage, type BotRun, type SessionLogMessage } from '@kortix/sdk';
import { useInfiniteQuery } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { useUiViewerId } from '../../providers/ui-provider';
import { beforeDm } from './bot-conversation-dm';
import { conversationItems, conversationRows, taskReports, withTasks, type ConversationItem } from './bot-conversation-items';
import { NO_UNREAD, RowView } from './bot-conversation-rows';

/** Messages per log page read (the API's maximum). */
const PAGE_LIMIT = 500;
/** Pages read for one older session, at most: 10 × 500 messages. */
const MAX_PAGES = 10;
const NO_KEYS: ReadonlySet<string> = new Set();
const NO_RUNS: readonly BotRun[] = [];

/** Every stored message of one session's root thread, oldest first. Read from the API's store: the sandbox may be gone. */
async function readSession(projectId: string, sessionId: string): Promise<SessionLogMessage[]> {
  const pages: SessionLogMessage[][] = [];
  let before: number | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await getSessionLogPage(projectId, sessionId, { limit: PAGE_LIMIT, ...(before === undefined ? {} : { before_seq: before }) });
    if (!page || page.messages.length === 0) break;
    pages.unshift(page.messages);
    if (!page.has_more) break;
    before = page.messages[0]!.seq;
  }
  return pages.flat();
}

/** The nearest ancestor that scrolls vertically: the chat's scroller. */
function scrollParent(node: HTMLElement | null): HTMLElement | null {
  for (let el = node?.parentElement ?? null; el; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') return el;
  }
  return null;
}

/**
 * The Bot chat's older sessions above the current one (no Retry, no resend; Reply quotes into the composer): one
 * continuous history, oldest at the top, drawn with the same mapper and rows
 * as the live chat. `sessionIds` is `BotChat.previous_session_ids` (newest
 * first). Nothing loads until the reader scrolls to the top; each time they
 * do, the next older session loads, one per load, and the messages on screen
 * stay where they are. A spinner holds the top while one loads.
 */
export function BotEarlierSessions({
  projectId,
  sessionIds,
  senderName,
  onReply,
  runs,
  shared = false,
  before = null,
}: {
  projectId: string;
  sessionIds: readonly string[];
  /** The chat's stored DM starts here (`dmConversation`'s `cutoff`): only what came before it draws. Null: everything. */
  before?: string | null;
  /** The sender's name over a run from someone else (`showSender`). Absent: no names. */
  senderName?: (item: ConversationItem) => string | null;
  /**
   * Reply on a message: it quotes the message in the composer, and the reply
   * goes to the current session, so an older message offers it too. Absent
   * (the viewer cannot write to the chat): no Reply.
   */
  onReply?: (item: ConversationItem) => void;
  /** The Bot's runs: each older session shows the tasks it started (`withTasks`). */
  runs?: readonly BotRun[];
  /** A chat of several people: an unstamped message is nobody's own (`sideOf`). */
  shared?: boolean;
}) {
  const t = useTranslations('botPage');
  const viewerId = useUiViewerId();
  const [started, setStarted] = useState(false);
  const query = useInfiniteQuery({
    queryKey: ['bot-earlier-sessions', projectId, ...sessionIds],
    queryFn: async ({ pageParam }) => ({ sessionId: sessionIds[pageParam]!, messages: await readSession(projectId, sessionIds[pageParam]!) }),
    initialPageParam: 0,
    getNextPageParam: (_last, pages) => (pages.length < sessionIds.length ? pages.length : undefined),
    enabled: started && sessionIds.length > 0,
    staleTime: Infinity,
    retry: 1,
  });
  const pages = query.data?.pages;
  const loaded = useMemo(() => pages ?? [], [pages]);
  const more = !started || query.hasNextPage;
  const busy = query.isFetching;
  const failed = query.isError && !busy;

  // Oldest at the top: the pages load newest first.
  const sessions = useMemo(() => [...loaded].reverse(), [loaded]);
  // Each older session gets only the tasks it started, so a runs re-read redraws only the session whose tasks changed.
  const runsBySession = useMemo(() => {
    const map = new Map<string, BotRun[]>();
    for (const run of runs ?? []) {
      if (run.trigger !== 'child' || !run.parent_session_id) continue;
      const list = map.get(run.parent_session_id);
      if (list) list.push(run);
      else map.set(run.parent_session_id, [run]);
    }
    return map;
  }, [runs]);

  // Keep the messages on screen in place while a session lands above them: hold their distance to the
  // bottom. The reader may scroll while the session loads, so the distance follows every scroll until it lands.
  const sentinel = useRef<HTMLDivElement | null>(null);
  const anchor = useRef<{ el: HTMLElement; fromBottom: number; count: number; fetched: boolean; release: () => void } | null>(null);
  const load = useCallback(() => {
    if (busy || failed) return;
    anchor.current?.release();
    const el = scrollParent(sentinel.current);
    if (el) {
      const held = { el, fromBottom: el.scrollHeight - el.scrollTop, count: loaded.length, fetched: false, release: () => {} };
      const follow = () => {
        held.fromBottom = el.scrollHeight - el.scrollTop;
      };
      el.addEventListener('scroll', follow, { passive: true });
      held.release = () => el.removeEventListener('scroll', follow);
      anchor.current = held;
    }
    if (!started) setStarted(true);
    else if (query.hasNextPage) void query.fetchNextPage();
  }, [busy, failed, started, query, loaded.length]);
  useLayoutEffect(() => {
    const held = anchor.current;
    if (!held) return;
    // Rows landed: put the reader back where they are now. A failed load adds no rows and moves nothing.
    if (loaded.length !== held.count) {
      held.el.scrollTop = held.el.scrollHeight - held.fromBottom;
      held.count = loaded.length;
      held.fetched = true;
    }
    if (busy) held.fetched = true;
    else if (held.fetched) {
      held.release();
      anchor.current = null;
    }
  }, [loaded.length, busy]);
  useEffect(() => () => anchor.current?.release(), []);

  // The top of the chat in view: load the next older session. Re-armed after each load, so a short history keeps filling.
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !more || busy || failed) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) load();
    }, { root: scrollParent(node) });
    observer.observe(node);
    return () => observer.disconnect();
  }, [more, busy, failed, load, loaded.length]);

  const retry = () => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch());

  if (sessionIds.length === 0) return null;
  return (
    <>
      {more || failed ? (
        <div ref={sentinel} aria-busy={busy || undefined} className="flex min-h-8 items-center justify-center">
          {busy ? (
            <Loading className="size-4" />
          ) : failed ? (
            <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
              {t('chat.earlierFailed')}
              <Button variant="link" className="text-foreground h-auto px-0 text-xs" onClick={retry}>
                {t('chat.retry')}
              </Button>
            </p>
          ) : null}
        </div>
      ) : null}
      {sessions.map(({ sessionId, messages }) => (
        <EarlierSession
          key={sessionId}
          projectId={projectId}
          sessionId={sessionId}
          messages={messages}
          runs={runsBySession.get(sessionId) ?? NO_RUNS}
          before={before}
          viewerId={viewerId}
          shared={shared}
          senderName={senderName}
          onReply={onReply}
        />
      ))}
    </>
  );
}

interface EarlierSessionProps {
  projectId: string;
  sessionId: string;
  messages: SessionLogMessage[];
  /** Only the tasks this session started. */
  runs: readonly BotRun[];
  /** Draw only what came before the DM (`beforeDm`). Null: everything. */
  before: string | null;
  viewerId: string | null | undefined;
  shared: boolean;
  senderName?: (item: ConversationItem) => string | null;
  onReply?: (item: ConversationItem) => void;
}

/** One older session's rows. Its runs compare by entry, so a re-read that changed none of them draws nothing. */
const EarlierSession = memo(
  function EarlierSession({ projectId, sessionId, messages, runs, before, viewerId, shared, senderName, onReply }: EarlierSessionProps) {
    const rows = useMemo(() => {
      // Since the DM began, its stored rows draw this session's messages and tasks.
      const items = conversationItems(messages).filter((item) => beforeDm(item.at, before));
      const tasks = before ? runs.filter((run) => beforeDm(run.created_at, before)) : runs;
      return conversationRows(withTasks(items, tasks, sessionId, taskReports(messages)), viewerId, shared);
    }, [messages, runs, before, sessionId, viewerId, shared]);
    const workHref = uiRoutes().session(projectId, sessionId);
    return (
      <>
        {rows.map((row) => (
          <RowView
            key={`${sessionId}:${row.key}`}
            row={row}
            enter={NO_KEYS}
            workHref={workHref}
            sessionId={sessionId}
            typing={false}
            unread={NO_UNREAD}
            unsent={null}
            senderName={senderName}
            onReply={onReply}
          />
        ))}
      </>
    );
  },
  (prev, next) =>
    (Object.keys(next) as (keyof EarlierSessionProps)[]).every((key) =>
      key === 'runs' ? prev.runs.length === next.runs.length && prev.runs.every((run, i) => run === next.runs[i]) : prev[key] === next[key],
    ),
);
