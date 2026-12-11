'use client';

import { botLiveReply, type Bot, type SessionLogBlock } from '@kortix/sdk';
import {
  classifySendError,
  mintSessionWireMessageId,
  useBotMessages,
  useBotRuns,
  useFeatureFlag,
  useMarkBotRead,
  useNeedsYou,
  useSessionLogThread,
  useSessionPrompts,
  type KortixSendError,
  type UseSessionResult,
} from '@kortix/sdk/react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { SessionDriveFilesScope } from '../../internal/files/session-drive-files';
import { ProjectScope } from '../../internal/project-scope';
import { uiRoutes } from '../../lib/routes';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { randomUUID } from '../../internal/lib/utils/random-uuid';
import { UiLink as Link, useUiViewerId } from '../../providers/ui-provider';
import { SessionPanelFallback } from '../../session/panel/panel-fallback';
import { useSessionAudit } from '../../session/panel/session-audit-shared';
import { approvalNoticeRows } from '../../session/prompts/session-approval-review';
import { markdownToPlainText } from '../spaces/space-timeline';
import { BotAsks, useBotAsk } from './bot-asks';
import { BotComposer, focusBotComposer, type BotOutgoing, type BotReplyTarget } from './bot-composer';
import {
  conversationItems,
  conversationRows,
  failedTurnPrompt,
  lastPersonText,
  learnSendIds,
  parseReply,
  replyExcerpt,
  showSender,
  taskReports,
  withTasks,
  type BotSender,
  type ConversationItem,
  type RetryFile,
} from './bot-conversation-items';
import { dmConversation, dmKey } from './bot-conversation-dm';
import { BotConversationEmpty } from './bot-conversation-empty';
import { BotGroup, RowView, UnreadLine } from './bot-conversation-rows';
import { BotEarlierSessions } from './bot-earlier-sessions';
import { needsYouHref } from './bot-needs-you-section';

/**
 * The conversation column: the width of the session transcript. The stream
 * and the composer share it, so their edges are one x. The gutter follows
 * the chat's own width (`@container/botchat`), not the window: the column
 * narrows when the right panel opens.
 */
const COLUMN = 'mx-auto w-full max-w-3xl min-w-0 px-4 @xl/botchat:px-7';
/** How close to the end counts as "at the end" (px): a pixel of drift does not stop the follow. */
const END_SLACK_PX = 64;
/** The paced read of the live thread, as the session transcript paces it. */
const THREAD_THROTTLE_MS = 50;
/** How long the "New" line stays once it is on screen with the tab visible (ms). */
const UNREAD_CLEAR_MS = 2000;
/** The key of the bubble drawn for a prompt the server gave up delivering. */
const FAILED_PROMPT_KEY = 'unsent:inbox';

/** What a send posts: the text and the files (a Retry sends the original message's attachments again). */
type SendPost = { text: string; files: RetryFile[] };

/**
 * One send of this view, drawn until the chat holds it. `id` is its
 * `clientMessageId`. `wire` is the message id it goes out under: the log
 * holds it under that id, or under the id a `sent` row pairs with it.
 */
interface LocalSend {
  id: string;
  wire: string;
  key: string;
  text: string;
  blocks: SessionLogBlock[];
  at: string;
}

/** What the chat knows beyond its current session (`BotChat`). */
interface ChatScope {
  /** The chat's older sessions, newest first (`BotChat.previous_session_ids`). */
  previousSessionIds: readonly string[];
  /** People in the chat (`BotChat.member_count`): more than one draws sender names. */
  memberCount: number;
  /** The chat read confirmed this session is the current one: until then nothing sends. */
  confirmed: boolean;
}

/**
 * The Bot chat as a plain conversation: people's messages in bubbles on the
 * right, the Bot's replies in bubbles on the left, the files it shows as
 * cards on the left, and a centred time line between quiet runs. In a chat
 * shared by several people, a run from someone else opens with their name.
 * Above the current session, the chat's older sessions load as one history.
 * The session behind it keeps every tool call and step; "View work" in a
 * reply's More menu opens it.
 */
export function BotConversation({ bot, session, previousSessionIds, memberCount, confirmed }: { bot: Bot; session: UseSessionResult } & ChatScope) {
  const { projectId, sessionId, runtimeSessionId } = session;
  return (
    <ProjectScope projectId={projectId} sessionId={sessionId}>
      {/* The Bot's files live in its drive folder (`/drives/bot`): cards, the side panel and
          downloads read them through the drive API, as on the session page. */}
      <SessionDriveFilesScope projectId={projectId} sessionId={sessionId} />
      <div className="@container/botchat relative flex min-h-0 flex-1 flex-col">
        <ConversationBody bot={bot} session={session} previousSessionIds={previousSessionIds} memberCount={memberCount} confirmed={confirmed} />
        {/* Renders nothing once the bot view's side panel is mounted; it covers the window before the runtime is up. */}
        <SessionPanelFallback projectId={projectId} projectSessionId={sessionId} runtimeSessionId={runtimeSessionId} />
      </div>
    </ProjectScope>
  );
}

