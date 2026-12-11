/**
 * One inbound text on the Kortix iMessage line, as a durable job
 * (`imessage.inbound`, enqueued by routes.ts, ordered per sender).
 *
 * In order: a pairing code pairs the handle; an unknown handle hears that it
 * is not connected (once an hour); `help`, `stop`, `switch` and a digit after
 * `switch` are line commands; everything else prompts the paired Bot's chat as
 * the paired person, re-checked on every text (`imessageBotGate`).
 *
 * Logs carry only `hashHandleForLog(handle)`, never a number or a text.
 * Replies go through `enqueueImessageSend` keyed by the inbound message, so a
 * retried job never sends a reply twice.
 */
import { imessageLineId } from '../../config';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { imessageBotGate, imessageSwitchBots, promptBotChatFromImessage } from '../../projects/surface';
import {
  hashHandleForLog,
  hashPairingCode,
  normalizeImessageHandle,
  parsePairingCode,
} from '../../shared/imessage-pairing';
import { registerJobHandler } from '../../shared/job-queue';
import { chatUser, linkChatIdentity, revokeChatIdentity } from '../core/identity';
import { parseImessageCommand } from './commands';
import { IMESSAGE_COPY } from './copy';
import { enqueueImessageSend } from './outbound';
import { IMESSAGE_FILES_MAX_BYTES, imessageProvider, imessageSenderTrusted, type InboundImessage } from './provider';
import {
  botById,
  claimPairingCode,
  deleteBotHandle,
  getBotHandle,
  hitThrottle,
  PAIR_FAIL_RULE,
  pairingReplayed,
  setHandlePending,
  setSwitchOffered,
  UNKNOWN_REPLY_RULE,
  upsertBotHandle,
  type BotHandleRow,
} from './store';

export const IMESSAGE_INBOUND_QUEUE = 'imessage.inbound';

/** A digit picks a Bot only this long after the `switch` list went out. */
const SWITCH_WINDOW_MS = 10 * 60_000;
/** Files per inbound text that the Bot receives. */
const FILES_MAX = 4;

interface Ctx {
  message: InboundImessage;
  line: string;
  handle: string;
  /** Replies sent for this inbound message so far: part of each reply's job key. */
  replies: number;
}

async function reply(ctx: Ctx, text: string): Promise<void> {
  const n = ctx.replies++;
  await enqueueImessageSend(ctx.handle, [text], `reply:${ctx.line}:${ctx.message.providerMessageId}:${n}`);
}

function log(ctx: Ctx, event: string, extra: Record<string, unknown> = {}): void {
  logger.info(`[imessage] ${event}`, { handle_hash: hashHandleForLog(ctx.handle), ...extra });
}

/** Forget a pairing: the handle row and its chat identity link. */
async function unpair(ctx: Ctx): Promise<void> {
  await deleteBotHandle(ctx.line, ctx.handle);
  await revokeChatIdentity(chatUser('imessage', ctx.line, ctx.handle));
}

type PairOutcome =
  | { kind: 'bad_code' }
  | { kind: 'gate'; reason: 'not_found' | 'archived' | 'forbidden' | 'flag_off' }
  | { kind: 'other_account' }
  | { kind: 'paired'; botId: string; botName: string };

/**
 * Steps 3a–3e: a pairing code. `existing`: the handle's pairing row before
 * this text, or null.
 *
 * 1. A retried job of the text that already used this code answers
 *    "Connected" again (same reply key, so the phone hears it once) and
 *    counts nothing.
 * 2. The attempt is counted BEFORE the code is tried, in one upsert, so a
 *    burst of texts from one handle gets at most `PAIR_FAIL_RULE.max` tries.
 *    A blocked handle hears nothing: it heard "Too many wrong codes" once,
 *    at the failure that blocked it.
 * 3. Claim, link and pairing row commit in one transaction: a failure in any
 *    step un-spends the code, and the job's retry tries it again.
 */
