'use client';

import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useSyncStore } from '../browser/stores/sync-store';
import { botChatRefreshMark } from '../core/bots/live-reply';
import { ApiError } from '../core/http/api-client';
import { listBotMessages, type BotMessage, type BotMessagesResponse } from '../core/rest/projects-client/bots';
import { selectSessionLogThread, type SessionLogState } from '../core/session-log/store';
import { contract } from './query-contracts';
import { qk } from './query-keys';

// Takes `null` ids while the project's `kortix_bot` flag is off: nothing loads.
type Id = string | null | undefined;

/** Messages one DM page reads (the server's default page). */
const PAGE_SIZE = 50;
/** How often the DM re-reads while the chat or one of its tasks works (`live`). */
const LIVE_MS = 5_000;
/** A burst of log changes (a step that ends, a tool call that finishes) is one re-read, this long after the last. */
const SETTLE_MS = 300;
/** The turn-end post can land after the log says the turn ended: one more re-read this long after a change. */
const LATE_POST_MS = 2_500;

const inventory = contract('inventory');
/** A chat that does not exist (or a flag that is off) does not appear on a retry. */
const retryUnlessRefused = (count: number, error: unknown) =>
  !(error instanceof ApiError && (error.status === 403 || error.status === 404)) && count < 2;

/** The caller's DM with one Bot, as `useBotMessages` serves it. */
export interface BotMessagesView {
  /** Every message read so far, oldest first, each once. */
  messages: BotMessage[];
  /** Older messages exist: `loadOlder` reads the next page. */
  hasOlder: boolean;
  /** Read the next older page. One read at a time; a no-op when none is left. */
  loadOlder: () => Promise<void>;
  isLoadingOlder: boolean;
  /** The first page has not answered yet. False while the read is disabled. */
  isLoading: boolean;
  /** The read failed: an `ApiError` 404 `bot_not_found` when the flag is off or the caller has no chat with the Bot. */
  isError: boolean;
  error: unknown;
  /** Read every loaded page again (after a send: the prompt is stored when it is accepted). */
  refetch: () => Promise<void>;
}

/** Each session log's mark, computed once per log state: the store changes on every streamed word. */
const marks = new WeakMap<SessionLogState, string>();
function markOf(log: SessionLogState | undefined): string {
  if (!log) return '';
  let mark = marks.get(log);
  if (mark === undefined) {
    mark = botChatRefreshMark(selectSessionLogThread(log)?.messages ?? []);
    marks.set(log, mark);
  }
  return mark;
}

/** The pages (newest first) as one list, oldest first, each message once. */
function oldestFirst(pages: readonly BotMessagesResponse[] | undefined): BotMessage[] {
  if (!pages) return [];
  const byId = new Map<string, BotMessage>();
  for (const page of [...pages].reverse()) for (const message of page.messages) byId.set(message.message_id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The caller's DM with a Bot (`GET …/bots/:botId/messages`): the person's
 * prompts and the Bot's posts, oldest first. The newest page loads first;
 * `loadOlder` reads the page before the oldest `seq`.
 *
 * `sessionId`: the chat's current session. When its log in the sync store
 * says the DM may hold something new (a prompt landed, a tool call finished,
 * a step settled), the DM reads again, and once more a moment later for a
 * turn-end post that lands after the log says the turn ended. A streamed
 * word never re-reads it. `live`: the chat or one of its tasks works, so the
 * DM also re-reads every 5 s (a task's post never shows in the chat's log).
 * Pair it with `botLiveReply` to draw the reply the turn writes until its
 * post lands. A refusal (404, 403) is not retried.
 */
export function useBotMessages(projectId: Id, botId: Id, options?: { enabled?: boolean; sessionId?: string | null; live?: boolean }): BotMessagesView {
  const queryClient = useQueryClient();
  const enabled = options?.enabled !== false && !!projectId && !!botId;
  const live = options?.live === true;
  const query = useInfiniteQuery({
    queryKey: qk.project.botMessages(projectId ?? '', botId ?? ''),
    queryFn: ({ pageParam }: { pageParam: number | undefined }) =>
      listBotMessages(projectId as string, botId as string, { ...(pageParam === undefined ? {} : { before: pageParam }), limit: PAGE_SIZE }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last: BotMessagesResponse) => (last.has_more && last.messages.length > 0 ? last.messages[0]!.seq : undefined),
    enabled,
    ...inventory,
    retry: retryUnlessRefused,
    refetchInterval: (q) => (live ? LIVE_MS : (inventory.refetchInterval as (state: typeof q) => number | false)(q)),
  });

  const sessionId = options?.sessionId ?? null;
  const mark = useSyncStore((state) => (sessionId ? markOf(state.sessionLogs[sessionId]) : ''));
  const seen = useRef(mark);
  useEffect(() => {
    if (!enabled || seen.current === mark) return;
    seen.current = mark;
    const queryKey = qk.project.botMessages(projectId as string, botId as string);
    const refresh = () => void queryClient.invalidateQueries({ queryKey, exact: true });
    const soon = setTimeout(refresh, SETTLE_MS);
    const late = setTimeout(refresh, LATE_POST_MS);
    return () => {
      clearTimeout(soon);
      clearTimeout(late);
    };
  }, [mark, enabled, queryClient, projectId, botId]);

  const pages = query.data?.pages;
  const messages = useMemo(() => oldestFirst(pages), [pages]);
  const { hasNextPage, isFetchingNextPage, fetchNextPage, refetch: refetchPages, isLoading, isError, error } = query;
  const loadOlder = useCallback(async () => {
    if (hasNextPage && !isFetchingNextPage) await fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  const refetch = useCallback(async () => {
    await refetchPages();
  }, [refetchPages]);
  return useMemo(
    () => ({ messages, hasOlder: !!hasNextPage, loadOlder, isLoadingOlder: isFetchingNextPage, isLoading, isError, error, refetch }),
    [messages, hasNextPage, loadOlder, isFetchingNextPage, isLoading, isError, error, refetch],
  );
}
