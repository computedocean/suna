/**
 * The stored DM of a person's chat with a Bot (v1, flag `kortix_bot`):
 * `agent_chat_messages`, apart from the sessions that do the work.
 *
 * - A `person` row: a prompt reached the chat's own session (web, mobile and
 *   CLI all send `POST …/sessions/:id/prompts`). Its `message_id` is the
 *   prompt's own id (`session_lifecycle_commands.command_id`), so a retried
 *   prompt stores it once; a cancel deletes it and an edit changes its text.
 * - An `agent` row from `kortix board post` (`cli`): the chat session or one of
 *   its runs posts with its own token.
 * - An `agent` row at turn end (`auto`): the last visible text of a chat
 *   session's turn (the Slack rule). It is skipped when that text is empty or
 *   equals (trimmed, whitespace collapsed) a message this session already
 *   posted since the turn started. One row per (session, turn): its id is a
 *   hash of both, so a re-sent end frame writes nothing. A task (child)
 *   session never auto-posts: its report reaches the person through the chat
 *   session's next turn.
 *
 * `seq` orders one chat from 1. Each insert takes the next value with
 * `UPDATE agent_chats SET last_message_seq = last_message_seq + 1 … RETURNING`
 * in the insert's transaction: the row lock orders concurrent posts, and a
 * rolled-back insert leaves no gap.
 *
 * The chat is found from the session (`agent_chat_runs.session_id`, else
 * `agent_chats.current_session_id`), never from the request body.
 */
