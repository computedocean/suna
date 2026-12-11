'use client';

import type { BotRun, BotTask, ToolCallBlock } from '@kortix/sdk';
import { useBotTasks, usePrefetchBotTask, useWorkspaceSession, type KortixSendError } from '@kortix/sdk/react';
import { BellSimpleIcon, GlobeSimpleIcon, XCircleIcon } from '@phosphor-icons/react';
import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { useFilePreviewStore } from '../../internal/stores/file-preview-store';
import { useSessionIds } from '../../providers/session-ids';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { Bubble, BubbleContent } from '../../primitives/bubble';
import { Button } from '../../primitives/button';
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '../../primitives/item';
import { Dotm3x3_19 } from '../../primitives/dot-matrix/dotm-3x3-19';
import Loading from '../../primitives/loading';
import { STATUS_TEXT } from '../../primitives/status';
import { TextShimmer } from '../../primitives/text-shimmer';
import { UiLink as Link, useUiPathname, useUiShallowNavigate } from '../../providers/ui-provider';
import { uiRoutes } from '../../lib/routes';
import { TurnErrorDisplay } from '../../session/status/session-error-banner';
import { SessionBusyIndicator } from '../../session/status/session-busy-indicator';
import { ShowGroupRenderer } from '../../session/tool/show-group-renderer';
import { ToolPartRenderer } from '../../session/tool/tool-part-renderer';
import '../../session/tool/tools/register';
import { parseFileReferences } from '../../session/thread/message-parsing';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { ThrottledMarkdown } from '../../session/turn/throttled-markdown';
import { MessageAttachments, normalizeAttachments } from '../../session/turn/user-message';
import { bubbleCorners, foldedSteps, messageTime, parseReply, runDuration, runStepOf, sendFailureIsTransient, taskTitle, type ConversationItem, type ConversationRow } from './bot-conversation-items';
import { BotTaskSteps, shownSteps, type ShownStep } from './bot-task-steps';
import { shownResultDetail, shownResultGlyph, shownResults, type BotMediaItem } from './bot-media';
import { BotMessageActions } from './bot-message-actions';
import { rowTime, shortAge } from './tasks/task-model';
import { TaskStatusGlyph, useTaskStatusWord } from './tasks/task-status';
import { BotFileCard } from './bot-result-card';

/**
 * The rows of a Bot chat, drawn: time lines, the Bot's runs and other
 * people's runs on the left, the viewer's own runs on the right. `BotConversation` draws the live session
 * with them, `BotEarlierSessions` the chat's older sessions.
 */

/** A reply's markdown: body type, and headings at the body rung, never a page heading inside chat. */
const REPLY_CLASS = cn(
  MESSAGE_TEXT_CLASS,
  'min-w-0 [&_.kortix-markdown]:text-sm',
  '[&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm',
  '[&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_h4]:font-medium [&_h5]:font-medium [&_h6]:font-medium',
);
/** A message that arrived while the chat was on screen fades in; history and reduced motion do not. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** A bubble's width: four fifths of the column, so the hover actions always fit beside it. */
const BUBBLE_WIDTH = 'max-w-[80%] min-w-0';

/** The "New" line's place: the first unread item's key, and the ref the line reports itself through. */
export interface UnreadMarker {
  key: string | null;
  lineRef: (node: HTMLDivElement | null) => void;
}

/** No "New" line: history read later (`BotEarlierSessions`). */
export const NO_UNREAD: UnreadMarker = { key: null, lineRef: () => {} };

export interface GroupProps {
  enter: ReadonlySet<string>;
  /** The chat's session page. Unused since the reply menu lost "View tasks": a task card's header opens the task. */
  workHref: string;
  runtimeSessionId?: string;
  /** The chat's session: its dot matrix is the working indicator, as on the session page. */
  sessionId: string;
  /** The Bot works and no reply streams in yet: this group ends in the session's working indicator. */
  typing: boolean;
  /** The Retry of a failed reply: it sends that turn's own message again. Undefined when there is none; offered only for a transient failure. `'reattach'`: only a file blocks it. */
  retry?: (item: ConversationItem) => (() => void) | 'reattach' | undefined;
  unread: UnreadMarker;
  /** Reply to a message (absent when the viewer cannot write). */
  onReply?: (item: ConversationItem) => void;
  /** The sender's name over a person run from someone else (`showSender`); null draws no name. */
  senderName?: (item: ConversationItem) => string | null;
  /** The Bot's name: a stored post (and the live reply) opens with "<name> · posted <age>". */
  agentName?: string;
  /** What the busy turn does now, beside the working indicator ("Reading files..."). Absent: the rotating working labels. */
  statusText?: string;
}

