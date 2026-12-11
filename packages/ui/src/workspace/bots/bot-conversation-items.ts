import { extractGatewayErrorDetails, parseNoticeBatch, parseSubagentNotice, toolKind, unwrapError, type BotRun, type GatewayErrorDetails, type SessionLogBlock, type SessionLogMessage, type ToolCallBlock } from '@kortix/sdk';
import type { KortixSendError } from '@kortix/sdk/react';
import { fileTagBlocks, isBotHandoff, parseBotSender, parsePeerMessagePrompt, parseReminderPrompt, parseSessionAttachmentRef, removeSpans, reportFiles } from '@kortix/shared';

import { stripKortixSystemTags } from '../../internal/lib/utils/kortix-system-tags';
import { parseReplyContexts, serializeReplyContext, stripReplyContexts } from '../../session/thread/reply-context';
import type { ShownStep } from './bot-task-steps';

/**
 * The Bot chat as a conversation: what the person typed and what the Bot
 * said, nothing else. The session behind it keeps every step; this view reads
 * the same session log (`kortix.session/2`) and drops the work.
 *
 *   person  a prompt a person sent: its typed text (may be empty) and its
 *           message `blocks`, which hold its files (attachment blocks and
 *           `<file>` tags; the row draws them). In a shared Bot chat, `sender`
 *           names who (the API's sender line, `parseBotSender`), null when unstamped
 *   bot     the Bot's text between two results: one markdown block
 *   result  the files, pages and links the Bot showed on purpose (`show`)
 *   failed  a reply that ended in an error before it said anything
 *   task    work the Bot handed to a background session (a `child` run):
 *           its goal, its status and how long it has run (`withTasks`)
 *   reminder a reminder that fired into the chat: its text, never drawn as
 *           something the person typed (`reminderMessage`)
 */
export type ConversationItem =
  | {
      kind: 'person';
      key: string;
      text: string;
      at: string;
      sender: BotSender | null;
      blocks?: readonly SessionLogBlock[];
      /** The message did not send: the typed send error, or null when the server gave up without one. */
      unsent?: KortixSendError | null;
    }
  | {
      kind: 'bot';
      key: string;
      text: string;
      at: string;
      streaming: boolean;
      /** A row of the stored DM (`bot-conversation-dm.ts`): `stored`, a post; `live`, the reply the turn writes until a post carries it. Absent: a session-log reply. */
      post?: 'stored' | 'live';
      /** The files a post carries: paths in the Bot's workspace, drawn as result cards. */
      files?: readonly { path: string; kind: string }[];
    }
  | { kind: 'result'; key: string; calls: ToolCallBlock[]; at: string }
  | {
      kind: 'failed';
      key: string;
      at: string;
      /** The run's own error, when it gave one. */
      error?: ReplyFailure;
      /** The person message the failed reply answers (its `reply_to`), when the log names it. */
      prompt?: string;
    }
  | { kind: 'task'; key: string; at: string; run: BotRun; report?: TaskReport; subagents?: number }
  | { kind: 'reminder'; key: string; at: string; text: string; recurring: boolean };

/**
 * What a finished task reported back (the platform's subagent notice in the
 * chat): its short title, and the files it delivered in the Bot's drive
 * folder (`/drives/…`), most useful first.
 */
export interface TaskReport {
  title: string | null;
  files: string[];
  /** Ports of apps the task left running in its own box (`localhost:4174`, "port 4174"). */
  ports: number[];
}

/** Who wrote a person message in a shared Bot chat: the API's sender line. */
export type BotSender = { id: string; name: string };

/** How the API answers a Bot inbox item into its session (`inboxAnswerText`, apps/api lib/bots/service.ts). */
const INBOX_ANSWER_PREFIX = 'Inbox answer for ';

/** Origins of a prompt the platform wrote, not the person (`SessionLogMessage.origin`). */
const PLATFORM_ORIGINS = new Set<SessionLogMessage['origin']>(['subagent', 'notification']);

/**
 * The raw text of a person's prompt (its visible text blocks, joined), or
 * null when the message is not the person's: a notice the platform delivered
 * (a child-session report, a batch of them, a peer message), a Bot chat
 * handoff brief, or harness context (`synthetic` text). The text may be empty:
 * a prompt of files only.
 */