async function pair(ctx: Ctx, code: string, existing: BotHandleRow | null): Promise<void> {
  const codeHash = hashPairingCode(code);
  const replay = await pairingReplayed(codeHash, ctx.line, ctx.handle);
  if (replay) {
    log(ctx, 'pairing replayed');
    return reply(ctx, IMESSAGE_COPY.connected((await botById(replay.botId))?.name ?? 'the agent'));
  }
  const attempt = await hitThrottle(ctx.line, ctx.handle, 'pair_fail', PAIR_FAIL_RULE);
  if (attempt.count > PAIR_FAIL_RULE.max) {
    log(ctx, 'pairing blocked');
    return;
  }
  const outcome = await db.transaction(async (tx): Promise<PairOutcome> => {
    const claim = await claimPairingCode(codeHash, new Date(), tx);
    if (!claim) return { kind: 'bad_code' };
    const gate = await imessageBotGate(claim.botId, claim.userId);
    // The code stays spent: it named a Bot this person cannot text.
    if (!gate.ok) return { kind: 'gate', reason: gate.reason };
    const person = chatUser('imessage', ctx.line, ctx.handle);
    // A live link with no pairing row is left over from a pairing that is
    // gone (its Bot or workspace was deleted): nobody owns it any more.
    if (!existing) await revokeChatIdentity(person, tx);
    const linked = await linkChatIdentity(person, claim.userId, { executor: tx });
    if (!linked.ok) return { kind: 'other_account' };
    await upsertBotHandle({ lineId: ctx.line, handle: ctx.handle, botId: claim.botId, userId: claim.userId }, tx);
    return { kind: 'paired', botId: claim.botId, botName: gate.botName };
  });
  switch (outcome.kind) {
    case 'bad_code':
      log(ctx, 'pairing code refused', { attempt: attempt.count });
      return reply(ctx, attempt.count >= PAIR_FAIL_RULE.max ? IMESSAGE_COPY.pairBlocked : IMESSAGE_COPY.badCode);
    case 'gate':
      log(ctx, 'pairing gate refused', { reason: outcome.reason });
      return reply(ctx, outcome.reason === 'flag_off' ? IMESSAGE_COPY.unavailable : IMESSAGE_COPY.notConnected);
    case 'other_account':
      log(ctx, 'pairing refused: handle linked to another user');
      return reply(ctx, IMESSAGE_COPY.otherAccount);
    case 'paired':
      log(ctx, 'paired', { botId: outcome.botId });
      return reply(ctx, IMESSAGE_COPY.connected(outcome.botName));
  }
}

/** The `switch` list for a handle: the other Bots the person may use in the current Bot's workspace. */
async function switchCandidates(row: BotHandleRow): Promise<Array<{ botId: string; name: string }> | 'unavailable' | 'gone'> {
  const gate = await imessageBotGate(row.botId, row.userId);
  if (!gate.ok) return gate.reason === 'flag_off' ? 'unavailable' : 'gone';
  return imessageSwitchBots(gate.projectId, row.userId);
}

/** Step 5: a line command. True when the text was handled as one. */
async function command(ctx: Ctx, row: BotHandleRow, text: string): Promise<boolean> {
  const cmd = parseImessageCommand(text);
  if (!cmd) return false;
  if (cmd.kind === 'help') {
    await reply(ctx, IMESSAGE_COPY.help);
    return true;
  }
  if (cmd.kind === 'stop') {
    await unpair(ctx);
    log(ctx, 'stopped');
    await reply(ctx, IMESSAGE_COPY.stopped);
    return true;
  }
  if (cmd.kind === 'pick') {
    const offered = row.switchOfferedAt?.getTime() ?? 0;
    // Outside the window a digit is an ordinary prompt.
    if (Date.now() - offered > SWITCH_WINDOW_MS) return false;
  }
  const bots = await switchCandidates(row);
  if (bots === 'unavailable') {
    await reply(ctx, IMESSAGE_COPY.unavailable);
    return true;
  }
  if (bots === 'gone') {
    await unpair(ctx);
    await reply(ctx, IMESSAGE_COPY.notConnected);
    return true;
  }
  if (bots.length === 0 || (bots.length === 1 && bots[0]!.botId === row.botId)) {
    await setSwitchOffered(ctx.line, ctx.handle, null);
    await reply(ctx, IMESSAGE_COPY.switchNone);
    return true;
  }
  const list = IMESSAGE_COPY.switchList(bots.map((b) => b.name));
  if (cmd.kind === 'switch') {
    await setSwitchOffered(ctx.line, ctx.handle, new Date());
    await reply(ctx, list);
    return true;
  }
  const picked = bots[(cmd as { index: number }).index - 1];
  if (!picked) {
    await setSwitchOffered(ctx.line, ctx.handle, new Date());
    await reply(ctx, list);
    return true;
  }
  const gate = await imessageBotGate(picked.botId, row.userId);
  if (!gate.ok) {
    await reply(ctx, gate.reason === 'flag_off' ? IMESSAGE_COPY.unavailable : list);
    return true;
  }
  await upsertBotHandle({ lineId: ctx.line, handle: ctx.handle, botId: picked.botId, userId: row.userId });
  log(ctx, 'switched', { botId: picked.botId });
  await reply(ctx, IMESSAGE_COPY.switched(gate.botName));
  return true;
}