function ConversationBody({ bot, session, previousSessionIds, memberCount, confirmed }: { bot: Bot; session: UseSessionResult } & ChatScope) {
  const t = useTranslations('botPage');
  const viewerId = useUiViewerId();
  // The viewer's own message before its echo: the same sender as the echo, so the run does not split.
  const self = useMemo<BotSender | null>(() => (viewerId ? { id: viewerId, name: '' } : null), [viewerId]);
  const senderName = useCallback(
    (item: ConversationItem) => (item.kind === 'person' && showSender(item, viewerId, memberCount) ? item.sender?.name || null : null),
    [viewerId, memberCount],
  );
  // The session's inbox joins the thread, as on the session page. The server
  // re-mints a prompt's id when it delivers it (a prompt that waited for the
  // computer to boot or for a turn to end): only the inbox row names both ids,
  // so without it the bubble drawn at Enter and the delivered message both stay.
  // It also draws a prompt the log does not hold yet, files included. Another
  // person's queued prompt waits for the log, where it carries their name.
  const inbox = useSessionPrompts(session.projectId, session.sessionId);
  const ownInbox = useMemo(() => {
    const mine = (author: string | null | undefined) => !author || author === viewerId;
    return { prompts: inbox.prompts.filter((p) => mine(p.author_user_id)), sent: inbox.sent.filter((p) => mine(p.author_user_id)) };
  }, [inbox.prompts, inbox.sent, viewerId]);
  const thread = useSessionLogThread(session, undefined, {
    throttleMs: THREAD_THROTTLE_MS,
    prompts: ownInbox,
  });
  const busy = session.isBusy;
  // The Bot's runs: its tasks join the chat (`withTasks`) and the bar above the composer.
  // The list re-reads every 5 s while the Bot's turn is busy (it may start a task) and while a
  // task runs (`useBotRuns`), so a new task and each of its steps show within 5 s.
  const runs = useBotRuns(session.projectId, bot.bot_id, { live: busy });
  const runList = runs.data;
  // A task's run exists before the Bot's reply about it lands, so each new message or block in
  // the chat re-reads the runs: a task shows as soon as the Bot says it started one, and the
  // 5 s poll takes over while it runs.
  const { refetch: refetchRuns } = runs;
  const lastMessage = thread?.messages.at(-1);
  const threadMark = `${thread?.messages.length ?? 0}:${lastMessage?.seq ?? ''}:${lastMessage?.blocks.length ?? 0}`;
  const seenMark = useRef(threadMark);
  useEffect(() => {
    if (seenMark.current === threadMark) return;
    seenMark.current = threadMark;
    void refetchRuns();
  }, [threadMark, refetchRuns]);
  // The stored DM (`kortix_bot`): every prompt and every post of the chat, across its sessions.
  // With no stored message yet (a chat from before the DM, or the flag off), the chat draws the
  // session log exactly as before. The DM re-reads when the chat session's log says it may hold
  // something new, and every 5 s while the chat or one of its tasks works.
  const dmFlag = useFeatureFlag(session.projectId, 'kortix_bot').enabled === true;
  const taskRunning = useMemo(() => (runList ?? []).some((run) => run.trigger === 'child' && run.status === 'running'), [runList]);
  const dm = useBotMessages(session.projectId, bot.bot_id, { enabled: dmFlag, sessionId: session.sessionId, live: busy || taskRunning });
  // A failed re-read keeps the last good pages (react-query holds `data` on error): the stored chat stays on screen.
  const dmMode = dmFlag && dm.messages.length > 0;
  // The reply the chat session writes now, until a post carries it (`botLiveReply`).
  const liveReply = useMemo(
    () => (dmMode ? botLiveReply(dm.messages, thread?.messages ?? [], { sessionId: session.sessionId, busy }) : null),
    [dmMode, dm.messages, thread, session.sessionId, busy],
  );
  // The chat drawn from the session log: without stored messages, or with the flag off.
  const items = useMemo(() => {
    if (dmMode) return [];
    const all = conversationItems(thread?.messages ?? []);
    // A failed model call the turn is still retrying is not a failed reply yet.
    const settled = busy && all[all.length - 1]?.kind === 'failed' ? all.slice(0, -1) : all;
    return withTasks(settled, runList ?? [], session.sessionId, taskReports(thread?.messages ?? []));
  }, [dmMode, thread, busy, runList, session.sessionId]);
  const workHref = uiRoutes().session(session.projectId, session.sessionId);
  const canChat = bot.access.use;
  const { sendParts } = session;

  const shared = memberCount > 1;
  // Each send drawn before its echo. `id` is its `clientMessageId`: the inbox row names it, and a
  // Retry sends under it again, so the server keeps one prompt. Every send, with files or not,
  // goes out under ids this view minted, and is matched to its own ids (`learnSendIds`).
  const [outgoing, setOutgoing] = useState<LocalSend[]>([]);

  // Each send that failed, with its own typed error: a bubble with "Not sent" and the reason.
  // Tracked per send, so overlapping sends never hide one failure or pin it on another message.
  const [failures, setFailures] = useState<(LocalSend & { post: SendPost; error: KortixSendError })[]>([]);
  // The sends the inbox lists: the thread draws each from its own row.
  const listed = useMemo(() => new Set(ownInbox.prompts.map((p) => p.client_message_id).filter(Boolean)), [ownInbox.prompts]);
  // Every id each send went under. The pairs outlive the inbox rows, so a send the server
  // re-minted still finds its message in the log after its row leaves.
  // Learned during render: `learnSendIds` returns the same map when nothing is new, so it settles.
  const [sendIds, setSendIds] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map());
  // `paired` keeps a send's re-minted id for a grace after `sent` drops the row the log holds.
  const learned = learnSendIds(sendIds, ownInbox.prompts, ownInbox.sent, [...outgoing, ...failures], inbox.paired);
  if (learned !== sendIds) setSendIds(learned);
  const held = useMemo(() => new Set(thread?.messages.map((m) => m.message_id) ?? []), [thread]);
  // The DM stores a prompt under its prompt id: the inbox row pairs it with the send (`learnSendIds`).
  const stored = useMemo(() => new Set(dm.messages.map((m) => m.message_id)), [dm.messages]);
  // A send is in the chat once the inbox lists it or the thread holds a message under one of its
  // ids: its own wire id from the start, so a send first seen as delivered, or already in the log,
  // still matches. A failed post can still reach the server (the response was lost): the same match
  // finds it, so its "Not sent" bubble goes. No count and no text: another message never hides it.
  // In DM mode the log does not draw a prompt: a send is in the chat once the DM holds it.
  const drawn = useCallback(
    (send: LocalSend) =>
      dmMode
        ? [...(sendIds.get(send.id) ?? [])].some((id) => stored.has(id))
        : listed.has(send.id) || held.has(send.wire) || [...(sendIds.get(send.id) ?? [])].some((id) => held.has(id)),
    [dmMode, listed, sendIds, held, stored],
  );
  // A send drawn once is done: its bubble never comes back. A failure stays: the inbox can
  // still list its optimistic row for a moment after the post failed.
  if (outgoing.some(drawn)) setOutgoing(outgoing.filter((send) => !drawn(send)));
  // A prompt the server gave up delivering (dead-lettered): its bubble keeps "Not sent", and
  // Retry queues the same row again, so the chat never shows a message as sent that was not.
  // The thread skips a failed composer prompt (the session page lists it above its composer);
  // the chat has no such list, so it draws the bubble here.
  const failedPrompt = useMemo(() => {
    const prompt = ownInbox.prompts.filter((p) => p.state === 'failed').at(-1);
    return prompt ? { id: prompt.prompt_id, text: prompt.full_text ?? prompt.text, at: prompt.created_at } : null;
  }, [ownInbox.prompts]);

  // The viewer's sends the chat does not hold yet: drawn after what it holds.
  const pending = useMemo<ConversationItem[]>(() => {
    const out: ConversationItem[] = [];
    // Until its echo is in the log: one bubble, never two. A send that failed leaves `outgoing` for `failures`.
    for (const send of outgoing)
      if ((send.text || send.blocks.length > 0) && !drawn(send))
        out.push({ kind: 'person', key: send.key, text: send.text, at: send.at, sender: self, ...(send.blocks.length > 0 ? { blocks: send.blocks } : {}) });
    for (const failure of failures)
      if (!drawn(failure))
        out.push({
          kind: 'person',
          key: failure.key,
          text: failure.text,
          at: failure.at,
          sender: self,
          unsent: failure.error,
          ...(failure.blocks.length > 0 ? { blocks: failure.blocks } : {}),
        });
    // A dead-lettered prompt has no typed error: its bubble says "Not sent" only. The DM stores it
    // under its prompt id: there, its own row says so (`dmConversation`'s `unsent`).
    if (failedPrompt && !(dmMode && stored.has(failedPrompt.id)) && lastPersonText([...items, ...out], viewerId, shared) !== failedPrompt.text)
      out.push({ kind: 'person', key: FAILED_PROMPT_KEY, text: failedPrompt.text, at: failedPrompt.at, sender: self, unsent: null });
    return out;
  }, [items, dmMode, stored, outgoing, failures, drawn, failedPrompt, self, viewerId, shared]);

  // A post that took the live reply's row keeps its key while the chat is open: the row never remounts.
  const [adopted, setAdopted] = useState<ReadonlyMap<string, string>>(() => new Map());
  const dmView = useMemo(
    () =>
      dmMode
        ? dmConversation({
            messages: dm.messages,
            complete: !dm.hasOlder,
            thread: thread?.messages ?? [],
            busy,
            live: liveReply,
            runs: runList ?? [],
            sessionId: session.sessionId,
            previousSessionIds,
            adopted,
            pending,
            unsent: failedPrompt?.id ?? null,
          })
        : null,
    [dmMode, dm.messages, dm.hasOlder, thread, busy, liveReply, runList, session.sessionId, previousSessionIds, adopted, pending, failedPrompt],
  );
  const adopt = dmView?.adopt;
  if (adopt && adopted.get(adopt.messageId) !== adopt.key) setAdopted(new Map(adopted).set(adopt.messageId, adopt.key));
  const shown = useMemo<ConversationItem[]>(() => dmView?.items ?? [...items, ...pending], [dmView, items, pending]);
  // Typing dots while the Bot itself writes. Work it handed to background sessions shows
  // as task cards in the chat: each one its plan, live while the task runs.
  // The sends still drawn before their echo.
  const waitingCount = outgoing.filter((send) => !drawn(send)).length;
  const working = session.isBusy || waitingCount > 0;

  const { scrollRef, contentRef, onScroll, unseen, far, atEnd, follow, jump, keepPlace } = useConversationScroll(shown, working);
  // An example the person picked from the empty chat, or a clarification that failed to send:
  // it fills the composer, it does not send.
  const [draft, setDraft] = useState<{ id: number; text: string } | null>(null);
  const pick = useCallback((text: string) => setDraft((prev) => ({ id: (prev?.id ?? 0) + 1, text })), []);
  const ask = useBotAsk(session, { onRestoreDraft: pick });
  // A new ask brings the end into view once, as on the session page.
  const askKey = ask.questionLive ? ask.question?.id : ask.waiting ? 'decision' : null;
  useEffect(() => {
    if (askKey) jump();
  }, [askKey, jump]);
  // The chat is on screen once its log is read, and its DM too when the flag is on: what is there
  // then is history (no fade, no "New" line), not messages that just arrived.
  const chatLoaded = thread !== null && !(dmFlag && dm.isLoading);
  const enter = useEnteringKeys(shown, chatLoaded);
  const unread = useUnreadMarker(shown, chatLoaded, atEnd);
  const lastReplyKey = useMemo(() => {
    for (let i = shown.length - 1; i >= 0; i -= 1) if (shown[i]?.kind !== 'person') return shown[i]?.key ?? null;
    return null;
  }, [shown]);
  const markSeen = useMarkReadWhenSeen(session.projectId, bot, lastReplyKey, chatLoaded, atEnd);
  const onScrollAndSee = useCallback(() => {
    onScroll();
    markSeen();
  }, [onScroll, markSeen]);

  // Every text goes to the session's durable prompt inbox at once, also while the Bot's
  // computer starts: the server delivers it when the computer is up. The chat draws it
  // until the inbox or the log does (`outgoing`). A post that fails moves it to `failures`
  // with its own typed error. A resend passes the failed send's `id`, so the server keeps one prompt.
  // `label` and `blocks` are what the bubble draws: a Retry's original text and files.
  const { runtimeSessionId: wireSessionId } = session;
  // The API stores a prompt in the DM when it accepts it: read the DM once the post resolves.
  const { refetch: refetchDm } = dm;
  const readDm = useCallback(() => {
    if (dmFlag) void refetchDm();
  }, [dmFlag, refetchDm]);
  const mintIds = useCallback(() => {
    const id = randomUUID();
    return { id, wire: mintSessionWireMessageId(wireSessionId ?? '', id) };
  }, [wireSessionId]);
  const submit = useCallback(
    (post: SendPost, ids: { id: string; wire: string } = mintIds(), shownAs?: { label: string; blocks?: readonly SessionLogBlock[] }) => {
      follow();
      const { id, wire } = ids;
      const at = new Date().toISOString();
      const key = `outgoing:${id}`;
      const send: LocalSend = { id, wire, key, text: shownAs?.label ?? post.text, blocks: [...(shownAs?.blocks ?? [])], at };
      setOutgoing((list) => [...list, send]);
      const parts = [...(post.text ? [{ type: 'text' as const, text: post.text }] : []), ...post.files];
      sendParts(parts, { clientMessageId: id, messageId: wire }).then(readDm, (error: unknown) => {
        setOutgoing((list) => list.filter((item) => item.key !== key));
        setFailures((list) => [...list, { ...send, key: `unsent:${id}`, post, error: classifySendError(error) }]);
      });
    },
    [sendParts, follow, mintIds, readDm],
  );
  const { retry: retryPrompt } = inbox;
  const resendUnsent = useCallback(
    (item: ConversationItem) => {
      if (item.kind !== 'person') return;
      if (failedPrompt && (item.key === FAILED_PROMPT_KEY || item.key === dmKey(failedPrompt.id))) {
        follow();
        void retryPrompt(failedPrompt.id).catch(() => {});
        return;
      }
      const failure = failures.find((entry) => entry.key === item.key);
      if (!failure) return;
      setFailures((list) => list.filter((entry) => entry.key !== item.key));
      submit(failure.post, { id: failure.id, wire: failure.wire }, { label: failure.text, blocks: failure.blocks });
    },
    [failedPrompt, failures, retryPrompt, follow, submit],
  );

  // A message with files: drawn as sent at once, posted once its uploads are done, under
  // the ids this view minted. The bubble stays until the chat holds it (`drawn`, as for a
  // text send), and goes when the post fails, which gives the draft back to the composer.
  const fromComposer = useCallback(
    async ({ text, files = [], deliver }: BotOutgoing) => {
      if (!deliver) {
        if (text) submit({ text, files: [] });
        return;
      }
      follow();
      const at = new Date().toISOString();
      const { id, wire } = mintIds();
      const key = `outgoing:${id}`;
      // Its files draw by name until the post lands; the delivered message draws the pictures.
      const blocks = files.map((file, i): SessionLogBlock => ({ type: 'attachment', id: `${key}:file:${i}`, name: file.filename, mime: file.mime }));
      setOutgoing((list) => [...list, { id, wire, key, text, blocks, at }]);
      try {
        await deliver({ clientMessageId: id, messageId: wire });
        readDm();
      } catch (error) {
        setOutgoing((list) => list.filter((item) => item.key !== key));
        throw error;
      }
    },
    [submit, follow, mintIds, readDm],
  );

  // The message the next send replies to: Reply on a bubble sets it, the composer clears it.
  const [replyTo, setReplyTo] = useState<BotReplyTarget | null>(null);
  const startReply = useCallback(
    (item: ConversationItem) => {
      if (item.kind !== 'person' && item.kind !== 'bot') return;
      const own = item.kind === 'bot' ? markdownToPlainText(item.text) : parseReply(item.text).text;
      const quote = replyExcerpt(own);
      if (!quote) return;
      setReplyTo({
        key: item.key,
        // Another person's message names them, in any chat; the viewer's own reads as "yourself".
        author: item.kind === 'bot' ? bot.name : item.kind === 'person' && item.sender && item.sender.id !== viewerId ? item.sender.name : null,
        quote,
      });
      focusBotComposer();
    },
    [bot.name, viewerId],
  );

  // Memoized, so a streamed word re-renders only the rows it changes (`RowView` is memoized).
  const rows = useMemo(() => conversationRows(shown, viewerId, shared), [shown, viewerId, shared]);
  // Retry on a failed reply sends the message that turn answered (`failedTurnPrompt`, by its
  // `reply_to`), with its files: never a newer message, never one that did not send, never
  // someone else's, and only on the last failure with no person message after it.
  // Nothing sends before the chat read confirms its session (`confirmed`): Retry neither.
  // A file that cannot be sent again to this session gives `'reattach'`: the row says why.
  const { projectId, sessionId } = session;
  const retry = useMemo(() => {
    if (!canChat || !confirmed || working) return undefined;
    return (item: ConversationItem) => {
      const prompt = failedTurnPrompt(shown, item.key, { projectId, sessionId }, viewerId, shared);
      if (prompt === 'reattach') return prompt;
      return prompt ? () => submit({ text: prompt.text, files: prompt.files }, undefined, prompt) : undefined;
    };
  }, [canChat, confirmed, working, shown, projectId, sessionId, viewerId, shared, submit]);
  const runtimeSessionId = session.runtimeSessionId ?? undefined;
  const onReply = canChat ? startReply : undefined;
  // What the busy turn does now ("Reading files..."), under the live reply. Empty: the rotating working labels.
  const statusText = liveReply?.activity || undefined;
  // The Bot's name captions its posts in the DM only: a chat drawn from the session log stays as it was.
  const agentName = dmMode ? bot.name : undefined;
  const groupProps = useMemo(
    () => ({ enter, workHref, runtimeSessionId, sessionId: session.sessionId, onReply, senderName, agentName }),
    [enter, workHref, runtimeSessionId, session.sessionId, onReply, senderName, agentName],
  );

  // A chat with older sessions draws them at once: a session just switched has no log yet
  // (its box is booting), and a blank page there read as a brand-new Bot.
  // The DM's first page holds the chat too: the session log alone would draw, then jump to the DM.
  const loading = (dmFlag && dm.isLoading) || (shown.length === 0 && !thread && !session.conversationEmpty && !session.isError && previousSessionIds.length === 0);
  if (loading) {
    return (
      <div aria-busy className="flex min-h-0 flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
  }
  if (shown.length === 0 && session.isError) {
    return (
      <ErrorState
        size="sm"
        className="flex-1 py-16"
        title={t('chat.startFailed')}
        description={t('chat.openFailedDescription')}
        action={
          <Button variant="outline" onClick={session.retry}>
            {t('tryAgain')}
          </Button>
        }
      />
    );
  }

  const lastItem = shown[shown.length - 1];
  // Three dots in the Bot's lane while it works and no reply streams in. A turn held on
  // the person (a question, an approval) shows the ask's own "needs you" line instead.
  // In the DM, a step the turn runs after its text (a tool call) shows under the live reply.
  const typing = working && !ask.waiting && (!(lastItem?.kind === 'bot' && lastItem.streaming) || !!statusText);
  const lastRow = rows[rows.length - 1];
  const typingAlone = typing && !(lastRow?.type === 'group' && lastRow.side === 'bot');
  const history = previousSessionIds.length > 0;

  // The composer floats over the bottom of the conversation: no band behind it, the
  // messages scroll under it, and the column's bottom padding keeps the last one clear.
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} onScroll={onScrollAndSee} className="min-h-0 flex-1 overflow-y-auto">
          {shown.length === 0 && !working && !history ? (
            <div className={cn(COLUMN, 'pt-6 pb-40')}>
              <BotConversationEmpty bot={bot} onPick={canChat ? pick : undefined} />
            </div>
          ) : (
            <div ref={contentRef} className={cn(COLUMN, 'flex flex-col gap-4 pt-6 pb-40')}>
              {/* The DM's older pages first; once all are in, the history from before the DM: the older
                  sessions sit above this one's own older pages, and load once those are all in. */}
              {dmMode && dm.hasOlder ? (
                <EarlierButton loading={dm.isLoadingOlder} load={dm.loadOlder} keepPlace={keepPlace} />
              ) : (
                <>
                  {history && !session.hasOlder ? (
                    <BotEarlierSessions
                      projectId={session.projectId}
                      sessionIds={previousSessionIds}
                      senderName={senderName}
                      onReply={onReply}
                      runs={runList}
                      shared={memberCount > 1}
                      before={dmView?.cutoff ?? null}
                    />
                  ) : null}
                  {session.hasOlder ? <EarlierButton loading={session.isLoadingOlder} load={session.loadOlder} keepPlace={keepPlace} /> : null}
                </>
              )}
              {/* The agent's hello stays as the thread's first message once the chat starts;
                  only the first-task picks go (no `onPick`). It is the start, so it draws
                  once nothing older is left to load. */}
              {!history && !session.hasOlder && !(dmMode && dm.hasOlder) ? <BotConversationEmpty bot={bot} /> : null}
              {rows.map((row, index) => (
                <Fragment key={row.key}>
                  {row.type === 'group' && row.items[0]?.key === unread.key ? <UnreadLine lineRef={unread.lineRef} /> : null}
                  <RowView
                    row={row}
                    {...groupProps}
                    typing={typing && index === rows.length - 1}
                    statusText={index === rows.length - 1 ? statusText : undefined}
                    retry={retry}
                    resend={canChat && confirmed ? resendUnsent : undefined}
                    unread={unread}
                  />
                </Fragment>
              ))}
              {typingAlone ? <BotGroup {...groupProps} items={[]} typing statusText={statusText} retry={undefined} unread={unread} /> : null}
              {/* What the Bot waits on: the last item, where the reply it waits for would land. */}
              {canChat ? <BotAsks session={session} ask={ask} /> : null}
              <ElsewhereAsks projectId={session.projectId} sessionId={canChat ? session.sessionId : null} botId={bot.bot_id} />
            </div>
          )}
        </div>
      <div className="absolute inset-x-0 bottom-0">
        {/* The fade: the page colour at the bottom, clear a little above the composer, so
            messages dissolve as they scroll under it. Never takes a click. */}
        <div
          aria-hidden
          className="from-background pointer-events-none absolute inset-x-0 -top-5 bottom-0 bg-linear-to-t to-transparent"
        />
        <div className={cn(COLUMN, 'relative pb-4')}>
          <ScrollButton unseen={unseen} far={far} onClick={jump} />
          {canChat ? (
            <BotComposer
              session={session}
              agentName={bot.bot_id}
              disabled={!confirmed}
              placeholder={t('chat.placeholder', { name: bot.name })}
              onSend={fromComposer}
              prefill={draft}
              replyTo={replyTo}
              onReplyChange={setReplyTo}
              messages={thread?.messages.length ? thread.messages : undefined}
              onStop={session.isBusy && session.canStop ? () => void session.cancel() : undefined}
              ask={ask}
            />
          ) : (
            <ClosedComposer />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Marks the chat read once its last reply is on screen: the thread has
 * loaded, the reader is at its end, and the tab is visible. It checks when the
 * chat opens, when a new reply renders, when the Bot reads as unread, when the
 * reader scrolls (the returned function) and when the tab comes back. A tab in
 * the background, or a reader scrolled up, marks nothing. `useMarkBotRead`
 * clears the unread dot at once and puts it back if the server refuses.
 */
function useMarkReadWhenSeen(
  projectId: string,
  bot: Pick<Bot, 'bot_id' | 'unread'>,
  lastReplyKey: string | null,
  loaded: boolean,
  atEnd: { readonly current: boolean },
): () => void {
  const { mutate } = useMarkBotRead(projectId);
  const botId = bot.bot_id;
  const unread = bot.unread === true;
  // The last reply this view marked read through, and whether the Bot read as unread then; a Bot switch starts over.
  const marked = useRef<{ botId: string; key: string | null; unread: boolean } | null>(null);
  const mark = useCallback(() => {
    if (!loaded || !atEnd.current) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    const fresh = marked.current?.botId !== botId || marked.current.key !== lastReplyKey;
    // Unread again with no new reply drawn: one more mark, never a loop on a refusal.
    const again = unread && !marked.current?.unread;
    if (!fresh && !again) return;
    marked.current = { botId, key: lastReplyKey, unread };
    mutate(botId);
  }, [loaded, atEnd, botId, lastReplyKey, unread, mutate]);
  useEffect(() => {
    mark();
    document.addEventListener('visibilitychange', mark);
    return () => document.removeEventListener('visibilitychange', mark);
  }, [mark]);
  return mark;
}

/**
 * One quiet line for the Bot's asks this chat cannot show: an ask of an
 * earlier chat or of a task, a connector approval decided in Review, or an
 * ask of a chat the viewer cannot answer here. It reads the Bot's own feed
 * (`bot`), so the workspace feed's cap never drops one. An ask this chat
 * answers links to the Bot (`/bot/<slug>`) and draws as its card; every other
 * item with a link counts. A connector approval of this chat's session draws
 * as its approval card here, even when its link goes to Review: it is matched
 * by its execution id (`call:<execution_id>`) and does not count. Open goes to
 * the newest one. Nothing when there is none.
 */
function ElsewhereAsks({ projectId, sessionId, botId }: { projectId: string; sessionId: string | null; botId: string }) {
  const t = useTranslations('botPage');
  const items = useNeedsYou(projectId, { bot: botId }).data?.items;
  // The approvals the chat's approval card draws: the same audit read as `BotAsks`. No session: no card here.
  const { data: audit } = useSessionAudit(projectId, sessionId ?? undefined);
  const drawnHere = useMemo(() => new Set(approvalNoticeRows(audit?.actions ?? [], {}).map((row) => `call:${row.action.execution_id}`)), [audit]);
  const elsewhere = useMemo(
    () =>
      (items ?? []).filter(
        // A ready task is no ask: its task card header in this chat says it.
        (item) =>
          item.bot_id === botId && item.kind !== 'task_ready' && !item.href.startsWith('/bot/') && !drawnHere.has(item.id) && needsYouHref(projectId, item) !== null,
      ),
    [items, botId, projectId, drawnHere],
  );
  const first = elsewhere[0];
  const href = first ? needsYouHref(projectId, first) : null;
  if (!href) return null;
  return (
    <p className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <span className="text-pretty">{t('chat.waitsElsewhere', { count: elsewhere.length })}</span>
      <span aria-hidden>·</span>
      <Link href={href} className="text-foreground hover:underline">
        {t('chat.openAsk')}
      </Link>
    </p>
  );
}

/** The composer slot of a chat the viewer can no longer write to. */
function ClosedComposer() {
  const t = useTranslations('botPage');
  return (
    <div className="bg-background text-muted-foreground flex min-h-11 items-center justify-center gap-3 rounded-2xl border px-3.5 text-sm">
      <span className="text-pretty">{t('chat.noAccessLine')}</span>
    </div>
  );
}

/** "New messages" after one arrived while the reader was away from the end; "Jump to latest" a screen or more up. */
function ScrollButton({ unseen, far, onClick }: { unseen: boolean; far: boolean; onClick: () => void }) {
  const t = useTranslations('botPage');
  if (!unseen && !far) return null;
  return (
    // 12px above the composer card, whatever its height: the button hangs off the composer slot's top edge.
    <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-3">
      {/* The session page's scroll button: an icon-only round outline button. */}
      <Button
        variant="outline"
        size="icon"
        aria-label={unseen ? t('chat.newMessages') : t('chat.jumpToLatest')}
        className="hit-area-2 bg-background hover:bg-muted pointer-events-auto rounded-full active:scale-[0.96] motion-reduce:scale-100"
        onClick={onClick}
      >
        <CaretDownIcon />
      </Button>
    </div>
  );
}

/** "Earlier": the next older page (the session log's, or the DM's), with the messages on screen kept in place. */
function EarlierButton({ loading, load, keepPlace }: { loading: boolean; load: () => Promise<void>; keepPlace: ConversationScroll['keepPlace'] }) {
  const t = useTranslations('botPage');
  return (
    <div className="flex justify-center">
      <Button variant="ghost" className="text-muted-foreground" disabled={loading} aria-busy={loading || undefined} onClick={() => void keepPlace(load)}>
        {t('chat.earlier')}
      </Button>
    </div>
  );
}

interface ConversationScroll {
  scrollRef: (node: HTMLDivElement | null) => void;
  contentRef: (node: HTMLDivElement | null) => void;
  onScroll: () => void;
  /** A message arrived after the reader left the end. */
  unseen: boolean;
  /** The reader is more than one screen above the end. */
  far: boolean;
  /** The reader is at the end (a ref: read it in effects, not in render). */
  atEnd: { readonly current: boolean };
  /** Stick to the end again (the person just sent). */
  follow: () => void;
  jump: () => void;
  /** Run a load that adds messages above, and keep the ones on screen where they are. */
  keepPlace: (load: () => Promise<void>) => Promise<void>;
}

/**
 * Follow the newest message while the reader is at the end. Scrolled up, the
 * list stays put and "New messages" offers the way back once a message
 * arrives after the reader left the end.
 */
function useConversationScroll(items: ConversationItem[], working: boolean): ConversationScroll {
  const scroller = useRef<HTMLDivElement | null>(null);
  const atEnd = useRef(true);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const lastKey = items[items.length - 1]?.key ?? null;
  const lastKeyRef = useRef(lastKey);
  useEffect(() => {
    lastKeyRef.current = lastKey;
  }, [lastKey]);
  // The newest message when the reader left the end; undefined while at the end.
  const [leftAt, setLeftAt] = useState<string | null | undefined>(undefined);
  const [far, setFar] = useState(false);

  const toEnd = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth && !reduce ? 'smooth' : 'auto',
    });
  }, []);

  // Content that grows (a streamed word, a card's image) keeps the end in view.
  useEffect(() => {
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (atEnd.current) toEnd();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [content, toEnd]);

  useLayoutEffect(() => {
    if (atEnd.current) toEnd();
  }, [lastKey, working, toEnd]);

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const end = distance < END_SLACK_PX;
    atEnd.current = end;
    setFar(distance > el.clientHeight);
    setLeftAt((prev) => (end ? undefined : prev === undefined ? lastKeyRef.current : prev));
  }, []);

  const follow = useCallback(() => {
    atEnd.current = true;
    setLeftAt(undefined);
    setFar(false);
  }, []);
  const jump = useCallback(() => {
    follow();
    toEnd(true);
  }, [follow, toEnd]);
  const keepPlace = useCallback(async (load: () => Promise<void>) => {
    const el = scroller.current;
    const before = el ? el.scrollHeight - el.scrollTop : 0;
    await load();
    requestAnimationFrame(() => {
      if (el) el.scrollTop = el.scrollHeight - before;
    });
  }, []);
  const scrollRef = useCallback((node: HTMLDivElement | null) => {
    scroller.current = node;
  }, []);

  const unseen = leftAt !== undefined && lastKey !== leftAt;
  return {
    scrollRef,
    contentRef: setContent,
    onScroll,
    unseen,
    far,
    atEnd,
    follow,
    jump,
    keepPlace,
  };
}