function personRaw(message: SessionLogMessage): string | null {
  if (message.role !== 'user' || message.kind !== 'turn' || message.hidden_reason) return null;
  if (message.origin && PLATFORM_ORIGINS.has(message.origin)) return null;
  const raw = message.blocks.flatMap((block) => (block.type === 'text' && !block.synthetic ? [block.text] : [])).join('\n');
  if (parseSubagentNotice(raw) || (parseNoticeBatch(raw)?.length ?? 0) > 0 || parsePeerMessagePrompt(raw)) return null;
  if (isBotHandoff(raw.trimStart())) return null;
  return raw;
}

/** A file part the runtime never received (pi's `undelivered_file` harness block). */
const isUndeliveredFile = (block: SessionLogBlock) => block.type === 'harness' && block.kind === 'undelivered_file';

/** Whether a prompt carries files: an attachment block, a harness file mention, or a `<file>` tag in its text. */
function carriesFiles(message: SessionLogMessage, raw: string): boolean {
  return (
    message.blocks.some((block) => block.type === 'attachment' || (block.type === 'harness' && block.kind === 'file')) ||
    fileTagBlocks(raw).length > 0
  );
}

/**
 * The text a person typed in a user message, or null when the message is not
 * the person's (`personRaw`), holds no text (a prompt of files only), or is
 * an inbox answer. `<kortix_system>` blocks are dropped. The sender line of a
 * shared Bot chat stays on the text: `personMessage` splits it.
 */
export function personText(message: SessionLogMessage): string | null {
  const raw = personRaw(message);
  if (raw === null) return null;
  const text = stripKortixSystemTags(raw).trim();
  if (!text || isBotHandoff(text) || text.startsWith(INBOX_ANSWER_PREFIX)) return null;
  return text;
}

/**
 * A person message as the chat draws it: who sent it (null when unstamped),
 * the text they typed without the sender line and without `<file>` tags, and
 * whether it carries files. A prompt of files only has empty text and still
 * draws. The API puts the sender line first on a prompt with text and last on
 * a prompt of files only (so file indices never move), so it is read from the
 * start once the file tags are out.
 */
export function personMessage(message: SessionLogMessage): { sender: BotSender | null; text: string; files: boolean } | null {
  const raw = personRaw(message);
  if (raw === null) return null;
  const visible = stripKortixSystemTags(raw);
  const { sender, body } = parseBotSender(removeSpans(visible, fileTagBlocks(visible)).trim());
  const text = body.trim();
  const files = carriesFiles(message, visible);
  if (isBotHandoff(text) || text.startsWith(INBOX_ANSWER_PREFIX)) return null;
  if (!text && !files) return null;
  return { sender, text, files };
}

/**
 * A reminder that fired into the chat (the `[REMINDER …]` header the API
 * writes, `parseReminderPrompt`): its text without the header, and whether it
 * repeats. Null for any other message. A person's reminder fires as that
 * person, so its sender line is read off first. Pure.
 */
export function reminderMessage(message: SessionLogMessage): { text: string; recurring: boolean } | null {
  const raw = personRaw(message);
  if (raw === null) return null;
  const { body } = parseBotSender(stripKortixSystemTags(raw).trim());
  const info = parseReminderPrompt(body.trim());
  return info ? { text: info.prompt, recurring: info.recurring } : null;
}

/**
 * Whether a bubble carries its sender's name: a person message from someone
 * else, in a chat with more than one person. The viewer's own messages and
 * unstamped ones never do. Pure.
 */
export function showSender(item: ConversationItem, viewerId: string | null | undefined, memberCount: number): boolean {
  if (item.kind !== 'person' || !item.sender || memberCount <= 1) return false;
  return item.sender.id !== viewerId;
}

/**
 * A message time the UI can always format. Optimistic and streaming messages
 * can carry an empty or unparsable time; those read as now.
 */
