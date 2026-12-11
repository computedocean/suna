/**
 * Bots over iMessage: the Bot side of the channel. Wire contract:
 * @kortix/api-contract bots.ts. iMessage has no flag of its own: it is on for
 * a workspace when `kortix_bot` is on and the server has an iMessage provider
 * (`imessageConfigured()`). Without a provider the pairing and unpair routes
 * answer `404 imessage_unavailable` and the handle list `available: false`.
 *
 * - Pairing: a person with `use` (never a session token) issues a single-use code
 *   (`issueImessagePairing`) and texts `Connect to <Bot>: <code>` to the line.
 *   The channel module (channels/imessage) claims the code and writes the
 *   `bot_handles` row. Only the code's hash is stored; at most
 *   `PAIRING_LIVE_CODES_MAX` live codes per person per Bot.
 * - Inbound: the channel module asks `imessageBotGate` once per text, then
 *   `promptBotChatFromImessage` prompts the Bot's one chat as the person, the
 *   same way the web composer does (`routes/session-prompts.ts`), with
 *   lifecycle source `imessage`.
 * - Unpair: the number's owner or a person who can configure the Bot removes
 *   the row; the chat identity link is revoked with it.
 *
 * The channel module reads these through projects/surface.ts; the three
 * route-facing functions are called only by routes/bots.ts.
 */