/**
 * The first message of the Bot that arrived while the reader was away (the
 * tab hidden, or scrolled up from the end). The "New" line sits above it and
 * clears 2 s after it is on screen with the tab visible. Client only: a
 * reload forgets it.
 */
function useUnreadMarker(items: ConversationItem[], loaded: boolean, atEnd: { readonly current: boolean }) {
  const [key, setKey] = useState<string | null>(null);
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!loaded) return;
    if (known.current === null) {
      known.current = new Set(items.map((item) => item.key));
      return;
    }
    const seen = known.current;
    // Only items after the last known one are new; a page loaded above is history.
    let lastKnown = -1;
    items.forEach((item, index) => {
      if (seen.has(item.key)) lastKnown = index;
    });
    const fresh = items.slice(lastKnown + 1);
    for (const item of items) seen.add(item.key);
    const first = fresh.find((item) => item.kind !== 'person');
    if (!first || (!document.hidden && atEnd.current)) return;
    setKey((prev) => prev ?? first.key);
  }, [items, loaded, atEnd]);

  const [line, setLine] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!key || !line) return;
    let visible = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      if (visible && !document.hidden) timer = setTimeout(() => setKey(null), UNREAD_CLEAR_MS);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = !!entry?.isIntersecting;
      check();
    });
    observer.observe(line);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
    };
  }, [key, line]);
  return useMemo(() => ({ key, lineRef: setLine }), [key]);
}