export function messageTime(...candidates: ReadonlyArray<string | number | null | undefined>): string {
  for (const value of candidates) {
    if (value === null || value === undefined || value === '') continue;
    if (typeof value === 'string') {
      if (Number.isFinite(Date.parse(value))) return value;
      continue;
    }
    const ms = value < 1e12 ? value * 1000 : value;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/** A finished turn shorter than this reads as one quick task: only its outcome shows. */
export const QUICK_TURN_MS = 60_000;

/**
 * Where a quick task's outcome starts. A finished turn that ran under
 * `QUICK_TURN_MS`, called a tool, and said something after its last tool
 * call shows only what it said after that call: "I'll set a reminder"
 * before the call is preamble. Longer turns keep their updates. Returns the
 * first block index to show (0 = show everything).
 */
export function quickPreambleEnd(message: SessionLogMessage): number {
  if (message.role !== 'assistant' || message.status === 'streaming') return 0;
  const start = Date.parse(message.created_at);
  const end = Date.parse(message.completed_at ?? '');
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start >= QUICK_TURN_MS) return 0;
  const blocks = message.blocks;
  const lastCall = blocks.findLastIndex((block) => block.type === 'tool_call' && toolKind(block.name) !== 'show');
  if (lastCall < 0) return 0;
  const saysAfter = blocks.some((block, i) => i > lastCall && block.type === 'text' && !block.synthetic && block.text.trim() !== '');
  return saysAfter ? lastCall + 1 : 0;
}

/**
 * The conversation a session log thread reads as. Hidden: tool calls and
 * their results, reasoning, step and harness blocks, compactions, context and
 * system messages, retracted or failed attempts, and every prompt
 * `personText` refuses. Consecutive `show` calls of one message are one
 * result. Pure.
 */
export function conversationItems(messages: readonly SessionLogMessage[]): ConversationItem[] {
  const items: ConversationItem[] = [];
  // The last person message is unanswered, and a model call for it failed (a hidden
  // `failed_attempt`): if no reply follows, the chat says so instead of going quiet.
  let unanswered = false;
  let failedSince: SessionLogMessage | null = null;
  for (const message of messages) {
    if (message.role === 'assistant' && message.hidden_reason === 'failed_attempt' && unanswered) failedSince = message;
    if (message.role === 'user') {
      const reminder = reminderMessage(message);
      if (reminder) {
        // The Bot answers it like a person's message: a failed reply to it still says so.
        unanswered = true;
        failedSince = null;
        items.push({ kind: 'reminder', key: message.message_id, at: messageTime(message.created_at), text: reminder.text, recurring: reminder.recurring });
        continue;
      }
      const person = personMessage(message);
      if (person) {
        unanswered = true;
        failedSince = null;
      }
      if (person)
        items.push({
          kind: 'person',
          key: message.message_id,
          text: person.text,
          at: messageTime(message.created_at),
          sender: person.sender,
          // A file the runtime never received draws nothing, but its block stays: Retry reads it.
          ...(person.files || message.blocks.some(isUndeliveredFile) ? { blocks: message.blocks } : {}),
        });
      continue;
    }
    if (message.role !== 'assistant' || message.kind !== 'turn' || message.hidden_reason) continue;
    const at = messageTime(message.completed_at, message.created_at);
    const lastText = message.blocks.findLastIndex((block) => block.type === 'text');
    const skipBefore = quickPreambleEnd(message);
    let said = false;
    let shown: ToolCallBlock[] | null = null;
    // The text blocks of one message, until a result, read as one reply.
    let reply: {
      kind: 'bot';
      key: string;
      text: string;
      at: string;
      streaming: boolean;
    } | null = null;
    message.blocks.forEach((block, index) => {
      if (block.type === 'tool_call' && toolKind(block.name) === 'show' && block.status !== 'error') {
        if (!shown) {
          shown = [];
          items.push({
            kind: 'result',
            key: `${message.message_id}:${block.id}`,
            calls: shown,
            at,
          });
        }
        shown.push(block);
        reply = null;
        said = true;
        return;
      }
      if (block.type !== 'text' || block.synthetic) return;
      if (index < skipBefore) return;
      const text = block.text.trim();
      if (!text) return;
      shown = null;
      said = true;
      const streaming = message.status === 'streaming' && index === lastText;
      if (reply) {
        reply.text = `${reply.text}\n\n${text}`;
        reply.streaming = streaming;
        return;
      }
      reply = {
        kind: 'bot',
        key: `${message.message_id}:${block.id}`,
        text,
        at,
        streaming,
      };
      items.push(reply);
    });
    if (said) {
      unanswered = false;
      failedSince = null;
    }
    if (!said && message.status === 'error') items.push({ kind: 'failed', key: `${message.message_id}:failed`, at, ...failureOf(message), ...answers(message) });
  }
  if (unanswered && failedSince && items[items.length - 1]?.kind !== 'failed')
    items.push({
      kind: 'failed',
      key: `${failedSince.message_id}:failed`,
      at: messageTime(failedSince.completed_at, failedSince.created_at),
      ...failureOf(failedSince),
      ...answers(failedSince),
    });
  return items;
}

/** The person message an assistant message answers, as a failed item names it. */
function answers(message: SessionLogMessage): { prompt?: string } {
  return message.reply_to ? { prompt: message.reply_to } : {};
}

/** A quiet run of at least this long between two items starts a new time line (ms). */
export const GROUP_GAP_MS = 5 * 60_000;

/**
 * Where a run sits. `person`: the viewer's own messages (and unstamped ones),
 * on the right. `peer`: another person's messages in a shared chat, on the
 * left with their name. `bot`: the Bot's replies, on the left.
 */
export type ConversationSide = 'person' | 'peer' | 'bot';

export type ConversationRow =
  | { type: 'time'; key: string; at: string }
  | {
      type: 'group';
      key: string;
      side: ConversationSide;
      items: ConversationItem[];
    };

/**
 * The side of one item for `viewerId`: a person message stamped with someone
 * else's id is `peer`; the viewer's own, or any person message while the
 * viewer is unknown, is `person`. An unstamped message (a `/` command is
 * stored with no sender line) has no known author: in a `shared` chat it is
 * `peer`, never the viewer's own, so it is not drawn or retried as theirs.
 * Pure.
 */
export function sideOf(item: ConversationItem, viewerId?: string | null, shared = false): ConversationSide {
  if (item.kind !== 'person') return 'bot';
  if (!item.sender) return viewerId && shared ? 'peer' : 'person';
  return viewerId && item.sender.id !== viewerId ? 'peer' : 'person';
}

const senderId = (item: ConversationItem | undefined) => (item?.kind === 'person' ? (item.sender?.id ?? null) : null);

const dayOf = (iso: string) => new Date(messageTime(iso)).toDateString();

/**
 * The items as runs of one side (`sideOf` for `viewerId`), with a centred
 * time line at the start, after a quiet run of `GROUP_GAP_MS` or more, and
 * where the day changes. A run of one side is one group until another side
 * speaks, another person speaks (a shared Bot chat), a reminder fires (a
 * group of its own), or a time line splits it. Pure.
 */
export function conversationRows(items: readonly ConversationItem[], viewerId?: string | null, shared = false): ConversationRow[] {
  const rows: ConversationRow[] = [];
  let prev: ConversationItem | undefined;
  for (const item of items) {
    const gap = prev ? Date.parse(messageTime(item.at)) - Date.parse(messageTime(prev.at)) : 0;
    if (!prev || gap >= GROUP_GAP_MS || dayOf(item.at) !== dayOf(prev.at)) {
      rows.push({ type: 'time', key: `time:${item.key}`, at: item.at });
    }
    const side = sideOf(item, viewerId, shared);
    const last = rows[rows.length - 1];
    const lastItem = last?.type === 'group' ? last.items[last.items.length - 1] : undefined;
    // A reminder is a row of its own: it never joins the Bot's bubbles above or below it.
    const joins = last?.type === 'group' && last.side === side && item.kind !== 'reminder' && lastItem?.kind !== 'reminder';
    if (joins && senderId(lastItem) === senderId(item)) last.items.push(item);
    else rows.push({ type: 'group', key: item.key, side, items: [item] });
    prev = item;
  }
  for (const row of rows) if (row.type === 'group' && row.side === 'bot') row.items = resultsLast(row.items);
  return rows;
}

/**
 * A Bot reply reads text first, then what it made: every result of the run
 * (files and links it showed, wherever in the reply it showed them) joins one
 * result at the end, under the first one's key. Pure.
 */
function resultsLast(items: ConversationItem[]): ConversationItem[] {
  const results = items.filter((item): item is Extract<ConversationItem, { kind: 'result' }> => item.kind === 'result');
  if (results.length === 0) return items;
  const rest = items.filter((item) => item.kind !== 'result');
  const merged: ConversationItem = {
    kind: 'result',
    key: results[0]!.key,
    calls: results.flatMap((result) => result.calls),
    at: results[results.length - 1]!.at,
  };
  return [...rest, merged];
}

/**
 * The text the viewer sent last, or null: what "Try again" sends again. Only
 * the last person message counts: when it is someone else's (`peer` for
 * `viewerId`, a shared Bot chat), there is nothing for the viewer to retry,
 * and an earlier message of the viewer's is not resent either. Pure.
 */
export function lastPersonText(items: readonly ConversationItem[], viewerId?: string | null, shared = false): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === 'person') return sideOf(item, viewerId, shared) === 'person' ? item.text : null;
  }
  return null;
}

