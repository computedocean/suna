/**
 * A Bot chat is a stored DM (`listBotMessages`) beside the session that does
 * the work. While the chat session runs a turn, the reply it writes lives only
 * in that session's log; at the turn's end the platform posts the turn's last
 * visible text to the DM (`source: 'auto'`), unless the Bot already posted the
 * same text since the turn's prompt (`kortix board post`, `source: 'cli'`).
 *
 * `botLiveReply` is the bridge a host draws between the two: the reply the
 * turn writes now (or wrote, until its post lands), what the turn does, and
 * the stored message that carries the reply once one does. Pure, framework-free.
 */
import { sessionLogMessageDelivery } from '../session-log/prompts-view';
import { sessionLogActivityText } from '../session-log/turns/blocks';
import type { SessionLogMessage } from '../session-log/types';
import type { BotMessage } from '../rest/projects-client/bots';

/** The live reply of a Bot chat session's turn. */
export interface BotLiveReply {
  /** The assistant message the reply text comes from; null while the turn has written no text. */
  messageId: string | null;
  /** The reply: every text block of that message, one per line, as the turn-end post carries it. `''` while none. */
  text: string;
  /** The text is still being written. */
  streaming: boolean;
  /** When the reply was written: its message's `completed_at`, else its `created_at`. `''` without text. */
  at: string;
  /** What the busy turn does now ("Reading files..."); `''` while it writes its reply, before its first step, and once idle. */
  activity: string;
  /** The stored message that carries the reply now; null until one does. A host shows that message, not this reply. */
  postedAs: string | null;
  /**
   * The previous turn's reply while no stored message carries it: a turn that
   * ended with no post (or whose post has not landed) when the next prompt
   * started. A host draws it as an unstored row until an agent post of the
   * chat session written after it lands. Absent otherwise.
   */
  earlier?: BotLiveReply;
}

/**
 * Two clocks meet here: a log message's time is the box's, a stored message's
 * the API's. A post this close before the turn still counts as the turn's.
 */
const CLOCK_SLACK_MS = 2_000;

/** A message the runtime has not received yet: a prompt that waits in the inbox. */
function waiting(message: SessionLogMessage): boolean {
  const delivery = sessionLogMessageDelivery(message)?.delivery;
  return delivery === 'queued' || delivery === 'delivering';
}

/** A message's visible text: its non-synthetic text blocks, one per line (the API's turn answer, `session-last-answer.ts`). */
function replyText(message: SessionLogMessage): string {
  return message.blocks
    .flatMap((block) => (block.type === 'text' && !block.synthetic && block.text ? [block.text] : []))
    .join('\n')
    .trim();
}

/** Text as the platform compares two posts: trimmed, every whitespace run one space. */
const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();

/** The index of the newest item that matches; -1 when none. (`findLastIndex` needs lib es2023, which not every host program loads.) */
function lastIndexOf<T>(items: readonly T[], match: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i -= 1) if (match(items[i]!)) return i;
  return -1;
}

const time = (iso: string | null | undefined) => {
  const ms = Date.parse(iso ?? '');
  return Number.isFinite(ms) ? ms : null;
};

/**
 * The live reply of the chat session `sessionId`, from its root thread
 * `thread` (oldest first; a host may pass the thread with its inbox prompts
 * joined: a prompt the runtime has not received starts no turn) and the DM
 * `messages` the host holds. The turn is the messages after the newest
 * prompt; the reply is its newest assistant message with text. `postedAs`
 * names a post of the chat session that carries it: one with the same text
 * (whitespace collapsed) since the turn's prompt, or, once the turn is idle,
 * the turn-end post written after the reply started. `earlier` holds the
 * previous turn's reply while no stored message carries it. Null when there
 * is nothing to draw: an idle turn with no text and no `earlier`, or an empty
 * idle thread.
 */