type RowViewProps = GroupProps & {
  row: ConversationRow;
  /** Unused: a person item carries its own send state (`unsent`). Older callers still pass null. */
  unsent?: null;
  /** Send a message that did not send again. */
  resend?: (item: ConversationItem) => void;
};

/** One level of `===`: two arrays or plain objects whose entries are the same values. */
function shallowSame(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

/** Two items that draw the same: every field equal, nested arrays and objects one level deep. */
function sameItem(a: ConversationItem, b: ConversationItem): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => shallowSame((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** A row that draws the same as before: `conversationRows` builds new objects on every pass. */
function sameRow(a: ConversationRow, b: ConversationRow): boolean {
  if (a === b) return true;
  if (a.type === 'time' || b.type === 'time') return a.type === 'time' && b.type === 'time' && a.key === b.key && a.at === b.at;
  return a.key === b.key && a.side === b.side && a.items.length === b.items.length && a.items.every((item, i) => sameItem(item, b.items[i]!));
}

/**
 * One row of the chat. Memoized: a streamed word re-draws only the row whose
 * items changed, not every row above it.
 */
export const RowView = memo(function RowView({ row, unsent: _unsent, resend, ...props }: RowViewProps) {
  if (row.type === 'time') return <TimeLine at={row.at} />;
  if (row.side === 'person' || row.side === 'peer') {
    const first = row.items[0];
    return (
      <PersonGroup
        align={row.side === 'peer' ? 'start' : 'end'}
        items={row.items}
        enter={props.enter}
        unread={props.unread}
        resend={resend}
        onReply={props.onReply}
        sender={first ? (props.senderName?.(first) ?? null) : null}
      />
    );
  }
  return <BotGroup {...props} items={row.items} />;
},
(prev, next) => {
  const keys = Object.keys(next) as (keyof RowViewProps)[];
  if (keys.length !== Object.keys(prev).length) return false;
  return keys.every((key) => (key === 'row' ? sameRow(prev.row, next.row) : prev[key] === next[key]));
});

/** Splice the "New" line in before the first unread item of a group (a group's first item gets it above the group). */
function withUnread(item: ConversationItem, index: number, unread: UnreadMarker, node: ReactNode) {
  if (index === 0 || item.key !== unread.key) return node;
  return (
    <Fragment key={item.key}>
      <UnreadLine lineRef={unread.lineRef} />
      {node}
    </Fragment>
  );
}

/**
 * One run of the Bot's messages: bubbles and cards on the column's left edge,
 * stacked tight. While the Bot works and nothing streams in yet, the run ends
 * in a bubble with the typing dots.
 */
export function BotGroup({
  sessionId,
  items,
  enter,
  runtimeSessionId,
  typing,
  retry,
  unread,
  onReply,
  agentName,
  statusText,
}: GroupProps & { items: ConversationItem[] }) {
  const last = items[items.length - 1];
  return (
    <div className="flex flex-col items-start gap-1">
      {items.map((item, index) => {
        // A run of the Bot's posts opens with one caption; the live reply carries the same line, so its post lands in place.
        const prev = items[index - 1];
        const caption = agentName && item.kind === 'bot' && item.post && !(prev?.kind === 'bot' && prev.post) ? <PostCaption name={agentName} item={item} /> : null;
        const node = (
          <BotItem
            key={item.key}
            item={item}
            shape={bubbleCorners(index, items.length)}
            entering={enter.has(item.key)}
            runtimeSessionId={runtimeSessionId}
            retry={item === last && item.kind === 'failed' ? retry?.(item) : undefined}
            onReply={onReply}
          />
        );
        return withUnread(
          item,
          index,
          unread,
          caption ? (
            <Fragment key={item.key}>
              {caption}
              {node}
            </Fragment>
          ) : (
            node
          ),
        );
      })}
      {typing ? (
        // The Bot is working: the glyph on the bubbles' left edge, then what the turn does now, or the
        // session page's shimmering status ("Thinking", then the rotating working labels).
        <SessionBusyIndicator ambient statusText={statusText} sessionId={sessionId} glyph={<Dotm3x3_19 size={20} className="shrink-0" />} className="h-9 px-1" />
      ) : null}
    </div>
  );
}

/** A minute clock: a caption's age ("posted 3 min. ago") moves without a re-render from above. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** How long ago `at` was, in the locale's short words ("now", "3 min. ago", "2 hr. ago", "yesterday"). */
function postAge(at: string, now: number, locale: string): string {
  const seconds = Math.round((Date.parse(messageTime(at)) - now) / 1000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
  const abs = Math.abs(seconds);
  if (abs < 60) return format.format(0, 'second');
  if (abs < 3_600) return format.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return format.format(Math.round(seconds / 3_600), 'hour');
  return format.format(Math.round(seconds / 86_400), 'day');
}

/** The line over a run of the Bot's posts: "<name> · posted <age>", or "<name> · writing" while the live reply streams. */
function PostCaption({ name, item }: { name: string; item: Extract<ConversationItem, { kind: 'bot' }> }) {
  const t = useTranslations('botPage');
  const locale = useLocale();
  const now = useMinuteClock();
  const writing = item.post === 'live' && item.streaming;
  return (
    <p className="text-muted-foreground max-w-full truncate px-1 pt-1 text-xs">
      {writing ? t('chat.postWriting', { name }) : t('chat.postedCaption', { name, age: postAge(item.at, now, locale) })}
    </p>
  );
}

function BotItem({
  item,
  shape,
  entering,
  runtimeSessionId,
  retry,
  onReply,
}: {
  item: ConversationItem;
  /** This bubble's corners in its run (`bubbleCorners`). */
  shape: string;
  entering: boolean;
  runtimeSessionId?: string;
  retry?: (() => void) | 'reattach';
  onReply?: (item: ConversationItem) => void;
}) {
  const t = useTranslations('botPage');
  if (item.kind === 'result') {
    // Files and links the Bot handed over: one compact card each (icon, title, kind, Preview),
    // never the session's full show viewer. Inline content, and calls still running, keep it.
    const results = shownResults(item.calls, item.at);
    // A call with nothing to open (inline content, or still running) keeps the show viewer, above the files.
    const viewer = results.length > 0 ? item.calls.filter((call) => shownResults([call], item.at).length === 0) : item.calls;
    if (results.length > 0 && viewer.length === 0) return <ResultItems items={results} shape={shape} entering={entering} />;
    if (results.length > 0)
      return (
        <div className={cn('flex w-full flex-col gap-1', BUBBLE_WIDTH)}>
          <div className={cn('w-full rounded-2xl *:rounded-[inherit] [&_[data-component=tool-trigger]]:rounded-[inherit]', entering && ENTER)}>
            <ResultCards calls={viewer} runtimeSessionId={runtimeSessionId} />
          </div>
          <ResultItems items={results} shape={shape} entering={entering} />
        </div>
      );
    return (
      // The card takes its run's corners like a bubble (joins tight, outer corners round), not its own `rounded-xl`.
      <div className={cn('w-full *:rounded-[inherit] [&_[data-component=tool-trigger]]:rounded-[inherit]', shape, BUBBLE_WIDTH, entering && ENTER)}>
        <ResultCards calls={item.calls} runtimeSessionId={runtimeSessionId} />
      </div>
    );
  }
  if (item.kind === 'task') return <TaskCard item={item} shape={shape} entering={entering} />;
  if (item.kind === 'reminder') return <ReminderRow item={item} entering={entering} />;
  if (item.kind === 'failed') {
    // A Retry that only a file blocks says so, where the Retry would stand.
    const reattach = retry === 'reattach' ? <p className="text-muted-foreground text-xs">{t('chat.reattachToRetry')}</p> : null;
    const again = retry === 'reattach' ? undefined : retry;
    if (!item.error)
      return reattach ? (
        <div className={cn('flex flex-col items-start gap-1', entering && ENTER)}>
          <FailedLine label={t('chat.replyFailed')} />
          {reattach}
        </div>
      ) : (
        <FailedLine className={cn(entering && ENTER)} label={t('chat.replyFailed')} retry={again} />
      );
    // The session page's error row: the reason and its fix (credits, plan, provider key). Retry only where a second try can work.
    return (
      <div className={cn('flex w-full flex-col items-start gap-1', BUBBLE_WIDTH, entering && ENTER)}>
        <TurnErrorDisplay errorText={item.error.text} errorDetails={item.error.details} errorRaw={item.error.raw} className="w-full" />
        {item.error.transient ? (again ? <RetryButton onClick={again} /> : reattach) : null}
      </div>
    );
  }
  if (item.kind !== 'bot') return null;
  const message = (
    <div className={cn('group/message flex w-full items-center gap-1', entering && ENTER)}>
      <Bubble variant="secondary" align="start" className={cn('mr-0', shape, BUBBLE_WIDTH)}>
        <div className={REPLY_CLASS}>
          <ThrottledMarkdown content={item.text} isStreaming={item.streaming} revealKey={item.streaming ? item.key : undefined} />
        </div>
      </Bubble>
      {item.streaming ? null : (
        <BotMessageActions
          text={item.text}
          reply
          remind
          onReply={onReply ? () => onReply(item) : undefined}
          time={<FullTime at={item.at} />}
          at={item.at}
        />
      )}
    </div>
  );
  if (!item.files?.length) return message;
  // A post's files: one card each under its text, as the files the Bot shows.
  return (
    <div className="flex w-full flex-col items-start gap-1">
      {message}
      <ResultItems items={postFiles(item.files, item.at)} shape={shape} entering={entering} />
    </div>
  );
}

/** A post's files as result cards: the file's name, its kind, Preview. */
function postFiles(files: readonly { path: string; kind: string }[], at: string): BotMediaItem[] {
  const seen = new Set<string>();
  return files.flatMap((file): BotMediaItem[] => {
    if (seen.has(file.path)) return [];
    seen.add(file.path);
    const name = file.path.replace(/\/+$/, '').split('/').pop() || file.path;
    return [{ kind: 'file', key: `file:${file.path}`, name, path: file.path, type: file.kind || 'file', at }];
  });
}

/**
 * One run of one person's messages: filled bubbles stacked tight, on the
 * column's right edge for the viewer's own (Reply and Copy on each bubble's
 * left on hover) and on its left edge for someone else's (the actions on the
 * bubble's right). In a shared chat, a run from someone else opens with their
 * name. A reply opens
 * with the message it answers as a quote strip; Copy copies the person's own
 * text only. A message that did not send says so under its bubble, with the
 * send error's row when it has one, and Retry when a second try can work.
 */
function PersonGroup({
  align,
  items,
  enter,
  unread,
  resend,
  onReply,
  sender,
}: {
  /** `end`: the viewer's own run, on the right. `start`: someone else's, on the left. */
  align: 'start' | 'end';
  items: ConversationItem[];
  enter: ReadonlySet<string>;
  unread: UnreadMarker;
  /** Send a message again (one that did not send). */
  resend?: (item: ConversationItem) => void;
  onReply?: (item: ConversationItem) => void;
  /** The name over the run; null draws none. */
  sender: string | null;
}) {
  const people = items.filter((item) => item.kind === 'person');
  return (
    <div className={cn('flex flex-col gap-1', align === 'end' ? 'items-end' : 'items-start')}>
      {sender ? <p className="text-muted-foreground max-w-[80%] truncate text-xs">{sender}</p> : null}
      {items.map((item, index) =>
        item.kind === 'person'
          ? withUnread(
              item,
              index,
              unread,
              <Fragment key={item.key}>
                <PersonItem
                  align={align}
                  item={item}
                  shape={bubbleCorners(people.indexOf(item), people.length)}
                  entering={enter.has(item.key)}
                  onReply={onReply}
                />
                {item.unsent !== undefined ? <NotSent error={item.unsent} retry={resend ? () => resend(item) : undefined} /> : null}
              </Fragment>,
            )
          : null,
      )}
    </div>
  );
}

/**
 * The files of a person message, as the session transcript draws them: its
 * attachment blocks and the `<file>` tags in its text, in block order.
 */
function usePersonFiles(blocks: Extract<ConversationItem, { kind: 'person' }>['blocks']) {
  return useMemo(() => {
    if (!blocks?.length) return [];
    const uploads = blocks.flatMap((block, sourcePartIndex) =>
      block.type === 'text' && !block.synthetic ? parseFileReferences(block.text).files.map((file) => ({ ...file, sourcePartIndex })) : [],
    );
    return normalizeAttachments(blocks, uploads);
  }, [blocks]);
}

/** One message of the person: its files, then the quote strip when it is a reply, then their own text. */
function PersonItem({
  align,
  item,
  shape,
  entering,
  onReply,
}: {
  align: 'start' | 'end';
  item: Extract<ConversationItem, { kind: 'person' }>;
  /** This bubble's corners in its run (`bubbleCorners`). */
  shape: string;
  entering: boolean;
  onReply?: (item: ConversationItem) => void;
}) {
  const { quote, text } = parseReply(item.text);
  const files = usePersonFiles(item.blocks);
  const own = align === 'end';
  // The bubble's inner edge: `ml-0` on the right (own), `mr-0` on the left (someone else's).
  const edge = own ? 'ml-0' : 'mr-0';
  const actions = <BotMessageActions text={text} onReply={onReply ? () => onReply(item) : undefined} time={<FullTime at={item.at} />} at={item.at} side={own ? 'end' : 'start'} />;
  const bubble = quote || text;
  return (
    <div className={cn('group/message flex w-full items-center gap-1', own && 'justify-end', entering && ENTER)}>
      {own ? actions : null}
      {files.length > 0 ? (
        // The files sit above the text, on the bubble's side, as in the session transcript.
        <div className={cn('flex min-w-0 flex-col gap-1', BUBBLE_WIDTH, own ? 'items-end' : 'items-start')}>
          <MessageAttachments attachments={files} />
          {bubble ? <PersonBubble align={align} edge={edge} shape={shape} quote={quote} text={text} width="max-w-full min-w-0" /> : null}
        </div>
      ) : (
        <PersonBubble align={align} edge={edge} shape={shape} quote={quote} text={text} width={BUBBLE_WIDTH} />
      )}
      {own ? null : actions}
    </div>
  );
}

/** The bubble of a person message: the quote strip when it is a reply, then the person's own text. */
function PersonBubble({
  align,
  edge,
  shape,
  quote,
  text,
  width,
}: {
  align: 'start' | 'end';
  edge: string;
  shape: string;
  quote: string | null;
  text: string;
  /** The bubble's width cap: the column's 80% on its own, the files column's width under files. */
  width: string;
}) {
  if (!quote) {
    return (
      <Bubble align={align} className={cn(edge, shape, width)}>
        {text ? <BubbleContent className={MESSAGE_TEXT_CLASS}>{text}</BubbleContent> : null}
      </Bubble>
    );
  }
  // A reply: a tight inset holds the quote, one line in a page-coloured block, then the
  // person's words on the quote text's left edge.
  return (
    <Bubble align={align} className={cn(edge, 'flex flex-col gap-0.5 p-1 pb-1.5', shape, width)}>
      <blockquote
        className={cn(
          'bg-background min-w-0 rounded-b-md px-2 py-1',
          // Concentric with the bubble: its top radius minus the p-1 inset (xl 14px → lg 10px,
          // a run's 6px join → xs 2px).
          shape.includes('rounded-t-md') || shape === 'rounded-md' ? 'rounded-t-xs' : 'rounded-t-xl',
        )}
      >
        <p className="text-muted-foreground truncate text-xs leading-5">{quote.replace(/\s+/g, ' ')}</p>
      </blockquote>
      {text ? <BubbleContent className={cn(MESSAGE_TEXT_CLASS, 'px-2 pt-0.5')}>{text}</BubbleContent> : null}
    </Bubble>
  );
}

/**
 * What the Bot made. A file is a card with its first page (`BotFileCard`), in a
 * grid of equal tiles; the card opens it in the panel on the right. A link is
 * a short row (its icon, title, host, Open) that opens in a new tab.
 */
function ResultItems({ items, shape, entering }: { items: BotMediaItem[]; shape: string; entering: boolean }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  const preview = (path: string) => useFilePreviewStore.getState().openPreview(path);
  const files = items.filter((item): item is Extract<BotMediaItem, { kind: 'file' }> => item.kind === 'file');
  const links = items.filter((item): item is Extract<BotMediaItem, { kind: 'link' }> => item.kind === 'link');
  return (
    <div className={cn('flex flex-col gap-2', BUBBLE_WIDTH, 'w-full', entering && ENTER)}>
      {files.length > 0 ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {files.map((result) => (
            <BotFileCard key={result.key} result={result} onOpen={preview} />
          ))}
        </div>
      ) : null}
      {links.length > 0 ? (
        <div className={cn('bg-background divide-y overflow-hidden border', files.length > 0 ? 'rounded-2xl' : shape)}>
          {links.map((result) => (
            <Item key={result.key} size="sm" className="rounded-none border-0 px-3 py-2.5">
              <ItemMedia variant="icon" className="text-muted-foreground rounded-lg">
                {shownResultGlyph(result)}
              </ItemMedia>
              <ItemContent className="min-w-0 gap-0.5">
                <ItemTitle className="text-foreground block w-full truncate font-normal">{result.name}</ItemTitle>
                <ItemDescription className="truncate text-xs">{shownResultDetail(result)}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button variant="outline" asChild>
                  <a href={result.url} target="_blank" rel="noopener noreferrer">
                    {t.raw('texted077f3d8125')}
                  </a>
                </Button>
              </ItemActions>
            </Item>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Now, re-read every second while `live`: a running task's time ("12s", then "1m") moves
 * without a re-render from above, and is never older than the seconds it shows.
 */
function useTaskClock(live: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [live]);
  return now;
}

/** A task's title for the screen: its goal's first sentence, links without their scheme. */
export function taskLabel(run: Pick<BotRun, 'title'>): string {
  return taskTitle(run.title).replace(/https?:\/\//g, '');
}

/**
 * Work the Bot handed to a background session. When the run is one of the
 * viewer's tasks, the card opens with the task's header (its title, status
 * and age), a button that opens the task in the Tasks panel, and the plan
 * below folds to the step the task is on. Without a task (an older run) the
 * card is the whole plan: done steps checked, the step in progress in full
 * ink, steps to do dashed; a run without a plan shows its goal as the one
 * step. The Bot's own reply carries the result and its files. A live app the
 * task left running follows as one row, the only way to open it.
 */
function TaskCard({ item, shape, entering }: { item: Extract<ConversationItem, { kind: 'task' }>; shape: string; entering: boolean }) {
  const { run, report } = item;
  const task = useChatTask(run);
  const planned = shownSteps(run);
  const steps: ShownStep[] = task
    ? foldedSteps(planned)
    : planned.length > 0
      ? planned
      : [{ title: report?.title || taskLabel(run), state: run.status === 'running' ? 'now' : run.status === 'failed' ? 'stopped' : 'done' }];
  // A task that works and has written no plan yet.
  const planning = !!task && planned.length === 0 && task.status === 'working';
  const ports = report?.ports ?? [];
  return (
    <div className={cn('bg-background overflow-hidden border', shape, BUBBLE_WIDTH, 'w-full', entering && ENTER)}>
      {task ? <TaskHeader task={task} /> : null}
      {planning ? <PlanningRow /> : null}
      <BotTaskSteps steps={steps} subagents={item.subagents ?? 0} className={task ? 'px-3 pb-2.5' : 'px-3 py-3'} />
      {ports.map((port) => (
        <TaskAppRow key={port} sessionId={run.session_id} port={port} title={report?.title || taskLabel(run)} />
      ))}
      <TaskProgressRow run={run} />
    </div>
  );
}

/** A work card's last row: "Step 2 of 5 · 4m", and the link to the session that does the work. */
function TaskProgressRow({ run }: { run: BotRun }) {
  const t = useTranslations('botPage.tasks');
  const { projectId } = useSessionIds();
  const locale = useLocale();
  const now = useTaskClock(run.status === 'running');
  const step = runStepOf(run);
  const duration = runDuration(run, now, locale);
  const href = projectId ? uiRoutes().session(projectId, run.session_id) : null;
  return (
    <div className="text-muted-foreground flex h-8 items-center gap-2 border-t px-3 text-xs">
      <span className="min-w-0 flex-1 truncate tabular-nums">
        {step ? `${t('stepOf', { current: step.current, total: step.total })} · ${duration}` : duration}
      </span>
      {href ? (
        <Link href={href} className="text-foreground shrink-0 hover:underline focus-visible:underline focus-visible:outline-none">
          {t('openWorkingSession')}
        </Link>
      ) : null}
    </div>
  );
}

/**
 * The viewer's task behind a run of the chat, by its session: from the Bot's
 * open tasks, else its done ones (the Tasks panel reads the same two cache
 * entries). Undefined while they load and for a run that is no task.
 */
function useChatTask(run: BotRun): BotTask | undefined {
  const { projectId } = useSessionIds();
  const open = useBotTasks(projectId, { botId: run.bot_id, view: 'open' });
  const done = useBotTasks(projectId, { botId: run.bot_id, view: 'done' });
  const mine = (task: BotTask) => task.kind === 'task' && task.session_id === run.session_id;
  return open.data?.tasks.find(mine) ?? done.data?.tasks.find(mine);
}

/**
 * A task card's header: the task glyph, its title, its status word in its
 * tone, and how long ago it changed in a fixed slot. One button: it opens
 * the task in the Tasks panel (`?pane=tasks&task=<id>`, so Back returns to
 * the chat). Hover or focus starts the task's read, so the panel paints from
 * cache.
 */
function TaskHeader({ task }: { task: BotTask }) {
  const t = useTranslations('botPage.tasks');
  const statusWord = useTaskStatusWord();
  const { projectId } = useSessionIds();
  const prefetch = usePrefetchBotTask(projectId);
  const pathname = useUiPathname();
  const navigate = useUiShallowNavigate();
  const status = statusWord(task.status);
  const at = rowTime(task);
  // A working task's age ticks; a resting one re-reads the clock when the task changes.
  const now = useTaskClock(task.status === 'working');
  const locale = useLocale();
  const age = shortAge(at, now, locale);
  return (
    <button
      type="button"
      aria-label={t('open', { title: task.title, status })}
      onClick={() => navigate(`${pathname}?pane=tasks&task=${encodeURIComponent(task.task_id)}`)}
      onPointerEnter={() => prefetch(task.task_id)}
      onFocus={() => prefetch(task.task_id)}
      className="hover:bg-hover focus-visible:ring-ring flex h-9 w-full cursor-pointer items-center gap-2.5 px-3 text-left text-sm transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2 focus-visible:ring-inset"
    >
      {/* The status tone is on the glyph only; the word beside it stays muted (contrast rule, primitives/status.tsx). */}
      <TaskStatusGlyph task={task} />
      <span className="flex min-w-0 flex-1 items-center gap-1">
        <span className="text-foreground min-w-0 truncate" title={task.title}>
          {task.title}
        </span>
        <span aria-hidden className="text-muted-foreground shrink-0">
          ·
        </span>
        <span className="text-muted-foreground shrink-0">{status}</span>
      </span>
      <time dateTime={at} className="text-muted-foreground w-14 shrink-0 truncate text-right text-xs whitespace-nowrap tabular-nums">
        {age}
      </time>
    </button>
  );
}

/** A task that works before it has a plan: the step slot says so, in the spinner and the working shimmer. */
function PlanningRow() {
  const t = useTranslations('botPage.tasks');
  return (
    <div className="px-3 pb-2.5">
      <div className="flex h-6 items-center gap-2.5">
        <span aria-hidden className="flex w-4 shrink-0 items-center justify-center">
          <Loading className="size-3.5" />
        </span>
        <TextShimmer className="text-sm leading-5">{t('planning')}</TextShimmer>
      </div>
    </div>
  );
}

/**
 * A reminder that fired into the chat: "Reminder · 4:06 PM" and its text, on
 * the Bot's side, never a bubble of the person's. The Bot's answer follows it.
 */
function ReminderRow({ item, entering }: { item: Extract<ConversationItem, { kind: 'reminder' }>; entering: boolean }) {
  const t = useTranslations('botPage.chat');
  const locale = useLocale();
  const iso = messageTime(item.at);
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  return (
    <div className={cn('flex flex-col gap-0.5 py-1', BUBBLE_WIDTH, entering && ENTER)}>
      <p className="text-muted-foreground flex items-center gap-2 text-xs tabular-nums">
        <BellSimpleIcon aria-hidden className="size-3.5 shrink-0" />
        <time dateTime={iso}>{t(item.recurring ? 'reminderRecurring' : 'reminder', { time })}</time>
      </p>
      {item.text ? <p className="text-foreground line-clamp-4 pl-5.5 text-sm whitespace-pre-wrap">{item.text}</p> : null}
    </div>
  );
}

/**
 * An app a task left running, opened in the panel's browser. The task ran in a
 * box of its own, so the browser is pointed at that box: `localhost` in the
 * chat's box is a different machine.
 */
function TaskAppRow({ sessionId, port, title }: { sessionId: string; port: number; title: string }) {
  const t = useTranslations('botPage.tasks');
  const tPreview = useTranslations('hardcodedUi.i18nComplete');
  const { projectId } = useSessionIds();
  const panel = useOptionalSessionPanel();
  const session = useWorkspaceSession(projectId, sessionId);
  const sandboxId = session.data?.sandbox_url?.match(/\/p\/([^/]+)\//)?.[1];
  const open = sandboxId && panel ? () => panel.openBrowser({ url: `http://localhost:${port}/`, title, sandboxId }) : undefined;
  return (
    <Item size="sm" className={cn('rounded-none border-0 border-t px-3 py-2', open && 'hover:bg-hover cursor-pointer')} onClick={open}>
      <ItemMedia className="text-muted-foreground w-8">
        <GlobeSimpleIcon className="size-4" />
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0.5">
        <ItemTitle className="text-foreground block w-full truncate font-normal">{t('app')}</ItemTitle>
        <ItemDescription className="truncate text-xs tabular-nums">{t('appPort', { port })}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button
          variant="outline"
          disabled={!open}
          onClick={(event) => {
            event.stopPropagation();
            open?.();
          }}
        >
          {tPreview.raw('text324b134f57c7')}
        </Button>
      </ItemActions>
    </Item>
  );
}

/**
 * Under a message that did not send: "Not sent", then the send error's row
 * (the session page's `TurnErrorDisplay`: a billing card, a provider-key fix)
 * when the send gave a typed error. Retry shows when a second try can work:
 * a prompt the server gave up on (no typed error) or a transient failure.
 */
function NotSent({ error, retry }: { error: KortixSendError | null; retry?: () => void }) {
  const t = useTranslations('botPage');
  const again = retry && (!error || sendFailureIsTransient(error)) ? retry : undefined;
  if (!error) return <FailedLine label={t('chat.notSent')} retry={again} />;
  return (
    <div className={cn('flex w-full flex-col items-end gap-1', BUBBLE_WIDTH)}>
      <FailedLine label={t('chat.notSent')} retry={again} />
      <TurnErrorDisplay error={error} className="w-full" />
    </div>
  );
}

/** A small muted line under a bubble that did not go through, with Retry. */
function FailedLine({ label, retry, className }: { label: string; retry?: () => void; className?: string }) {
  return (
    <p className={cn('text-muted-foreground flex items-center gap-1.5 text-xs', className)}>
      <XCircleIcon className={cn('size-3.5 shrink-0', STATUS_TEXT.destructive)} />
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
      {retry ? <RetryButton onClick={retry} /> : null}
    </p>
  );
}

/** The inline Retry of a failed line. */
function RetryButton({ onClick }: { onClick: () => void }) {
  const t = useTranslations('botPage');
  return (
    <Button variant="link" className="text-foreground h-auto px-0 text-xs" onClick={onClick}>
      {t('chat.retry')}
    </Button>
  );
}

/** The files, pages and links the Bot showed, as the session draws them: a card, or one carousel for several. */
function ResultCards({ calls, runtimeSessionId }: { calls: ToolCallBlock[]; runtimeSessionId?: string }) {
  if (calls.length === 1) return <ToolPartRenderer call={calls[0]!} sessionId={runtimeSessionId} />;
  return <ShowGroupRenderer calls={calls} sessionId={runtimeSessionId} />;
}

function FullTime({ at }: { at: string }) {
  const locale = useLocale();
  return (
    <>
      {new Intl.DateTimeFormat(locale, {
        dateStyle: 'full',
        timeStyle: 'short',
      }).format(new Date(messageTime(at)))}
    </>
  );
}

/** The centred time over a run that starts the chat, a new day, or follows a quiet gap: "Today 2:09 AM", "Nov 28 12:47 PM". */
export function TimeLine({ at }: { at: string }) {
  const t = useTranslations('botPage');
  const locale = useLocale();
  const iso = messageTime(at);
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const time = new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
  const label =
    date.toDateString() === today.toDateString()
      ? t('chat.today', { time })
      : date.toDateString() === yesterday.toDateString()
        ? t('chat.yesterday', { time })
        : `${new Intl.DateTimeFormat(locale, {
            month: 'short',
            day: 'numeric',
            ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
          }).format(date)} ${time}`;
  return (
    <p className="text-muted-foreground text-center text-xs tabular-nums">
      <time dateTime={iso}>{label}</time>
    </p>
  );
}

/** The line above messages that arrived while the reader was away. Blue means unread, as on agent rows. */
export function UnreadLine({ lineRef }: { lineRef: (node: HTMLDivElement | null) => void }) {
  const t = useTranslations('botPage');
  return (
    <div ref={lineRef} role="separator" aria-label={t('chat.unread')} className="flex items-center gap-2">
      {/* The hairline carries the unread hue; the word stays meta ink (an accent paints a line or glyph, never text). */}
      <span aria-hidden className="border-kortix-blue flex-1 border-t" />
      <span aria-hidden className="text-muted-foreground text-xs">
        {t('chat.unread')}
      </span>
    </div>
  );
}