/** The session a Retry sends to: the prompt route accepts only an attachment reference saved in it. */
export type RetryTarget = { projectId: string; sessionId: string };

/** A file a Retry sends again: an attachment of the original message, by its stored reference. */
export type RetryFile = { type: 'file'; mime: string; url: string; filename?: string };

/**
 * What Retry on a failed reply sends: the original message's text (its
 * `<file>` tags kept) and its attachments. `label` and `blocks` are what its
 * bubble draws: the original message's text and files.
 */
export interface RetryPrompt {
  text: string;
  files: RetryFile[];
  label: string;
  blocks?: readonly SessionLogBlock[];
}

/**
 * What Retry on the failed reply `failedKey` sends, `'reattach'` when only a
 * file of the prompt cannot be sent again (the person attaches it again), or
 * null when Retry does not show. The prompt is the person message the reply names (`reply_to`);
 * a reply that names none answers the nearest prompt above it (a person
 * message or a reminder that fired), as the session log groups a turn. Null when: a later failed reply or a later
 * person message follows (only the last failure retries), the named prompt is
 * not in the chat, it is someone else's, or it never sent (`unsent`). Pure.
 */
export function failedTurnPrompt(items: readonly ConversationItem[], failedKey: string, target: RetryTarget, viewerId?: string | null, shared = false): RetryPrompt | 'reattach' | null {
  const at = items.findIndex((item) => item.key === failedKey);
  const failed = items[at];
  if (!failed || failed.kind !== 'failed') return null;
  if (items.slice(at + 1).some((item) => item.kind === 'person' || item.kind === 'failed')) return null;
  let prompt: ConversationItem | undefined;
  if (failed.prompt) prompt = items.slice(0, at).find((item) => item.kind === 'person' && item.key === failed.prompt);
  // The nearest prompt above: a failed answer to a reminder retries nothing the person sent.
  else prompt = items.slice(0, at).findLast((item) => item.kind === 'person' || item.kind === 'reminder');
  if (!prompt || prompt.kind !== 'person' || sideOf(prompt, viewerId, shared) !== 'person' || prompt.unsent !== undefined) return null;
  return retryParts(prompt, target);
}

