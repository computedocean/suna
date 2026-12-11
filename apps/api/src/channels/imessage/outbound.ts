/**
 * Texts the line sends, and the Bot answers it relays.
 *
 * Every outbound text is a durable job (`imessage.outbound`): one job per
 * chunk, ordered per handle, retried with backoff on a retryable provider
 * failure. The job key makes a second enqueue of the same answer a no-op.
 *
 * `relayImessageTurnAnswer` runs on every top-level turn end
 * (channels/core/turn-answer.ts). It answers each handle whose pending
 * iMessage prompt went to that session and was delivered. A stopped turn
 * sends nothing. `answerStalePendingPrompts` (job `bot-imessage-cleanup`)
 * answers a pending prompt that failed before any turn ran it.
 */
import { createHash } from 'node:crypto';
import { config, imessageLineId } from '../../config';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { hashHandleForLog } from '../../shared/imessage-pairing';
import { enqueueJob, registerJobHandler, type Job } from '../../shared/job-queue';
import { registerTurnAnswerListener, type TurnAnswer } from '../core/turn-answer';
import { IMESSAGE_COPY } from './copy';
import { imessageProvider } from './provider';
import { imessagePlainText, splitForImessage } from './render';
import {
  botById,
  botForSession,
  clearHandlePending,
  pendingHandlesForSession,
  promptStatusByKey,
  stalePendingHandles,
  type BotHandleRow,
} from './store';

export const IMESSAGE_OUTBOUND_QUEUE = 'imessage.outbound';

/** Job keys are capped well under the column's practical limit. */
const KEY_MAX = 200;

/**
 * Durable send: one job per chunk, ordered per handle. `key` makes a retry of
 * the same answer a no-op. `executor`: a transaction, so the chunks commit
 * together with the state change that sends them, or none does.
 */
export async function enqueueImessageSend(
  to: string,
  chunks: string[],
  key: string,
  executor?: Pick<typeof db, 'insert'>,
): Promise<void> {
  const base = key.slice(0, KEY_MAX);
  const seq = Date.now() * 10;
  for (const [i, text] of chunks.entries()) {
    if (!text) continue;
    await enqueueJob(
      IMESSAGE_OUTBOUND_QUEUE,
      `${base}:${i}`,
      { to, text },
      { maxAttempts: 4, order: { key: `imessage-out:${to}`, seq: seq + i }, executor },
    );
  }
}

/** One outbound text. A retryable failure throws, so the queue backs off and retries. */
export async function sendImessageJob(job: Job): Promise<void> {
  const to = typeof job.payload.to === 'string' ? job.payload.to : '';
  const text = typeof job.payload.text === 'string' ? job.payload.text : '';
  if (!to || !text) return;
  const provider = imessageProvider();
  if (!provider) {
    logger.warn('[imessage] send dropped: line not configured', { to_hash: hashHandleForLog(to) });
    return;
  }
  const result = await provider.sendText(to, text);
  if (result.ok) return;
  if (result.retryable) throw new Error(`imessage send failed: ${result.error}`);
  logger.warn('[imessage] send refused', { to_hash: hashHandleForLog(to), error: result.error });
}

registerJobHandler(IMESSAGE_OUTBOUND_QUEUE, sendImessageJob, 60_000);

/** The Bot page in Kortix, for "the rest is in Kortix". */
function botPageUrl(projectId: string, botId: string): string {
  return `${config.FRONTEND_URL.replace(/\/+$/, '')}/workspaces/${projectId}/bot/${botId}`;
}

/**
 * Clear one handle's pending prompt and queue its answer, in one transaction:
 * either the pending key is cleared AND every chunk is queued, or neither
 * happens and the next try sends the whole answer. The compare-and-clear on
 * `key` makes one caller (one replica, one turn end) the sender.
 */