/** Step 8: download the attachments, up to 4 files and 8 MiB in all. */
async function downloadFiles(
  ctx: Ctx,
): Promise<{ files: Array<{ filename: string; mime: string; bytes: Uint8Array }>; dropped: boolean }> {
  const provider = imessageProvider();
  const files: Array<{ filename: string; mime: string; bytes: Uint8Array }> = [];
  let dropped = false;
  let remaining = IMESSAGE_FILES_MAX_BYTES;
  for (const [i, att] of ctx.message.attachments.entries()) {
    if (!provider || i >= FILES_MAX || remaining <= 0) {
      dropped = true;
      continue;
    }
    try {
      const file = await provider.downloadAttachment(att, remaining);
      remaining -= file.bytes.byteLength;
      files.push(file);
    } catch (err) {
      dropped = true;
      log(ctx, 'attachment dropped', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { files, dropped };
}

export async function handleImessageInbound(message: InboundImessage): Promise<void> {
  // Step 0: only iMessage. An SMS sender number can be spoofed, and the line
  // trusts "this handle is the paired person". No reply: the line never
  // answers a number it cannot authenticate. routes.ts drops these first;
  // this covers jobs queued before that check.
  if (!imessageSenderTrusted(message)) {
    logger.info('[imessage] inbound dropped: not an iMessage', { service: message.service ?? 'unknown' });
    return;
  }
  // Step 1.
  const handle = normalizeImessageHandle(message.from);
  if (!handle) {
    logger.info('[imessage] inbound dropped: sender is no phone number or email');
    return;
  }
  const ctx: Ctx = { message, line: imessageLineId(), handle, replies: 0 };
  let text = message.text.trim();

  // Step 2–3: a pairing code. Only an unknown handle may send a bare code.
  const row = await getBotHandle(ctx.line, handle);
  const code = parsePairingCode(text, { bareAllowed: !row });
  if (code) return pair(ctx, code, row);

  // Step 4: an unknown handle hears it is not connected, once an hour.
  if (!row) {
    const hit = await hitThrottle(ctx.line, handle, 'unknown_reply', UNKNOWN_REPLY_RULE);
    log(ctx, 'unknown handle', { replied: hit.first });
    if (hit.first) await reply(ctx, IMESSAGE_COPY.notConnected);
    return;
  }

  // Step 5: line commands.
  if (await command(ctx, row, text)) return;

  // Step 10: nothing to send.
  if (!text && message.attachments.length === 0) return;

  // Step 6: re-check the pairing's Bot for this text.
  const gate = await imessageBotGate(row.botId, row.userId);
  if (!gate.ok) {
    log(ctx, 'prompt gate refused', { reason: gate.reason });
    if (gate.reason === 'flag_off') return reply(ctx, IMESSAGE_COPY.unavailable);
    await unpair(ctx);
    return reply(ctx, IMESSAGE_COPY.notConnected);
  }

  // Step 7–8.
  const provider = imessageProvider();
  if (provider) void provider.startTyping(handle);
  const { files, dropped } = await downloadFiles(ctx);
  if (dropped) text += IMESSAGE_COPY.attachmentDropped;
  if (!text.trim() && files.length === 0) {
    if (provider) void provider.stopTyping(handle);
    return;
  }

  // Step 9.
  const result = await promptBotChatFromImessage({
    botId: row.botId,
    userId: row.userId,
    lineId: ctx.line,
    providerMessageId: message.providerMessageId,
    text: text.trim(),
    files,
  });
  if (result.ok) {
    await setHandlePending(ctx.line, handle, { key: result.idempotencyKey, sessionId: result.sessionId });
    log(ctx, 'prompted', { botId: row.botId, deduped: result.deduped, files: files.length });
    return;
  }
  if (provider) void provider.stopTyping(handle);
  log(ctx, 'prompt refused', { reason: result.reason });
  if (result.reason === 'forbidden') {
    await unpair(ctx);
    return reply(ctx, IMESSAGE_COPY.notConnected);
  }
  return reply(ctx, result.reason === 'billing' && result.message ? result.message : IMESSAGE_COPY.failed(gate.botName));
}

registerJobHandler(
  IMESSAGE_INBOUND_QUEUE,
  (job) => handleImessageInbound((job.payload as { message: InboundImessage }).message),
  3 * 60_000,
);