/**
 * A person message as it can be sent again: the text it carried without the
 * sender line (the API stamps a new one) and `<kortix_system>` blocks, with
 * its `<file>` tags, and each attachment by its stored reference. `'reattach'`
 * when a file has no reference to send again: an attachment with no reference the
 * prompt route accepts (`parseSessionAttachmentRef`, saved in `target`; a
 * `blob:` preview cannot be sent), a file the runtime never received
 * (`undelivered_file`), or a harness file mention. Null when nothing is left
 * to send. Pure.
 */
function retryParts(item: Extract<ConversationItem, { kind: 'person' }>, target: RetryTarget): RetryPrompt | 'reattach' | null {
  if (!item.blocks) return { text: item.text, files: [], label: item.text };
  const files: RetryFile[] = [];
  for (const block of item.blocks) {
    if ((block.type === 'harness' && block.kind === 'file') || isUndeliveredFile(block)) return 'reattach';
    if (block.type !== 'attachment') continue;
    const url = [block.ref, block.url].find((ref) => savedIn(ref, target));
    if (!url || !block.mime?.trim()) return 'reattach';
    files.push({ type: 'file', mime: block.mime, url, ...(block.name ? { filename: block.name } : {}) });
  }
  const raw = item.blocks.flatMap((block) => (block.type === 'text' && !block.synthetic ? [block.text] : [])).join('\n');
  const text = stripKortixSystemTags(raw).replace(SENDER_TAGS, '').trim();
  if (!text && files.length === 0) return null;
  return { text, files, label: item.text, blocks: item.blocks };
}

/** A reference the prompt route accepts for `target`: the shared parser, and the same session. */
function savedIn(ref: string | undefined, target: RetryTarget): boolean {
  const scope = parseSessionAttachmentRef(ref);
  return !!scope && scope.projectId === target.projectId && scope.sessionId === target.sessionId;
}

/** Every sender line in a prompt's text: first on a prompt with text, last on a prompt of files only. */
const SENDER_TAGS = /<kortix_sender\b[^>]*\/>\n?/g;

/** An inbox row's ids: the send's own name, the ids it went under, and the prompt's own id (the stored DM row's, `SessionPrompt`). */
type InboxIds = { client_message_id: string; message_id: string; wire_message_id?: string | null; prompt_id?: string | null };
/** A delivered row's ids (`SessionSentPrompt`): the log's id, the id it was sent under, the send's own name, and the prompt's id. */
type SentIds = { message_id: string; wire_message_id?: string | null; client_message_id?: string | null; prompt_id?: string | null };
/** A recent send's id pairing (`useSessionPrompts().paired`): the send's own name, the log's id, the id it was sent under. */
type PairIds = { client_message_id: string; message_id: string; wire_message_id?: string | null };