/**
 * The keys of messages that arrived while the chat was on screen, so only
 * they animate in. The history the page opened on, and older pages loaded
 * above it, appear at once. A key that entered keeps its class: the
 * animation runs once, on mount.
 *
 * A person message drawn before its echo (`outgoing:`, the
 * thread's own copy at Enter) is replaced by the server's copy under a new
 * key. That copy takes the place of one that left and does not fade in a
 * second time: each person message that leaves lets the next new one in
 * without the animation.
 */
function useEnteringKeys(items: ConversationItem[], loaded: boolean): ReadonlySet<string> {
  const signature = loaded ? items.map((item) => item.key).join('\n') : null;
  const [state, setState] = useState<{
    signature: string | null;
    known: ReadonlySet<string> | null;
    /** The person messages on screen after the last change. */
    people: ReadonlySet<string>;
    /** Person messages that left and were not replaced yet. */
    left: number;
    entering: ReadonlySet<string>;
  }>({
    signature: null,
    known: null,
    people: new Set(),
    left: 0,
    entering: new Set(),
  });
  if (signature !== null && signature !== state.signature) {
    const people = new Set(items.filter((item) => item.kind === 'person').map((item) => item.key));
    if (state.known === null) {
      setState({
        signature,
        known: new Set(items.map((item) => item.key)),
        people,
        left: 0,
        entering: state.entering,
      });
    } else {
      const known = new Set(state.known);
      const entering = new Set(state.entering);
      let left = state.left;
      for (const key of state.people) if (!people.has(key)) left += 1;
      let lastKnown = -1;
      items.forEach((item, index) => {
        if (known.has(item.key)) lastKnown = index;
      });
      let added = false;
      items.forEach((item, index) => {
        if (known.has(item.key)) return;
        known.add(item.key);
        if (index <= lastKnown) return;
        added = true;
        if (item.kind === 'person' && left > 0) {
          left -= 1;
          return;
        }
        entering.add(item.key);
      });
      // A message that left with nothing new in its place (a send that failed) lets no later one skip the fade.
      setState({ signature, known, people, left: added ? 0 : left, entering });
    }
  }
  return state.entering;
}