export function botLiveReply(
  messages: readonly BotMessage[],
  thread: readonly SessionLogMessage[],
  options: { sessionId: string; busy: boolean },
): BotLiveReply | null {
  const turn = thread.filter((m) => m.kind === 'turn' && (m.role === 'user' || m.role === 'assistant') && !waiting(m));
  const lastPrompt = lastIndexOf(turn, (m) => m.role === 'user');
  const prompt = lastPrompt >= 0 ? turn[lastPrompt] : undefined;
  const answers = turn.slice(lastPrompt + 1).filter((m) => m.role === 'assistant' && !m.hidden_reason);
  const reply = answers[lastIndexOf(answers, (m) => replyText(m) !== '')];
  const text = reply ? replyText(reply) : '';
  const earlier = lastPrompt > 0 ? earlierReply(messages, turn.slice(0, lastPrompt), options.sessionId) : null;
  if (!options.busy && !text && !earlier) return null;

  const blocks = answers.flatMap((m) => m.blocks);
  const writing = blocks.at(-1)?.type === 'text';
  const activity = options.busy && blocks.length > 0 && !writing ? sessionLogActivityText({ blocks }) : '';

  const postedAs = reply ? postOf(messages, options.sessionId, reply, text, prompt, (m) => !options.busy && m.source === 'auto') : null;

  return {
    messageId: reply?.message_id ?? null,
    text,
    streaming: options.busy && reply?.status === 'streaming',
    at: reply ? (reply.completed_at || reply.created_at) : '',
    activity,
    postedAs,
    ...(earlier ? { earlier } : {}),
  };
}

/**
 * The stored post of the chat session that carries `reply`: one with the
 * same text since the turn's prompt, or one written after the reply started
 * that `after` accepts. Null while none does.
 */
function postOf(
  messages: readonly BotMessage[],
  sessionId: string,
  reply: SessionLogMessage,
  text: string,
  prompt: SessionLogMessage | undefined,
  after: (message: BotMessage) => boolean,
): string | null {
  const since = (time(prompt?.created_at) ?? -Infinity) - CLOCK_SLACK_MS;
  const started = (time(reply.created_at) ?? -Infinity) - CLOCK_SLACK_MS;
  const post = messages[lastIndexOf(messages, (m) => {
    if (m.author !== 'agent' || m.session_id !== sessionId) return false;
    const at = time(m.created_at) ?? -Infinity;
    if (sameText(m.text, text) && at >= since) return true;
    return at >= started && after(m);
  })];
  return post?.message_id ?? null;
}

/**
 * The reply of the turn before the newest prompt (`before`: the turn
 * messages up to that prompt), while no stored message carries it: no post
 * with its text since its prompt, and no agent post of the chat session
 * written after it. Null otherwise.
 */
function earlierReply(messages: readonly BotMessage[], before: readonly SessionLogMessage[], sessionId: string): BotLiveReply | null {
  const promptAt = lastIndexOf(before, (m) => m.role === 'user');
  const answers = before.slice(promptAt + 1).filter((m) => m.role === 'assistant' && !m.hidden_reason);
  const reply = answers[lastIndexOf(answers, (m) => replyText(m) !== '')];
  if (!reply) return null;
  const text = replyText(reply);
  if (postOf(messages, sessionId, reply, text, promptAt >= 0 ? before[promptAt] : undefined, () => true)) return null;
  return { messageId: reply.message_id, text, streaming: false, at: reply.completed_at || reply.created_at, activity: '', postedAs: null };
}

/**
 * A mark of a chat session's root thread that changes when the DM may hold
 * something new: a prompt landed, a tool call finished (a `kortix chat
 * post`), or the newest assistant message changed or settled. A streamed
 * word leaves it alone. Pure.
 */
export function botChatRefreshMark(thread: readonly SessionLogMessage[]): string {
  let prompts = 0;
  let finished = 0;
  let last: SessionLogMessage | undefined;
  for (const message of thread) {
    if (message.role === 'user' && message.kind === 'turn') prompts += 1;
    if (message.role === 'assistant') last = message;
    for (const block of message.blocks) if (block.type === 'tool_call' && (block.status === 'complete' || block.status === 'error')) finished += 1;
  }
  return `${prompts}:${finished}:${last?.message_id ?? ''}:${last?.status ?? ''}`;
}