/**
 * Every id each send has gone under, by its `clientMessageId`. Each send of
 * this view names its own wire id from the start (`sends`), so a send first
 * seen as delivered, or already in the log, still matches. The inbox row
 * names the wire id, and the id the log holds it under once the server places
 * it. A `sent` row pairs the send's `client_message_id` with the log's id
 * until the log holds it. A `paired` row keeps that pairing for a grace after
 * the log holds it, so a send first seen after the journal under a re-minted
 * id still matches; it pairs only a send this view knows, never another
 * person's. An older API sends no client id: a `sent` row then pairs by the
 * wire id. A row's `prompt_id` joins its send's ids too: the stored DM keeps
 * a prompt under it. The pairs are kept: they outlive the rows. Returns `known` itself
 * when nothing is new. Pure.
 */
export function learnSendIds(
  known: ReadonlyMap<string, ReadonlySet<string>>,
  prompts: readonly InboxIds[],
  sent: readonly SentIds[],
  sends: readonly { id: string; wire: string }[] = [],
  paired: readonly PairIds[] = [],
): ReadonlyMap<string, ReadonlySet<string>> {
  let next: Map<string, Set<string>> | null = null;
  const add = (client: string, ids: readonly (string | null | undefined)[]) => {
    const have = (next ?? known).get(client);
    const fresh = ids.filter((id): id is string => !!id && !have?.has(id));
    if (fresh.length === 0) return;
    next ??= new Map([...known].map(([key, value]) => [key, new Set(value)]));
    next.set(client, new Set([...(have ?? []), ...fresh]));
  };
  for (const send of sends) add(send.id, [send.wire]);
  for (const p of prompts) if (p.client_message_id) add(p.client_message_id, [p.message_id, p.wire_message_id, p.prompt_id]);
  for (const s of sent) {
    if (s.client_message_id) add(s.client_message_id, [s.message_id, s.wire_message_id, s.prompt_id]);
    for (const [client, ids] of next ?? known)
      if (ids.has(s.message_id) || (s.wire_message_id && ids.has(s.wire_message_id))) add(client, [s.message_id, s.wire_message_id, s.prompt_id]);
  }
  for (const p of paired) if ((next ?? known).has(p.client_message_id)) add(p.client_message_id, [p.message_id, p.wire_message_id]);
  return next ?? known;
}

// ── Replies ─────────────────────────────────────────────────────────────────
//
// A reply carries the message it answers as a leading `<reply_context>` block,
// the wire format the session page's Reply writes (`reply-context.ts`):
//
//   <reply_context>the replied message, plain text</reply_context>
//   the person's own text
//
// One format for both surfaces: the session page ("View work") draws a Bot
// chat reply as a quote, and the model reads the block as the message it
// answers. The quote is an excerpt, at most `REPLY_EXCERPT_MAX` characters.

/** The longest quote a reply carries (characters); a longer message is cut and ends in "…". */
export const REPLY_EXCERPT_MAX = 400;

/**
 * The quote a reply carries for `text` (plain text, markdown already
 * stripped): trimmed, blank-line runs collapsed, and cut to `max` characters
 * with "…" at the end. Pure.
 */