async function answerPending(row: BotHandleRow, key: string, chunks: string[]): Promise<boolean> {
  const sent = await db.transaction(async (tx) => {
    if (!(await clearHandlePending(row.lineId, row.handle, key, tx))) return false;
    if (chunks.length > 0) {
      await enqueueImessageSend(
        row.handle,
        chunks,
        // One answer per pending prompt and handle: a replayed turn end is a no-op.
        `answer:${createHash('sha256').update(key).digest('hex')}:${hashHandleForLog(row.handle)}`,
        tx,
      );
    }
    return true;
  });
  if (sent) void imessageProvider()?.stopTyping(row.handle);
  return sent;
}

/** The chunks for one waiting handle, or null when this turn end does not answer it. */
async function answerFor(
  answer: TurnAnswer,
  row: BotHandleRow,
  key: string,
  bot: { botId: string; name: string; projectId: string } | null,
): Promise<string[] | null> {
  // The prompt this turn end promoted has not run: its own turn end answers it.
  if (answer.promotedPromptKey !== null && key === answer.promotedPromptKey) return null;
  const status = await promptStatusByKey(key);
  // Not delivered yet: a later turn end of this session answers it.
  if (status === 'queued' || status === 'running') return null;
  const named = bot ?? (await botById(row.botId).then((b) => (b ? { ...b, botId: row.botId } : null)));
  const botName = named?.name ?? 'The agent';
  // Failed, dead-lettered, or gone: the prompt never reached the Bot.
  if (status !== 'succeeded') return [IMESSAGE_COPY.failed(botName)];
  // A person stopped the turn: nothing to relay, and nothing failed.
  if (answer.aborted) return [];
  if (answer.status === 'error') return [IMESSAGE_COPY.turnError(botName)];
  const text = answer.finalText ? imessagePlainText(answer.finalText) : '';
  if (!text) return [];
  const projectId = named?.projectId ?? answer.projectId;
  const moreUrl = projectId ? botPageUrl(projectId, named?.botId ?? row.botId) : config.FRONTEND_URL;
  return splitForImessage(text, { moreUrl });
}

/**
 * Relay a finished turn of a Bot chat to every handle that waits on it. One
 * handle's failure is logged and does not skip the others; its pending key
 * stays, so a later turn end or the stale sweep answers it.
 */
export async function relayImessageTurnAnswer(answer: TurnAnswer): Promise<void> {
  const rows = await pendingHandlesForSession(answer.sessionId);
  if (rows.length === 0) return;
  const line = imessageLineId();
  const bot = await botForSession(answer.sessionId);

  for (const row of rows) {
    const key = row.pendingPromptKey;
    if (!key || row.lineId !== line) continue;
    try {
      const chunks = await answerFor(answer, row, key, bot);
      if (chunks === null) continue;
      if (!(await answerPending(row, key, chunks))) continue;
      logger.info('[imessage] answer queued', {
        to_hash: hashHandleForLog(row.handle),
        sessionId: answer.sessionId,
        chunks: chunks.length,
        aborted: answer.aborted,
      });
    } catch (err) {
      logger.warn('[imessage] answer not queued', {
        to_hash: hashHandleForLog(row.handle),
        sessionId: answer.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

registerTurnAnswerListener(relayImessageTurnAnswer);

/** A pending prompt this old whose lifecycle row failed is answered by the sweep. */
export const STALE_PENDING_MIN_AGE_MS = 60_000;
const STALE_PENDING_BATCH = 100;

/**
 * Answer every handle whose pending prompt failed, was dead-lettered or is
 * gone: no turn starts for it, so no turn end ever answers it. Sends
 * "could not take your message" once per prompt. Returns how many it answered.
 */
export async function answerStalePendingPrompts(): Promise<number> {
  const rows = await stalePendingHandles(STALE_PENDING_MIN_AGE_MS, STALE_PENDING_BATCH);
  let answered = 0;
  for (const row of rows) {
    const key = row.pendingPromptKey;
    if (!key) continue;
    try {
      const botName = (await botById(row.botId))?.name ?? 'The agent';
      if (await answerPending(row, key, [IMESSAGE_COPY.failed(botName)])) answered += 1;
    } catch (err) {
      logger.warn('[imessage] stale prompt not answered', {
        to_hash: hashHandleForLog(row.handle),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return answered;
}