import type { BotMessage, BotMessageAuthor, BotMessageSource, BotMessagesQuery, BotMessagesResponse, PostChatMessageBody } from '@kortix/api-contract';
import { BOT_LIMITS } from '@kortix/api-contract';
import { sessionTurns } from '@kortix/db';
import { agentChatMessages, agentChatRuns, agentChats, agentChatTasks, projectSessions } from '@kortix/db/schema';
import { genuiToMarkdown } from '@kortix/sdk/genui';
import { and, desc, eq, gte, ilike, lt, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import { captureProductEvent } from '../../../shared/product-analytics';
import { projectsView } from '../../../workspaces/rows';
import type { ProjectRow } from '../serializers';
import { readLastTurnAnswer } from '../session-last-answer';
import { storedSandboxTurns } from '../../session-turn-ledger';
import { botKindOf } from './task-events';
import { AgentBotError, botForbidden, botInvalid, botNotFound, type BotActor, loggedError } from './types';

type MessageRow = typeof agentChatMessages.$inferSelect;
type MessageFile = { path: string; kind: string };

/** The longest file path a post may name. */
const FILE_PATH_MAX = 1_024;
/** Where a posted file may live: the workspace and the mounted drives, never the box's system files. */
const FILE_ROOTS = ['/workspace/', '/drives/'] as const;

/** A posted file's path, normalized, when it lies under `FILE_ROOTS`; else null. Pure. */
export function postedFilePath(raw: string): string | null {
  const path = raw.trim();
  if (!path.startsWith('/') || path.includes('\0')) return null;
  const normal = posix.normalize(path);
  return FILE_ROOTS.some((root) => normal.startsWith(root) && normal.length > root.length) ? normal : null;
}
/** Session-log messages read for the turn's answer when the end frame carries no text. */
const ANSWER_READ_LIMIT = 20;

const warn = (what: string, sessionId: string) => (error: unknown) => {
  logger.warn(`[agent-bots] ${what}`, { session_id: sessionId, error: loggedError(error) });
};

/** The chat a session belongs to, with what a message from it records. */
export interface ChatOfSession {
  chatId: string;
  projectId: string;
  accountId: string;
  agentName: string;
  /** The person the chat belongs to. */
  userId: string;
  /** `chat`: the chat's own session (any generation). `child`: a run it started. */
  trigger: 'chat' | 'child';
  runId: string | null;
  taskId: string | null;
  /** `kortix_bot` is on in the chat's workspace. */
  flagOn: boolean;
}

/**
 * The chat `sessionId` belongs to: a run of it (chat or child), else the chat
 * whose current session it is. `projectId` limits it to one workspace. Null
 * for every other session.
 */
export async function agentChatOfSession(sessionId: string, projectId?: string): Promise<ChatOfSession | null> {
  const columns = {
    chatId: agentChats.chatId,
    projectId: agentChats.projectId,
    agentName: agentChats.agentName,
    userId: agentChats.userId,
    accountId: projectsView.accountId,
    metadata: projectsView.metadata,
  };
  const inProject = projectId ? eq(agentChats.projectId, projectId) : undefined;
  const [run] = await db
    .select({ ...columns, runId: agentChatRuns.runId, trigger: agentChatRuns.trigger, taskId: agentChatTasks.taskId })
    .from(agentChatRuns)
    .innerJoin(agentChats, eq(agentChats.chatId, agentChatRuns.chatId))
    .innerJoin(projectsView, eq(projectsView.projectId, agentChats.projectId))
    .leftJoin(agentChatTasks, eq(agentChatTasks.sessionId, agentChatRuns.sessionId))
    .where(and(eq(agentChatRuns.sessionId, sessionId), inProject))
    .limit(1);
  if (run) {
    const { metadata, trigger, ...rest } = run;
    return { ...rest, trigger: trigger === 'child' ? 'child' : 'chat', flagOn: resolveFeatureFlag(metadata, 'kortix_bot') };
  }
  // The chat run is recorded at create, best effort: the current session still counts without it.
  const [chat] = await db
    .select(columns)
    .from(agentChats)
    .innerJoin(projectsView, eq(projectsView.projectId, agentChats.projectId))
    .where(and(eq(agentChats.currentSessionId, sessionId), inProject))
    .limit(1);
  if (!chat) return null;
  const { metadata, ...rest } = chat;
  return { ...rest, trigger: 'chat', runId: null, taskId: null, flagOn: resolveFeatureFlag(metadata, 'kortix_bot') };
}

/** A message on the wire. Pure. */
export function serializeChatMessage(row: MessageRow): BotMessage {
  return {
    message_id: row.messageId,
    chat_id: row.chatId,
    seq: Number(row.seq),
    author: row.author === 'person' ? 'person' : 'agent',
    user_id: row.userId,
    session_id: row.sessionId,
    run_id: row.runId,
    task_id: row.taskId,
    text: row.text,
    files: Array.isArray(row.files) ? row.files.map((file) => ({ path: String(file.path), kind: String(file.kind ?? '') })) : [],
    source: row.source === 'cli' || row.source === 'auto' ? row.source : 'person',
    created_at: row.createdAt.toISOString(),
  };
}

/** Text compared for "already posted": trimmed, whitespace runs collapsed. Pure. */
export function comparableText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** A file's kind: the lower-case extension of its name, `''` when it has none. Pure. */
export function fileKindOf(path: string): string {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

/** A uuid derived from `key` (a version-5 layout over sha-256): the same key always names the same message. Pure. */
export function stableMessageId(key: string): string {
  const bytes = createHash('sha256').update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The id of the turn-end post of one turn of one session. Pure. */
export function autoPostMessageId(sessionId: string, turnMessageId: string): string {
  return stableMessageId(`agent-chat-auto:${sessionId}:${turnMessageId}`);
}

interface NewMessage {
  messageId: string;
  chatId: string;
  author: BotMessageAuthor;
  source: BotMessageSource;
  userId: string | null;
  sessionId: string | null;
  runId: string | null;
  taskId: string | null;
  text: string;
  files: MessageFile[];
}

/** Thrown inside the insert transaction to roll back its seq: the message id is stored already. */
class AlreadyStored extends Error {}

async function messageById(messageId: string): Promise<MessageRow | null> {
  const [row] = await db.select().from(agentChatMessages).where(eq(agentChatMessages.messageId, messageId)).limit(1);
  return row ?? null;
}

/**
 * Store one message, idempotent on `messageId`. The next `seq` and the insert
 * share one transaction. Null when the chat is gone. A stored id answers that
 * row (`created: false`); the caller checks it is of the same chat.
 */
async function insertChatMessage(input: NewMessage): Promise<{ row: MessageRow; created: boolean } | null> {
  const stored = await messageById(input.messageId);
  if (stored) return { row: stored, created: false };
  try {
    const row = await db.transaction(async (tx) => {
      const [bumped] = await tx
        .update(agentChats)
        .set({ lastMessageSeq: sql`${agentChats.lastMessageSeq} + 1` })
        .where(eq(agentChats.chatId, input.chatId))
        .returning({ seq: agentChats.lastMessageSeq });
      if (!bumped) return null;
      const [inserted] = await tx
        .insert(agentChatMessages)
        .values({ ...input, seq: Number(bumped.seq) })
        .onConflictDoNothing({ target: agentChatMessages.messageId })
        .returning();
      // A concurrent insert of the same id committed first: roll back this seq.
      if (!inserted) throw new AlreadyStored();
      return inserted;
    });
    return row ? { row, created: true } : null;
  } catch (error) {
    if (!(error instanceof AlreadyStored)) throw error;
    const raced = await messageById(input.messageId);
    return raced ? { row: raced, created: false } : null;
  }
}

/** The files of a prompt's parts, by name only: a part's URL (a data URL, a signed link) is never stored. Pure. */
export function promptFiles(parts: ReadonlyArray<Record<string, unknown>>): MessageFile[] {
  const files: MessageFile[] = [];
  for (const part of parts) {
    if (part.type !== 'file') continue;
    const name = [part.filename, part.name].find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim();
    if (name) files.push({ path: name.slice(0, FILE_PATH_MAX), kind: fileKindOf(name) });
  }
  return files;
}

/**
 * A person's prompt reached `sessionId` (`POST …/prompts`): store it in the
 * chat's DM when the session is a chat's own session and `kortix_bot` is on.
 * `promptId` (the prompt's command id) is the message id, so a retry stores it
 * once. Nothing for any other session. Never throws: returns null on a
 * failure, logged.
 */
export async function insertPersonMessage(input: {
  projectId: string;
  projectMetadata: unknown;
  sessionId: string;
  userId: string;
  promptId: string;
  text: string;
  parts: ReadonlyArray<Record<string, unknown>>;
}): Promise<{ message: BotMessage; created: boolean; agentName: string } | null> {
  if (!resolveFeatureFlag(input.projectMetadata, 'kortix_bot')) return null;
  try {
    const chat = await agentChatOfSession(input.sessionId, input.projectId);
    if (!chat || chat.trigger !== 'chat') return null;
    const stored = await insertChatMessage({
      messageId: input.promptId,
      chatId: chat.chatId,
      author: 'person',
      source: 'person',
      userId: input.userId,
      sessionId: input.sessionId,
      runId: chat.runId,
      taskId: null,
      text: input.text.trim().slice(0, BOT_LIMITS.message_text_max),
      files: promptFiles(input.parts),
    });
    if (!stored || stored.row.chatId !== chat.chatId) return null;
    return { message: serializeChatMessage(stored.row), created: stored.created, agentName: chat.agentName };
  } catch (error) {
    warn('person message not stored', input.sessionId)(error);
    return null;
  }
}

/** A queued prompt's text changed (`PATCH …/prompts/:id`): its person row follows. Never throws. */
export async function editPersonMessage(projectMetadata: unknown, promptId: string, text: string): Promise<void> {
  if (!resolveFeatureFlag(projectMetadata, 'kortix_bot')) return;
  await db
    .update(agentChatMessages)
    .set({ text: text.trim().slice(0, BOT_LIMITS.message_text_max) })
    .where(and(eq(agentChatMessages.messageId, promptId), eq(agentChatMessages.author, 'person')))
    .catch(warn('person message not edited', promptId));
}

/** A queued prompt was cancelled (`DELETE …/prompts/:id`): its person row goes. Never throws. */
export async function deletePersonMessage(projectMetadata: unknown, promptId: string): Promise<void> {
  if (!resolveFeatureFlag(projectMetadata, 'kortix_bot')) return;
  await db
    .delete(agentChatMessages)
    .where(and(eq(agentChatMessages.messageId, promptId), eq(agentChatMessages.author, 'person')))
    .catch(warn('person message not deleted', promptId));
}

/** `%`, `_` and `\` match themselves in an ILIKE pattern. Pure. */
function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * One page of a chat's DM: the newest `limit` messages before `before`
 * (exclusive), oldest first. `q`: only messages whose text contains it,
 * case-insensitive. `has_more`: an older matching message exists.
 */
export async function listChatMessages(chatId: string, query: BotMessagesQuery): Promise<BotMessagesResponse> {
  const limit = Math.min(Math.max(1, query.limit ?? 50), BOT_LIMITS.messages_page_max);
  const q = query.q?.trim();
  const rows = await db
    .select()
    .from(agentChatMessages)
    .where(
      and(
        eq(agentChatMessages.chatId, chatId),
        query.before !== undefined ? lt(agentChatMessages.seq, query.before) : undefined,
        q ? ilike(agentChatMessages.text, `%${likeLiteral(q)}%`) : undefined,
      ),
    )
    .orderBy(desc(agentChatMessages.seq))
    .limit(limit + 1);
  return { messages: rows.slice(0, limit).reverse().map(serializeChatMessage), has_more: rows.length > limit };
}

/**
 * The chat of a session that calls with its own token. `403 bot_forbidden`
 * for any other caller; `404 bot_not_found` when the session is no chat
 * session or run of a Bot in this workspace, or `kortix_bot` is off there.
 */
async function ownSessionChat(project: ProjectRow, actor: BotActor, sessionId: string): Promise<ChatOfSession> {
  if (!actor.sessionId || actor.sessionId !== sessionId) throw botForbidden("Only the session's own token reads or posts its chat.");
  const chat = await agentChatOfSession(sessionId, project.projectId);
  if (!chat || !chat.flagOn) throw new AgentBotError(404, 'bot_not_found', 'This session is not an agent chat or one of its tasks.');
  // A run the chat started may run another agent (a delegate). Only the Bot's own
  // agent reads the person's chat or speaks in it as the Bot.
  if (chat.trigger === 'child' && (await sessionAgentName(sessionId)) !== chat.agentName.toLowerCase()) {
    throw botForbidden("Only the agent's own sessions read or post its chat.");
  }
  return chat;
}

async function sessionAgentName(sessionId: string): Promise<string | null> {
  const [row] = await db.select({ agentName: projectSessions.agentName }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId)).limit(1);
  return row?.agentName.toLowerCase() ?? null;
}

/** The chat's whole DM, one page, read by one of its sessions (`GET …/sessions/:id/chat-messages`). */
export async function listSessionChatMessages(project: ProjectRow, actor: BotActor, sessionId: string, query: BotMessagesQuery): Promise<BotMessagesResponse> {
  const chat = await ownSessionChat(project, actor, sessionId);
  return listChatMessages(chat.chatId, query);
}

/**
 * A post from the chat session or one of its runs (`kortix board post`,
 * `POST …/sessions/:id/chat-messages`). `message_id`, when given, makes a
 * retry return the same message. `created`: false for a retry.
 */
export async function postAgentMessage(
  project: ProjectRow,
  actor: BotActor,
  sessionId: string,
  body: PostChatMessageBody,
): Promise<{ message: BotMessage; created: boolean; agentName: string }> {
  const chat = await ownSessionChat(project, actor, sessionId);
  const text = body.text.trim();
  if (!text) throw botInvalid('text is empty.');
  const files: MessageFile[] = [];
  for (const file of body.files ?? []) {
    if (!file.path.trim() || file.path.length > FILE_PATH_MAX) throw botInvalid(`A file path is 1-${FILE_PATH_MAX} characters.`);
    const path = postedFilePath(file.path);
    if (!path) throw botInvalid(`A posted file lies under ${FILE_ROOTS.join(' or ')}: ${file.path.slice(0, 200)}`);
    files.push({ path, kind: fileKindOf(path) });
  }
  const stored = await insertChatMessage({
    messageId: body.message_id ?? randomUUID(),
    chatId: chat.chatId,
    author: 'agent',
    source: 'cli',
    userId: null,
    sessionId,
    runId: chat.runId,
    taskId: chat.taskId,
    text,
    files,
  });
  if (!stored) throw botNotFound();
  if (stored.row.chatId !== chat.chatId || stored.row.author !== 'agent') throw botInvalid('message_id names another message.');
  return { message: serializeChatMessage(stored.row), created: stored.created, agentName: chat.agentName };
}

/** What a turn end tells the auto-post (`publishTurnEnd`). */
export interface TurnReplyInput {
  sessionId: string;
  status: 'idle' | 'error';
  /** The turn's last assistant text from the end frame, already relayed to markdown; absent from an older daemon. */
  finalText?: string;
  turnMessageId: string | null;
}

/**
 * Where "this turn" starts for the already-posted check: the turn's ledger
 * row, else the newest person message of the session, else null (no check).
 */
async function turnStartOf(chatId: string, sessionId: string, turnMessageId: string): Promise<Date | null> {
  const [turn] = await db
    .select({ startedAt: sessionTurns.startedAt })
    .from(sessionTurns)
    .where(and(eq(sessionTurns.sessionId, sessionId), eq(sessionTurns.messageId, turnMessageId)))
    .orderBy(desc(sessionTurns.startedAt))
    .limit(1);
  if (turn) return turn.startedAt;
  const [person] = await db
    .select({ createdAt: agentChatMessages.createdAt })
    .from(agentChatMessages)
    .where(and(eq(agentChatMessages.chatId, chatId), eq(agentChatMessages.sessionId, sessionId), eq(agentChatMessages.author, 'person')))
    .orderBy(desc(agentChatMessages.seq))
    .limit(1);
  return person?.createdAt ?? null;
}

/**
 * The Slack rule, at the end of a chat session's turn: post the turn's last
 * visible text to the DM, unless it is empty or equals a message this session
 * already posted since the turn started. An aborted or failed turn that wrote
 * text posts it too: the person saw it stream. Only a chat's own session, only
 * an end with a turn id, only while `kortix_bot` is on. The text comes from
 * the end frame, else (absent or blank) from the stored session log. When no
 * turn start is known, the already-posted check is skipped. One row per turn.
 * Never throws. Returns the stored message, or null when nothing was posted.
 */
export async function autoPostTurnReply(input: TurnReplyInput): Promise<BotMessage | null> {
  if (!input.turnMessageId) return null;
  try {
    const chat = await agentChatOfSession(input.sessionId);
    if (!chat || !chat.flagOn || chat.trigger !== 'chat') return null;
    const messageId = autoPostMessageId(input.sessionId, input.turnMessageId);
    if (await messageById(messageId)) return null;
    // The frame's text is relayed to markdown already; the stored log's is turned into markdown here, the same way.
    const fromLog = async () =>
      genuiToMarkdown(((await readLastTurnAnswer(input.sessionId, { limit: ANSWER_READ_LIMIT, maxChars: BOT_LIMITS.message_text_max, full: true }))?.text ?? '').trim());
    const fromFrame = input.finalText?.trim() ?? '';
    const text = (fromFrame || (await fromLog()).trim()).slice(0, BOT_LIMITS.message_text_max);
    if (!text) return null;
    // Text read from the log (a stop, an older daemon) may be the turn before this one, when this
    // turn's prompt is not stored yet: it is checked against everything this session posted.
    // No known turn start for frame text: the check is skipped, so an earlier answer never hides this one.
    const since = fromFrame ? await turnStartOf(chat.chatId, input.sessionId, input.turnMessageId) : new Date(0);
    if (since) {
      const posted = await db
        .select({ text: agentChatMessages.text })
        .from(agentChatMessages)
        .where(
          and(
            eq(agentChatMessages.chatId, chat.chatId),
            eq(agentChatMessages.sessionId, input.sessionId),
            eq(agentChatMessages.author, 'agent'),
            gte(agentChatMessages.createdAt, since),
          ),
        );
      const wanted = comparableText(text);
      if (posted.some((row) => comparableText(row.text) === wanted)) return null;
    }
    const stored = await insertChatMessage({
      messageId,
      chatId: chat.chatId,
      author: 'agent',
      source: 'auto',
      userId: null,
      sessionId: input.sessionId,
      runId: chat.runId,
      taskId: null,
      text,
      files: [],
    });
    if (!stored?.created) return null;
    // Counts only, for the person whose chat it is (the bot_task_* precedent).
    captureProductEvent({
      userId: chat.userId,
      accountId: chat.accountId,
      event: 'bot_message_posted',
      dedupeKey: stored.row.messageId,
      properties: { project_id: chat.projectId, author: 'agent', via: 'auto', bot_kind: botKindOf(chat.agentName) },
    });
    return serializeChatMessage(stored.row);
  } catch (error) {
    warn('turn reply not posted', input.sessionId)(error);
    return null;
  }
}

/**
 * A computer stop (`POST …/stop`) ends the box with its turn, and the box is
 * often gone before its end frame arrives. So the stop posts, for each turn
 * the box was running, the text that turn wrote, read from the stored log.
 * The same row as the end frame's own post (`autoPostMessageId`), so a frame
 * that still arrives writes nothing. Never throws.
 */
export async function postStoppedTurnReplies(sessionId: string, metadata: Record<string, unknown> | null | undefined): Promise<void> {
  for (const turn of storedSandboxTurns(metadata)) {
    if (turn.messageId) await autoPostTurnReply({ sessionId, status: 'error', turnMessageId: turn.messageId });
  }
}