export function replyExcerpt(text: string, max = REPLY_EXCERPT_MAX): string {
  const plain = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // By code point, so a cut never splits an emoji.
  const chars = Array.from(plain);
  if (chars.length <= max) return plain;
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** `text` as a reply to `quote`: the quote's excerpt as a leading `<reply_context>` line. Pure. */
export function withReply(quote: string, text: string): string {
  const excerpt = replyExcerpt(quote);
  if (!excerpt) return text;
  return text ? `${serializeReplyContext(excerpt)}\n${text}` : serializeReplyContext(excerpt);
}

/**
 * A person message split into the message it replies to and the person's own
 * text. No `<reply_context>` block: `quote` is null and `text` is unchanged.
 * More than one block (a message sent from the session page) reads as one
 * quote, the blocks in order. Pure.
 */
export function parseReply(text: string): { quote: string | null; text: string } {
  const { quotes } = parseReplyContexts(text);
  if (quotes.length === 0) return { quote: null, text };
  const quote = quotes.filter(Boolean).join('\n');
  return { quote: quote || null, text: stripReplyContexts(text) };
}

/**
 * The corners of one bubble in a run from the same side: the run's outer
 * corners are round (`rounded-2xl`), the joins between bubbles small
 * (`rounded-md`). A bubble on its own is round all over.
 */
export function bubbleCorners(index: number, count: number): string {
  if (count <= 1) return 'rounded-2xl';
  if (index === 0) return 'rounded-t-2xl rounded-b-md';
  if (index === count - 1) return 'rounded-t-md rounded-b-2xl';
  return 'rounded-md';
}


// ── Tasks ───────────────────────────────────────────────────────────────────
//
// Real work goes to a background session (a `child` run). The Bot's own turn
// ends when it hands the work off, so without these the chat goes quiet while
// the work runs. A task joins the chat at the end of the reply that started it.

/**
 * `items` with a task for each `child` run started from `sessionId` (or from
 * any session of a set: a DM spans the chat's sessions), oldest
 * first: each goes before the first person message sent after the run started
 * (the end of the Bot's reply to the request), or last. Pure.
 */
export function withTasks(
  items: readonly ConversationItem[],
  runs: readonly BotRun[],
  sessionId: string | ReadonlySet<string>,
  reports: ReadonlyMap<string, TaskReport> = new Map(),
): ConversationItem[] {
  const from = (parent: string | null) => (typeof sessionId === 'string' ? parent === sessionId : parent !== null && sessionId.has(parent));
  const tasks = runs
    .filter((run) => run.trigger === 'child' && from(run.parent_session_id))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  if (tasks.length === 0) return [...items];
  const out = [...items];
  for (const run of tasks) {
    const started = Date.parse(run.created_at);
    const before = out.findIndex((item) => item.kind === 'person' && Date.parse(messageTime(item.at)) > started);
    const report = reports.get(run.session_id);
    // Sessions the task started itself show on its step in progress, never as tasks of their own.
    const subagents = runs.filter((other) => other.parent_session_id === run.session_id && other.status === 'running').length;
    const task: ConversationItem = { kind: 'task', key: `task:${run.run_id}`, at: run.created_at, run, ...(report ? { report } : {}), ...(subagents ? { subagents } : {}) };
    if (before < 0) out.push(task);
    else out.splice(before, 0, task);
  }
  return out;
}

/** How long a run has run (or ran), in the locale's narrow units: "12s", "4m", "2h". Pure; `now` in ms. */
export function runDuration(run: Pick<BotRun, 'created_at' | 'finished_at'>, now: number, locale = 'en'): string {
  const start = Date.parse(run.created_at);
  if (!Number.isFinite(start)) return '';
  const end = run.finished_at ? Date.parse(run.finished_at) : now;
  const seconds = Math.max(0, Math.floor(((Number.isFinite(end) ? end : now) - start) / 1000));
  const unit = (value: number, name: 'second' | 'minute' | 'hour') => new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(value);
  if (seconds < 60) return unit(seconds, 'second');
  if (seconds < 3_600) return unit(Math.floor(seconds / 60), 'minute');
  return unit(Math.floor(seconds / 3_600), 'hour');
}

/** The step a run is on, from 1, of its plan's length: the first step not completed, or the last when all are. Null without a plan. */
export function runStepOf(run: Pick<BotRun, 'steps'>): { current: number; total: number } | null {
  const steps = run.steps ?? [];
  if (steps.length === 0) return null;
  const open = steps.findIndex((step) => step.status !== 'completed');
  return { current: open < 0 ? steps.length : open + 1, total: steps.length };
}

/**
 * A task's goal as a short title: the brief's first sentence (its first line,
 * up to the first ". "), without a leading "Task:" or "Goal:" label and
 * without a trailing "requested by <name>". Pure.
 */
export function taskTitle(brief: string): string {
  const first = brief.trim().split('\n')[0]!.trim();
  const unlabelled = first.replace(/^(?:task|goal)\s*:\s*/i, '');
  const line = unlabelled ? unlabelled.charAt(0).toUpperCase() + unlabelled.slice(1) : first;
  const sentence = line.split(/(?<=[.!?])\s/)[0]!.trim();
  return sentence.replace(/\s+(?:as\s+)?requested by [^.!?]+([.!?]?)$/i, '$1').replace(/[.]$/, '') || line;
}

/** `/drives/…` file paths in a report, each once, a page or document first (`@kortix/shared`, shared with the API). */
export { reportFiles };

/**
 * A task's plan folded to the step it is on, as the chat's task card shows
 * it under the task's header: the step in progress (or where it stopped),
 * else the next step to do, else nothing (every step done; the header's
 * status says so). The Tasks panel shows the whole plan. Pure.
 */
export function foldedSteps(steps: readonly ShownStep[]): ShownStep[] {
  const current = steps.find((step) => step.state === 'now' || step.state === 'stopped') ?? steps.find((step) => step.state === 'todo');
  return current ? [current] : [];
}

/** The box daemon's port: never an app the task built. */
const DAEMON_PORT = 8000;

/**
 * Ports of apps a report says are running, each once, in the order named:
 * `localhost:4174`, `127.0.0.1:4174`, "on port 4174". Pure.
 */
export function reportPorts(text: string): number[] {
  const found = new Set<number>();
  for (const match of text.matchAll(/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b|\bport\s+(\d{2,5})\b/gi)) {
    const port = Number(match[1] ?? match[2]);
    if (port >= 1024 && port <= 65535 && port !== DAEMON_PORT) found.add(port);
  }
  return [...found];
}

/**
 * The finished tasks' reports in a chat log, by the task's session id: the
 * subagent notices the platform posts when a background session ends (one
 * notice, or a batch of them). Pure.
 */
export function taskReports(messages: readonly SessionLogMessage[]): Map<string, TaskReport> {
  const reports = new Map<string, TaskReport>();
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const raw = message.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
    const batch = (parseNoticeBatch(raw) ?? []).flatMap((item) => (item.kind === 'peer_idle' ? [] : [item.notice]));
    const notices = batch.length > 0 ? batch : [parseSubagentNotice(raw)].filter((notice) => notice !== null);
    for (const notice of notices) {
      const result = notice.result ?? '';
      reports.set(notice.sessionId, { title: notice.title ?? null, files: reportFiles(result), ports: reportPorts(result) });
    }
  }
  return reports;
}