import { createHash } from 'node:crypto';
import type { BotImessageHandle, BotImessageHandleListResponse, BotImessagePairing } from '@kortix/api-contract';
import { botHandles, botPairingCodes, bots, projectSessions } from '@kortix/db';
import { MAX_SESSION_ATTACHMENT_BYTES } from '@kortix/shared';
import { and, asc, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { checkBillingAdmission } from '../../../billing/services/billing-gate';
import { chatUser, revokeChatIdentity } from '../../../channels/core/identity';
import { config, imessageConfigured, imessageLineId } from '../../../config';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { PROJECT_ACTIONS } from '../../../iam';
import { actorForUser } from '../../../iam/actor';
import { authorize } from '../../../iam/authorize';
import { logger } from '../../../lib/logger';
import { db } from '../../../shared/db';
import {
  PAIRING_CODE_TTL_MS,
  PAIRING_LIVE_CODES_MAX,
  hashHandleForLog,
  hashPairingCode,
  imessageSmsUrl,
  newPairingCode,
  normalizeImessageHandle,
  pairingText,
} from '../../../shared/imessage-pairing';
import { isUuid } from '../../../shared/validate';
import { missingClaudeSubscription } from '../../claude-subscription/gate';
import { produce, sessionAudience, sessionMessageEvent } from '../../events/producers';
import { drainSessionLifecycleQueue, enqueueContinueSessionCommand, enqueueReleasingHold } from '../../session-lifecycle';
import { flattenPromptText, sanitizeInboxPromptParts } from '../../session-lifecycle/prompt-parts';
import { mintWireMessageId } from '../../wire-message-id';
import { loadProjectRow } from '../project-access';
import type { ProjectRow } from '../serializers';
import { sessionAttachmentStore } from '../session-attachments';
import { botAccess } from './access';
import { botActorGroupIds, loadBotMembers, loadBotMembersOf } from './members';
import { BotChatCreateError, BotError, ensureBotChat, usableBot, visibleBot, type BotActor } from './service';

const PLATFORM = 'imessage';
/** Most Bots the `switch` reply lists (one digit each). */
const SWITCH_BOTS_MAX = 9;
/** `client_message_id` cap of the prompt inbox. */
const CLIENT_MESSAGE_ID_MAX = 128;
const MIME_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;

type BotRow = typeof bots.$inferSelect;
type HandleRow = typeof botHandles.$inferSelect;

// ─── Gate ───────────────────────────────────────────────────────────────────

export type ImessageBotGate =
  | { ok: true; projectId: string; accountId: string; botId: string; botName: string }
  | { ok: false; reason: 'not_found' | 'archived' | 'forbidden' | 'flag_off' };

/** A person acting from their phone: never an admin here, never session-bound. */
async function phoneActor(userId: string, accountId: string): Promise<BotActor> {
  return { userId, isAdmin: false, groupIds: await botActorGroupIds(userId, accountId), sessionId: null };
}

async function maySessionStart(userId: string, accountId: string, projectId: string): Promise<boolean> {
  const verdict = await authorize(actorForUser(userId, accountId), PROJECT_ACTIONS.PROJECT_SESSION_START, { type: 'project', id: projectId });
  return verdict.allowed;
}

/**
 * Whether a text from `userId` may prompt this Bot now: the Bot exists and is
 * not archived, `kortix_bot` is on for its project, the server has an
 * iMessage provider (`imessageConfigured()`), the person may start
 * sessions in the project and has `use` on the Bot. One call per inbound text.
 */
export async function imessageBotGate(botId: string, userId: string): Promise<ImessageBotGate> {
  return (await gateWithProject(botId, userId)).gate;
}

/** The gate, and the project row when it passed (the prompt reuses it). */
async function gateWithProject(botId: string, userId: string): Promise<{ gate: ImessageBotGate; project: ProjectRow | null }> {
  const refuse = (reason: 'not_found' | 'archived' | 'forbidden' | 'flag_off') => ({ gate: { ok: false as const, reason }, project: null });
  if (!isUuid(botId)) return refuse('not_found');
  const [bot] = await db.select().from(bots).where(eq(bots.botId, botId)).limit(1);
  if (!bot) return refuse('not_found');
  if (bot.archivedAt) return refuse('archived');
  const project = await loadProjectRow(bot.projectId);
  if (!project) return refuse('not_found');
  if (!resolveFeatureFlag(project.metadata, 'kortix_bot') || !imessageConfigured()) return refuse('flag_off');
  if (!(await maySessionStart(userId, project.accountId, project.projectId))) return refuse('forbidden');
  const [actor, members] = await Promise.all([phoneActor(userId, project.accountId), loadBotMembers(bot.botId)]);
  if (!botAccess(bot, actor, members).use) return refuse('forbidden');
  return { gate: { ok: true, projectId: project.projectId, accountId: project.accountId, botId: bot.botId, botName: bot.name }, project };
}

/** Bots of `projectId` that `userId` may use, not archived, ordered by name (case-insensitive), at most 9. */
export async function imessageSwitchBots(projectId: string, userId: string): Promise<Array<{ botId: string; name: string }>> {
  const project = await loadProjectRow(projectId);
  if (!project) return [];
  if (!(await maySessionStart(userId, project.accountId, project.projectId))) return [];
  const rows = await db
    .select()
    .from(bots)
    .where(and(eq(bots.projectId, project.projectId), isNull(bots.archivedAt)))
    .orderBy(asc(sql`lower(${bots.name})`), asc(bots.createdAt));
  if (rows.length === 0) return [];
  const [actor, members] = await Promise.all([phoneActor(userId, project.accountId), loadBotMembersOf(rows.map((row) => row.botId))]);
  return rows
    .filter((row) => botAccess(row, actor, members.get(row.botId) ?? []).use)
    .slice(0, SWITCH_BOTS_MAX)
    .map((row) => ({ botId: row.botId, name: row.name }));
}

// ─── Prompt ─────────────────────────────────────────────────────────────────

export interface ImessagePromptInput {
  botId: string;
  userId: string;
  lineId: string;
  /** The provider's message id. `client_message_id` = `imessage:<id>`, cut to 128 characters. */
  providerMessageId: string;
  text: string;
  files: Array<{ filename: string; mime: string; bytes: Uint8Array }>;
}

export type ImessagePromptResult =
  | { ok: true; sessionId: string; idempotencyKey: string; deduped: boolean }
  | { ok: false; reason: 'forbidden' | 'billing' | 'claude_subscription' | 'invalid' | 'start_failed'; message: string };

/**
 * A stable attachment id per (line, message, file index): a retried job
 * writes the same object again instead of a second copy.
 */
function inboundAttachmentId(lineId: string, providerMessageId: string, index: number): string {
  const hex = createHash('sha256').update(`imessage:${lineId}:${providerMessageId}:${index}`).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function cleanFilename(raw: string): string {
  return (raw.trim() || 'File').slice(0, 1024);
}

function cleanMime(raw: string): string {
  const mime = (raw.split(';')[0] ?? '').trim().toLowerCase();
  return MIME_RE.test(mime) ? mime : 'application/octet-stream';
}

/**
 * Prompt the Bot's one chat as `userId`, the way the web composer does
 * (`routes/session-prompts.ts`): the gate, the chat (`ensureBotChat`), the
 * files into the session's attachment store, the part checks, the billing
 * gate, the Claude subscription gate, the `session.message.received` event,
 * then the prompt row (source `imessage`, `bindTurnIdentity`: the turn runs as
 * the person) and a drain. A replay of the same provider message is the same
 * row (`deduped: true`). An unexpected failure (database, storage) throws, so
 * the inbound job retries it.
 */
export async function promptBotChatFromImessage(input: ImessagePromptInput): Promise<ImessagePromptResult> {
  const { gate, project } = await gateWithProject(input.botId, input.userId);
  if (!gate.ok || !project) return { ok: false, reason: 'forbidden', message: 'This agent is not available to you.' };
  const actor = await phoneActor(input.userId, project.accountId);

  let sessionId: string;
  try {
    sessionId = (await ensureBotChat(project, actor, gate.botId)).session_id;
  } catch (error) {
    if (error instanceof BotError) return { ok: false, reason: 'forbidden', message: error.message };
    if (error instanceof BotChatCreateError) return { ok: false, reason: 'start_failed', message: error.message };
    throw error;
  }
  const [session] = await db
    .select({ sessionId: projectSessions.sessionId, visibility: projectSessions.visibility, spaceId: projectSessions.spaceId, metadata: projectSessions.metadata })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (!session) return { ok: false, reason: 'start_failed', message: 'The agent chat session was not found.' };

  const rawParts: Array<Record<string, unknown>> = [];
  if (input.text.trim()) rawParts.push({ type: 'text', text: input.text });
  for (const [index, file] of input.files.entries()) {
    if (file.bytes.byteLength > MAX_SESSION_ATTACHMENT_BYTES) {
      return { ok: false, reason: 'invalid', message: 'Attachments must be 50 MiB or smaller.' };
    }
    const filename = cleanFilename(file.filename);
    const mime = cleanMime(file.mime);
    const saved = await sessionAttachmentStore().put({
      projectId: project.projectId,
      sessionId,
      attachmentId: inboundAttachmentId(input.lineId, input.providerMessageId, index),
      filename,
      mime,
      bytes: file.bytes,
    });
    rawParts.push({ type: 'file', mime, filename, url: saved.url });
  }
  const sanitized = sanitizeInboxPromptParts(rawParts);
  if ('error' in sanitized) return { ok: false, reason: 'invalid', message: sanitized.error };
  const parts = sanitized.parts;
  const text = flattenPromptText(parts);

  const billing = await checkBillingAdmission(project.accountId);
  if (!billing.ok) return { ok: false, reason: 'billing', message: billing.message };
  const metadata = (session.metadata ?? {}) as Record<string, unknown>;
  const missing = await missingClaudeSubscription({
    accountId: project.accountId,
    projectId: project.projectId,
    sessionId,
    userId: input.userId,
    model: typeof metadata.model === 'string' ? metadata.model : null,
  });
  if (missing) return { ok: false, reason: 'claude_subscription', message: missing.message };

  const clientMessageId = `imessage:${input.providerMessageId}`.slice(0, CLIENT_MESSAGE_ID_MAX);
  const idempotencyKey = `prompt:${sessionId}:${clientMessageId}`;
  await produce(
    project.projectId,
    sessionMessageEvent({
      sessionId,
      text,
      key: idempotencyKey,
      author: { type: 'person', id: input.userId },
      audience: sessionAudience(session),
    }),
  );
  const enqueued = await enqueueReleasingHold(sessionId, (hold) =>
    enqueueContinueSessionCommand({
      source: 'imessage',
      projectId: project.projectId,
      accountId: project.accountId,
      sessionId,
      actorUserId: input.userId,
      // The turn runs as the person who texted, from the moment it is delivered.
      bindTurnIdentity: true,
      text,
      parts,
      idempotencyKey,
      clientMessageId,
      // Server-minted: re-placed above the transcript on delivery.
      wireMessageId: mintWireMessageId({ nowMs: Date.now() }).id,
      remintOnDelivery: true,
      placement: 'transcript',
      delivery: 'steer',
      ...(hold ?? {}),
    }),
  );
  if (!enqueued.deduped) {
    void drainSessionLifecycleQueue({ idempotencyKey, burst: false }).catch(() => undefined);
  }
  return { ok: true, sessionId, idempotencyKey, deduped: enqueued.deduped };
}

// ─── Routes: pairing codes and paired numbers ───────────────────────────────

const notFound = () => new BotError(404, 'bot_not_found', 'Agent not found.');

/** No iMessage provider on this server (`imessageConfigured()` false): pairing and unpair are `404 imessage_unavailable`. */
function requireImessage(): void {
  if (!imessageConfigured()) throw new BotError(404, 'imessage_unavailable', 'iMessage is not available on this server.');
}

/**
 * Pairing is a person's act. A session token (a Bot chat's `KORTIX_TOKEN`
 * names the Bot's owner) never issues a code, lists numbers or removes one:
 * a code it issued would pair whoever texts it as that token's person.
 */
function refuseSession(actor: BotActor): void {
  if (actor.sessionBound) throw new BotError(403, 'bot_forbidden', 'A pairing is made by a person, not by a session.');
}

function lineHandle(): string {
  return config.IMESSAGE_LINE_HANDLE ?? '';
}

/**
 * A new pairing code for the caller and this Bot (`use`). The oldest live
 * codes expire so at most `PAIRING_LIVE_CODES_MAX` stay live, the new one
 * included. A per-(Bot, person) transaction lock keeps two concurrent calls
 * from both seeing room.
 */
export async function issueImessagePairing(project: ProjectRow, actor: BotActor, botId: string): Promise<BotImessagePairing> {
  refuseSession(actor);
  requireImessage();
  const bot: BotRow = await usableBot(project.projectId, botId, actor);
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newPairingCode();
    const expiresAt = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`bot-imessage-pairing:${bot.botId}:${actor.userId}`}, 0))`);
      const beyondLimit = tx
        .select({ codeHash: botPairingCodes.codeHash })
        .from(botPairingCodes)
        .where(
          and(
            eq(botPairingCodes.botId, bot.botId),
            eq(botPairingCodes.userId, actor.userId),
            isNull(botPairingCodes.usedAt),
            gt(botPairingCodes.expiresAt, sql`now()`),
          ),
        )
        .orderBy(desc(botPairingCodes.createdAt))
        .offset(PAIRING_LIVE_CODES_MAX - 1);
      await tx.update(botPairingCodes).set({ expiresAt: sql`now()` }).where(inArray(botPairingCodes.codeHash, beyondLimit));
      const [row] = await tx
        .insert(botPairingCodes)
        .values({
          codeHash: hashPairingCode(code),
          botId: bot.botId,
          userId: actor.userId,
          expiresAt: sql`now() + ${`${PAIRING_CODE_TTL_MS} milliseconds`}::interval`,
        })
        .onConflictDoNothing({ target: botPairingCodes.codeHash })
        .returning({ expiresAt: botPairingCodes.expiresAt });
      return row?.expiresAt ?? null;
    });
    // A hash collision with a stored code (spent codes stay a day): draw again.
    if (!expiresAt) continue;
    const smsUrl = imessageSmsUrl(lineHandle(), pairingText(bot.name, code));
    return { code, expires_at: expiresAt.toISOString(), sms_url: smsUrl, qr_url: smsUrl, line_handle: lineHandle() };
  }
  throw new Error('No free pairing code after 3 draws.');
}

function serializeHandle(row: HandleRow): BotImessageHandle {
  return {
    handle: row.handle,
    bot_id: row.botId,
    user_id: row.userId,
    created_at: row.createdAt.toISOString(),
    last_message_at: row.lastMessageAt?.toISOString() ?? null,
  };
}

/**
 * The caller's own numbers paired with this Bot on the line, oldest first.
 * Needs `use`. Without an iMessage provider: `available: false` and no handles.
 */
export async function listImessageHandles(project: ProjectRow, actor: BotActor, botId: string): Promise<BotImessageHandleListResponse> {
  refuseSession(actor);
  const bot = await usableBot(project.projectId, botId, actor);
  if (!imessageConfigured()) return { available: false, handles: [] };
  const rows = await db
    .select()
    .from(botHandles)
    .where(
      and(
        eq(botHandles.platform, PLATFORM),
        eq(botHandles.lineId, imessageLineId()),
        eq(botHandles.botId, bot.botId),
        eq(botHandles.userId, actor.userId),
      ),
    )
    .orderBy(asc(botHandles.createdAt));
  return { available: true, handles: rows.map(serializeHandle) };
}

/**
 * Unpair one number from this Bot: its owner, or a person who can configure
 * the Bot. An unknown number, or one paired with another Bot, is `404`. The
 * chat identity link goes with it, so a later text gets "isn't connected".
 */
export async function removeImessageHandle(project: ProjectRow, actor: BotActor, botId: string, handle: string): Promise<void> {
  refuseSession(actor);
  requireImessage();
  const bot = await visibleBot(project.projectId, botId, actor);
  const normalized = normalizeImessageHandle(handle);
  if (!normalized) throw notFound();
  const lineId = imessageLineId();
  const where = and(eq(botHandles.platform, PLATFORM), eq(botHandles.lineId, lineId), eq(botHandles.handle, normalized), eq(botHandles.botId, bot.botId));
  const [row] = await db.select().from(botHandles).where(where).limit(1);
  if (!row) throw notFound();
  if (row.userId !== actor.userId && !botAccess(bot, actor, bot.members).configure) {
    throw new BotError(403, 'bot_forbidden', 'Only the person who paired this number, the owner of this agent and workspace admins can remove it.');
  }
  await db.delete(botHandles).where(where);
  await revokeChatIdentity(chatUser(PLATFORM, lineId, normalized));
  logger.info('[bots] iMessage number unpaired', { bot_id: bot.botId, handle_hash: hashHandleForLog(normalized), by_owner: row.userId === actor.userId });
}
