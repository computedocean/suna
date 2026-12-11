/**
 * The last message of a person's Bot chat, for the sidebar row, and whether
 * the Bot wrote after the person last read the chat (v1, flag `kortix_bot`).
 *
 * A chat with a stored DM (`agent_chat_messages`) reads its newest message
 * there (`loadChatMessageTails`), so a post from `kortix board post` or a task
 * session marks the chat unread too. A chat with no stored message yet (every
 * chat from before the DM) reads its current session's log instead: the
 * newest few `turn` messages of the session's root thread
 * (`session_log_messages`, keyed `(session_id, thread_id, seq)`), one query
 * for every chat of the list. Hidden messages (`hidden_reason`) and messages
 * from an automation, a notification or a sub-agent are skipped, as are the
 * pointer note and any sender stamp (`<kortix_sender …/>`, `<kortix_handoff>`).
 */
import type { BotLastMessage } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { isBotHandoff, parseBotSender } from '@kortix/shared';
import { sql } from 'drizzle-orm';
import { db } from '../../../shared/db';

/** The newest messages read per chat session: enough to pass a run of tool-only assistant turns. */
const MESSAGES_PER_SESSION = 8;

export interface ChatLogRow {
  sessionId: string;
  role: string;
  createdAt: Date;
  record: Record<string, unknown>;
}

type Block = { type?: unknown; text?: unknown; synthetic?: unknown };

/** The text a person sees in one log message, markers stripped, one line. Empty when none. Pure. */
export function visibleMessageText(record: Record<string, unknown>): string {
  const blocks = Array.isArray(record.blocks) ? (record.blocks as Block[]) : [];
  const raw = blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string' && block.synthetic !== true)
    .map((block) => block.text as string)
    .join('\n')
    .trim();
  if (!raw || isBotHandoff(raw)) return '';
  return parseBotSender(raw).body.replace(/\s+/g, ' ').trim();
}

/** `text` cut to `BOT_LIMITS.last_message_chars`. Pure. */
function cut(text: string): string {
  const max = BOT_LIMITS.last_message_chars;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export interface ChatTail {
  lastMessage: BotLastMessage | null;
  /** When the Bot last wrote visible text; null when not among the newest messages read. */
  lastBotAt: Date | null;
}

/**
 * The tail of one chat session from its newest log rows (any order). Pure.
 * `lastMessage`: the newest message with visible text. `lastBotAt`: the newest
 * assistant message with visible text.
 */
export function chatTailOf(rows: readonly ChatLogRow[]): ChatTail {
  const newest = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  let lastMessage: BotLastMessage | null = null;
  let lastBotAt: Date | null = null;
  for (const row of newest) {
    if (row.role !== 'user' && row.role !== 'assistant') continue;
    const text = visibleMessageText(row.record);
    if (!text) continue;
    if (!lastMessage) lastMessage = { text: cut(text), at: row.createdAt.toISOString(), from: row.role === 'assistant' ? 'bot' : 'person' };
    if (row.role === 'assistant') {
      lastBotAt = row.createdAt;
      break;
    }
  }
  return { lastMessage, lastBotAt };
}

/** The Bot wrote after the person last read the chat. Pure. */
export function chatUnread(tail: ChatTail, lastReadAt: Date | null): boolean {
  if (!tail.lastBotAt) return false;
  return lastReadAt === null || tail.lastBotAt.getTime() > lastReadAt.getTime();
}

/** The tail of each chat session in `sessionIds`, in one query. A session with no log has none. */
export async function loadChatTails(sessionIds: readonly string[]): Promise<Map<string, ChatTail>> {
  const tails = new Map<string, ChatTail>();
  const ids = [...new Set(sessionIds)];
  if (ids.length === 0) return tails;
  const rows = await db.execute<{ session_id: string; role: string; created_at: Date | string; record: Record<string, unknown> }>(sql`
    SELECT s.sid AS session_id, m.role, m.created_at, m.record
      FROM unnest(ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]) AS s(sid)
     CROSS JOIN LATERAL (
       SELECT m.role, m.created_at, m.record
         FROM kortix.session_log_messages m
        WHERE m.session_id = s.sid
          AND m.thread_id = (
            SELECT t.thread_id FROM kortix.session_log_threads t
             WHERE t.session_id = s.sid
             ORDER BY (t.parent_thread_id IS NULL) DESC, t.created_at, t.thread_id
             LIMIT 1)
          AND m.deleted_at IS NULL
          AND m.kind = 'turn'
          AND m.role IN ('user', 'assistant')
          AND m.record ->> 'hidden_reason' IS NULL
          AND coalesce(m.record ->> 'status', 'complete') <> 'streaming'
          AND coalesce(m.record ->> 'origin', 'prompt') NOT IN ('automation', 'notification', 'subagent')
        ORDER BY m.seq DESC
        LIMIT ${MESSAGES_PER_SESSION}) m`);
  const list = Array.isArray(rows) ? rows : ((rows as { rows?: unknown[] }).rows ?? []);
  const bySession = new Map<string, ChatLogRow[]>();
  for (const row of list as Array<{ session_id: string; role: string; created_at: Date | string; record: Record<string, unknown> }>) {
    const entry: ChatLogRow = { sessionId: row.session_id, role: row.role, createdAt: new Date(row.created_at), record: row.record ?? {} };
    const existing = bySession.get(row.session_id);
    if (existing) existing.push(entry);
    else bySession.set(row.session_id, [entry]);
  }
  for (const [sessionId, sessionRows] of bySession) tails.set(sessionId, chatTailOf(sessionRows));
  return tails;
}

/**
 * The tail of each chat in `chatIds` from its stored DM, in one query: the
 * newest message (`lastMessage`, one line, cut to the limit; a message with
 * no text shows its file names) and the newest agent message (`lastBotAt`).
 * A chat with no stored message has none.
 */
export async function loadChatMessageTails(chatIds: readonly string[]): Promise<Map<string, ChatTail>> {
  const tails = new Map<string, ChatTail>();
  const ids = [...new Set(chatIds)];
  if (ids.length === 0) return tails;
  const rows = await db.execute<{ chat_id: string; author: string; text: string; files: unknown; created_at: Date | string; last_agent_at: Date | string | null }>(sql`
    SELECT DISTINCT ON (m.chat_id) m.chat_id, m.author, m.text, m.files, m.created_at,
           (SELECT a.created_at FROM kortix.agent_chat_messages a
             WHERE a.chat_id = m.chat_id AND a.author = 'agent'
             ORDER BY a.seq DESC LIMIT 1) AS last_agent_at
      FROM kortix.agent_chat_messages m
     WHERE m.chat_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
     ORDER BY m.chat_id, m.seq DESC`);
  const list = Array.isArray(rows) ? rows : ((rows as { rows?: unknown[] }).rows ?? []);
  for (const row of list as Array<{ chat_id: string; author: string; text: string; files: unknown; created_at: Date | string; last_agent_at: Date | string | null }>) {
    const files = Array.isArray(row.files) ? (row.files as Array<{ path?: unknown }>).map((file) => String(file.path ?? '').split('/').pop()).filter(Boolean) : [];
    const text = (row.text ?? '').replace(/\s+/g, ' ').trim() || files.join(', ');
    tails.set(row.chat_id, {
      lastMessage: text ? { text: cut(text), at: new Date(row.created_at).toISOString(), from: row.author === 'agent' ? 'bot' : 'person' } : null,
      lastBotAt: row.last_agent_at ? new Date(row.last_agent_at) : null,
    });
  }
  return tails;
}