/**
 * Why a reply failed, as the session page's error row reads it
 * (`TurnErrorDisplay`): the gateway's sentence, its structured fields and
 * the technical text behind them.
 */
export interface ReplyFailure {
  /** The gateway's sentence, else the error's own text. */
  text: string;
  /** The daemon's classification (`TurnErrorCode`), when it gave one. */
  code?: string;
  details?: GatewayErrorDetails;
  /** The technical text behind `text`, when it says more. */
  raw?: string;
  /** Sending again can work (`failureIsTransient`). */
  transient: boolean;
}

/** The failed item's error. An aborted turn, or one with no error text, gives none. */
function failureOf(message: SessionLogMessage): { error?: ReplyFailure } {
  const raw = message.error?.message?.trim();
  const code = message.error?.code;
  if (!raw || /abort/i.test(code ?? '')) return {};
  const details = extractGatewayErrorDetails(raw);
  const text = details?.message || unwrapError(raw);
  return {
    error: {
      text,
      ...(code ? { code } : {}),
      ...(details ? { details } : {}),
      ...(raw !== text ? { raw } : {}),
      transient: failureIsTransient({ code, details, text }),
    },
  };
}

/** Daemon codes a second try cannot get past: the person fixes a key, credits, a plan or the message. */
const LASTING_CODES = new Set(['auth', 'credits', 'context_length', 'output_length']);
/** The Kortix credit and plan sentences (`TurnErrorDisplay` shows them as a top-up or an upgrade card). */
const LASTING_TEXT = /credit|free usage|subscri|budget|billing/i;

/**
 * A failure that sending again can get past: a rate limit, a timeout, an
 * upstream 5xx or a dropped connection. Not a missing or refused provider key,
 * no credits, a plan limit or a message too long: Retry fails the same way
 * there, and the error row carries the fix. Pure.
 */
export function failureIsTransient({ code, details, text }: { code?: string; details?: Pick<GatewayErrorDetails, 'code' | 'upstreamStatus'>; text: string }): boolean {
  if (code && LASTING_CODES.has(code)) return false;
  // Every provider code is a setup the person fixes, except a pool cooling down, which clears by itself.
  if (details?.code?.startsWith('provider_') && details.code !== 'provider_pool_rate_limited') return false;
  const status = details?.upstreamStatus;
  if (status !== undefined && status !== 408 && status !== 429 && status < 500) return false;
  return !LASTING_TEXT.test(text);
}

/** A send the server refused or never got, as `failureIsTransient` reads it: billing and a missing connector last. Pure. */
export function sendFailureIsTransient(error: Pick<KortixSendError, 'kind' | 'message' | 'gateway'>): boolean {
  if (error.kind === 'billing' || error.kind === 'connector') return false;
  return failureIsTransient({ details: error.gateway, text: error.message });
}

