/**
 * Integration test (real local PostgreSQL): the Bots-over-iMessage tables
 * (flag `kortix_bot` plus a configured iMessage provider; iMessage has no flag
 * of its own) and the rules that hold in the database.
 *
 * - A pairing code is single use: two concurrent claims win once; an expired
 *   or used code never claims.
 * - Issuing codes keeps at most 3 live codes per (Bot, person).
 * - A live iMessage identity link never moves to another Kortix user.
 * - The gate refuses a person who lost `use` on a private Bot.
 * - The cleanup sweep deletes only rows 24 h past their use.
 * - Deleting a Bot deletes its handles and codes.
 * - A session token never issues a code, lists numbers or removes one.
 * - With no iMessage provider: the list says `available: false`, pairing and
 *   unpair are `404 imessage_unavailable`, the gate refuses every text.
 * - An SMS is never acted on; a burst of codes gets at most 5 tries; a
 *   retried pairing text pairs once; a link left by a deleted pairing does
 *   not block a new one.
 * - A turn end answers the waiting handle once, a stopped turn sends nothing,
 *   a promoted prompt waits, and a dead-lettered prompt is answered by the sweep.
 *
 * All values are synthetic. Nothing is faked: rows, IAM roles and the flag
 * resolution are real. The provider is the `local` one, set in `config`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  accountMembers,
  accounts,
  botHandleThrottle,
  botHandles,
  botMembers,
  botPairingCodes,
  bots,
  chatUserIdentities,
  jobQueue,
  projectMembers,
  projects,
  sessionLifecycleCommands,
} from '@kortix/db';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { chatUser, linkChatIdentity, lookupChatIdentity } from '../channels/core/identity';
import { sweepBotImessageRows } from '../channels/imessage/cleanup';
import { handleImessageInbound } from '../channels/imessage/inbound';
import { answerStalePendingPrompts, relayImessageTurnAnswer } from '../channels/imessage/outbound';
import type { InboundImessage } from '../channels/imessage/provider';
import { claimPairingCode, getBotHandle, setHandlePending, upsertBotHandle } from '../channels/imessage/store';
import { config } from '../config';
import {
  imessageBotGate,
  issueImessagePairing,
  listImessageHandles,
  removeImessageHandle,
} from '../projects/lib/bots/imessage';
import { BotError, type BotActor } from '../projects/lib/bots/service';
import type { ProjectRow } from '../projects/lib/serializers';
import { hashPairingCode, newPairingCode } from '../shared/imessage-pairing';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';

const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const OWNER = crypto.randomUUID();
const MEMBER = crypto.randomUUID();
const PRIVATE_BOT = crypto.randomUUID();
const DOOMED_BOT = crypto.randomUUID();
const TEAM_BOT = crypto.randomUUID();
const LINE = `line-${crypto.randomUUID()}`;
const HOUR_MS = 60 * 60_000;

const saved = {
  provider: config.IMESSAGE_PROVIDER,
  secret: config.IMESSAGE_WEBHOOK_SECRET,
  lineHandle: config.IMESSAGE_LINE_HANDLE,
  lineId: config.IMESSAGE_LINE_ID,
};

const ownerActor: BotActor = { userId: OWNER, isAdmin: false, groupIds: [], sessionId: null };
const memberActor: BotActor = { userId: MEMBER, isAdmin: false, groupIds: [], sessionId: null };

/** An inbound text on the line, as a provider adapter parses it. */
function inbound(from: string, text: string, service: InboundImessage['service'] = 'imessage'): InboundImessage {
  return { providerMessageId: crypto.randomUUID(), from, to: '+15550100000', text, attachments: [], sentAtMs: Date.now(), service };
}

/** The texts queued to `handle` on the line, in job-key order. */
async function sentTo(handle: string): Promise<string[]> {
  const rows = await db
    .select({ key: jobQueue.jobKey, payload: jobQueue.payload })
    .from(jobQueue)
    .where(and(eq(jobQueue.queue, 'imessage.outbound'), sql`${jobQueue.payload}->>'to' = ${handle}`))
    .orderBy(jobQueue.jobKey);
  return rows.map((row) => String((row.payload as { text?: unknown }).text));
}

async function throttleCount(handle: string): Promise<number | null> {
  const [row] = await db
    .select({ count: botHandleThrottle.count })
    .from(botHandleThrottle)
    .where(and(eq(botHandleThrottle.lineId, LINE), eq(botHandleThrottle.handle, handle), eq(botHandleThrottle.kind, 'pair_fail')));
  return row?.count ?? null;
}

/** A prompt row of the Bot chat in `status`, keyed `key`. */
async function promptRow(key: string, status: 'queued' | 'running' | 'succeeded' | 'failed' | 'dead_lettered'): Promise<void> {
  await db.insert(sessionLifecycleCommands).values({
    commandType: 'continue_session',
    source: 'imessage',
    projectId: PROJECT,
    accountId: ACCOUNT,
    idempotencyKey: key,
    status,
  });
}

async function projectRow(): Promise<ProjectRow> {
  const [row] = await db.select().from(projects).where(eq(projects.projectId, PROJECT));
  return row as unknown as ProjectRow;
}

/** A code row for `(bot, OWNER)`; returns the plain code. */
async function insertCode(botId: string, expiresAt: Date, usedAt: Date | null = null): Promise<string> {
  const code = crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
  await db.insert(botPairingCodes).values({ codeHash: hashPairingCode(code), botId, userId: OWNER, expiresAt, usedAt });
  return code;
}

async function codeExists(code: string): Promise<boolean> {
  const rows = await db.select({ h: botPairingCodes.codeHash }).from(botPairingCodes).where(eq(botPairingCodes.codeHash, hashPairingCode(code)));
  return rows.length === 1;
}

beforeAll(async () => {
  // The `local` provider makes iMessage available outside prod; `kortix_bot` is the only flag.
  config.IMESSAGE_PROVIDER = 'local';
  config.IMESSAGE_WEBHOOK_SECRET = 'whsec-integration-test';
  config.IMESSAGE_LINE_HANDLE = '+15550100000';
  config.IMESSAGE_LINE_ID = LINE;

  for (const id of [OWNER, MEMBER]) {
    await db.execute(sql`
      insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
      values (${id}::uuid, ${`${id.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  }
  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'bot-imessage' });
  await db.insert(projects).values({
    projectId: PROJECT,
    accountId: ACCOUNT,
    name: 'Bots over iMessage',
    repoUrl: 'https://example.test/s.git',
    metadata: { experimental: { kortix_bot: true }, default_agent: 'kortix' },
  });
  await insertIntoView(db, accountMembers, [
    { userId: OWNER, accountId: ACCOUNT, accountRole: 'owner' as const, isSuperAdmin: false },
    { userId: MEMBER, accountId: ACCOUNT, accountRole: 'member' as const, isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [{ accountId: ACCOUNT, projectId: PROJECT, userId: MEMBER, projectRole: 'member' }]);
  await db.insert(bots).values([
    { botId: PRIVATE_BOT, projectId: PROJECT, name: 'Ops', ownerUserId: OWNER, visibility: 'private' },
    { botId: DOOMED_BOT, projectId: PROJECT, name: 'Doomed', ownerUserId: OWNER, visibility: 'private' },
    { botId: TEAM_BOT, projectId: PROJECT, name: 'Team', ownerUserId: MEMBER, visibility: 'private' },
  ]);
  await db.insert(botMembers).values({ botId: PRIVATE_BOT, principalType: 'member', principalId: MEMBER, addedByUserId: OWNER });
});

afterAll(async () => {
  config.IMESSAGE_PROVIDER = saved.provider;
  config.IMESSAGE_WEBHOOK_SECRET = saved.secret;
  config.IMESSAGE_LINE_HANDLE = saved.lineHandle;
  config.IMESSAGE_LINE_ID = saved.lineId;
  await db.delete(chatUserIdentities).where(eq(chatUserIdentities.platformTeamId, LINE));
  await db.delete(botHandleThrottle).where(eq(botHandleThrottle.lineId, LINE));
  await db.delete(jobQueue).where(eq(jobQueue.queue, 'imessage.outbound'));
  await db.delete(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, PROJECT));
  // Cascades to bots, bot_members, bot_handles and bot_pairing_codes.
  await db.delete(projects).where(eq(projects.projectId, PROJECT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
  await db.execute(sql`delete from auth.users where id in (${OWNER}::uuid, ${MEMBER}::uuid)`);
});

describe('claimPairingCode: a code pairs once', () => {
  test('two concurrent claims of one code: exactly one wins', async () => {
    const code = await insertCode(PRIVATE_BOT, new Date(Date.now() + 15 * 60_000));
    const claims = await Promise.all([claimPairingCode(hashPairingCode(code)), claimPairingCode(hashPairingCode(code))]);
    const won = claims.filter((claim) => claim !== null);
    expect(won).toEqual([{ botId: PRIVATE_BOT, userId: OWNER }]);
  });

  test('an expired code never claims', async () => {
    const code = await insertCode(PRIVATE_BOT, new Date(Date.now() - 60_000));
    expect(await claimPairingCode(hashPairingCode(code))).toBeNull();
  });

  test('a used code claims once, then never again', async () => {
    const code = await insertCode(PRIVATE_BOT, new Date(Date.now() + 15 * 60_000));
    expect(await claimPairingCode(hashPairingCode(code))).toEqual({ botId: PRIVATE_BOT, userId: OWNER });
    expect(await claimPairingCode(hashPairingCode(code))).toBeNull();
    const [row] = await db.select({ usedAt: botPairingCodes.usedAt }).from(botPairingCodes).where(eq(botPairingCodes.codeHash, hashPairingCode(code)));
    expect(row?.usedAt).toBeInstanceOf(Date);
  });
});

describe('issueImessagePairing: at most 3 live codes per (Bot, person)', () => {
  test('a 4th code leaves at most 3 live codes, the newest among them', async () => {
    const issued = [];
    for (let i = 0; i < 4; i++) issued.push(await issueImessagePairing(await projectRow(), ownerActor, DOOMED_BOT));
    const live = await db
      .select({ codeHash: botPairingCodes.codeHash })
      .from(botPairingCodes)
      .where(
        and(
          eq(botPairingCodes.botId, DOOMED_BOT),
          eq(botPairingCodes.userId, OWNER),
          isNull(botPairingCodes.usedAt),
          gt(botPairingCodes.expiresAt, sql`now()`),
        ),
      );
    expect(live.length).toBeGreaterThan(0);
    expect(live.length).toBeLessThanOrEqual(3);
    expect(live.map((row) => row.codeHash)).toContain(hashPairingCode(issued[3]!.code));
    expect(issued[3]!.line_handle).toBe('+15550100000');
  });
});

describe('the iMessage identity link', () => {
  test('a live link to one Kortix user never moves to another', async () => {
    const person = chatUser('imessage', LINE, '+15550100001');
    expect(await linkChatIdentity(person, OWNER)).toEqual({ ok: true });
    expect(await linkChatIdentity(person, MEMBER)).toEqual({ ok: false, reason: 'linked_to_other' });
  });
});

describe('imessageBotGate', () => {
  test('a shared member passes; after the share is removed the private Bot refuses them', async () => {
    const before = await imessageBotGate(PRIVATE_BOT, MEMBER);
    expect(before).toEqual({ ok: true, projectId: PROJECT, accountId: ACCOUNT, botId: PRIVATE_BOT, botName: 'Ops' });

    await db
      .delete(botMembers)
      .where(and(eq(botMembers.botId, PRIVATE_BOT), eq(botMembers.principalType, 'member'), eq(botMembers.principalId, MEMBER)));
    expect(await imessageBotGate(PRIVATE_BOT, MEMBER)).toEqual({ ok: false, reason: 'forbidden' });
    // The owner keeps `use`.
    expect((await imessageBotGate(PRIVATE_BOT, OWNER)).ok).toBe(true);
  });

  test('an unknown Bot is not_found', async () => {
    expect(await imessageBotGate(crypto.randomUUID(), OWNER)).toEqual({ ok: false, reason: 'not_found' });
  });
});

describe('sweepBotImessageRows: deletes only rows 24 h past use', () => {
  test('a code expired 25 h ago goes; one expired 1 h ago stays', async () => {
    const now = new Date();
    const old = await insertCode(PRIVATE_BOT, new Date(now.getTime() - 25 * HOUR_MS));
    const recent = await insertCode(PRIVATE_BOT, new Date(now.getTime() - HOUR_MS));
    const throttle = (handle: string, windowStartedAt: Date, blockedUntil: Date | null) => ({
      platform: 'imessage',
      lineId: LINE,
      handle,
      kind: 'pair_fail',
      windowStartedAt,
      count: 5,
      blockedUntil,
    });
    await db.insert(botHandleThrottle).values([
      throttle('+15550100011', new Date(now.getTime() - 25 * HOUR_MS), null),
      throttle('+15550100012', new Date(now.getTime() - 25 * HOUR_MS), new Date(now.getTime() + HOUR_MS)),
      throttle('+15550100013', new Date(now.getTime() - HOUR_MS), null),
    ]);

    const result = await sweepBotImessageRows(now);
    expect(result.codes).toBeGreaterThanOrEqual(1);
    expect(result.throttles).toBeGreaterThanOrEqual(1);
    expect(await codeExists(old)).toBe(false);
    expect(await codeExists(recent)).toBe(true);
    const left = await db
      .select({ handle: botHandleThrottle.handle })
      .from(botHandleThrottle)
      .where(eq(botHandleThrottle.lineId, LINE));
    expect(left.map((row) => row.handle).sort()).toEqual(['+15550100012', '+15550100013']);
  });
});

describe('deleting a Bot', () => {
  test('deletes its handles and its pairing codes', async () => {
    await upsertBotHandle({ lineId: LINE, handle: '+15550100021', botId: DOOMED_BOT, userId: OWNER });
    await insertCode(DOOMED_BOT, new Date(Date.now() + 15 * 60_000));
    expect(await db.select().from(botHandles).where(eq(botHandles.botId, DOOMED_BOT))).toHaveLength(1);

    await db.delete(bots).where(eq(bots.botId, DOOMED_BOT));
    expect(await db.select().from(botHandles).where(eq(botHandles.botId, DOOMED_BOT))).toHaveLength(0);
    expect(await db.select().from(botPairingCodes).where(eq(botPairingCodes.botId, DOOMED_BOT))).toHaveLength(0);
  });
});

describe('no iMessage provider on the server', () => {
  test('the list says available: false, pairing and unpair are 404 imessage_unavailable, the gate refuses', async () => {
    const project = await projectRow();
    await upsertBotHandle({ lineId: LINE, handle: '+15550100041', botId: PRIVATE_BOT, userId: OWNER });
    expect((await listImessageHandles(project, ownerActor, PRIVATE_BOT)).available).toBe(true);
    const codesBefore = (await db.select().from(botPairingCodes).where(eq(botPairingCodes.botId, PRIVATE_BOT))).length;

    config.IMESSAGE_PROVIDER = '';
    try {
      expect(await listImessageHandles(project, ownerActor, PRIVATE_BOT)).toEqual({ available: false, handles: [] });
      const refusals = await Promise.all([
        issueImessagePairing(project, ownerActor, PRIVATE_BOT).catch((err: unknown) => err),
        removeImessageHandle(project, ownerActor, PRIVATE_BOT, '+15550100041').catch((err: unknown) => err),
      ]);
      for (const err of refusals) {
        expect(err).toBeInstanceOf(BotError);
        expect(err).toMatchObject({ status: 404, code: 'imessage_unavailable' });
      }
      expect(await imessageBotGate(PRIVATE_BOT, OWNER)).toEqual({ ok: false, reason: 'flag_off' });
    } finally {
      config.IMESSAGE_PROVIDER = 'local';
    }

    // Nothing changed while unavailable: no code was issued and the pairing stays.
    expect(await db.select().from(botPairingCodes).where(eq(botPairingCodes.botId, PRIVATE_BOT))).toHaveLength(codesBefore);
    const listed = await listImessageHandles(project, ownerActor, PRIVATE_BOT);
    expect(listed.available).toBe(true);
    expect(listed.handles.map((h) => h.handle)).toContain('+15550100041');
    expect((await imessageBotGate(PRIVATE_BOT, OWNER)).ok).toBe(true);
    await removeImessageHandle(project, ownerActor, PRIVATE_BOT, '+15550100041');
  });

  test('with kortix_bot off the gate refuses every text', async () => {
    await db.update(projects).set({ metadata: { experimental: { kortix_bot: false }, default_agent: 'kortix' } }).where(eq(projects.projectId, PROJECT));
    try {
      expect(await imessageBotGate(PRIVATE_BOT, OWNER)).toEqual({ ok: false, reason: 'flag_off' });
    } finally {
      await db.update(projects).set({ metadata: { experimental: { kortix_bot: true }, default_agent: 'kortix' } }).where(eq(projects.projectId, PROJECT));
    }
    expect((await imessageBotGate(PRIVATE_BOT, OWNER)).ok).toBe(true);
  });
});

describe('a session token never pairs', () => {
  const sessionActor: BotActor = { ...ownerActor, sessionId: 'synthetic-session', sessionBound: true };

  test('issue, list and remove refuse it with 403 bot_forbidden', async () => {
    const project = await projectRow();
    const codesBefore = (await db.select().from(botPairingCodes).where(eq(botPairingCodes.botId, PRIVATE_BOT))).length;
    const refusals = await Promise.all([
      issueImessagePairing(project, sessionActor, PRIVATE_BOT).catch((err: unknown) => err),
      listImessageHandles(project, sessionActor, PRIVATE_BOT).catch((err: unknown) => err),
      removeImessageHandle(project, sessionActor, PRIVATE_BOT, '+15550100031').catch((err: unknown) => err),
    ]);
    for (const err of refusals) {
      expect(err).toBeInstanceOf(BotError);
      expect(err).toMatchObject({ status: 403, code: 'bot_forbidden' });
    }
    expect(await db.select().from(botPairingCodes).where(eq(botPairingCodes.botId, PRIVATE_BOT))).toHaveLength(codesBefore);
  });
});

describe('inbound: only an iMessage is acted on', () => {
  test('an SMS from an unknown number gets no reply and counts nothing; an iMessage does get one', async () => {
    await handleImessageInbound(inbound('+15550100041', 'hello', 'sms'));
    await handleImessageInbound(inbound('+15550100041', 'Connect to Ops: ABCDEF', null));
    expect(await sentTo('+15550100041')).toEqual([]);
    expect(await throttleCount('+15550100041')).toBeNull();

    await handleImessageInbound(inbound('+15550100042', 'hello'));
    expect(await sentTo('+15550100042')).toEqual(["This number isn't connected. Open an agent's settings in Kortix to connect."]);
  });
});

describe('inbound: pairing', () => {
  test('12 concurrent wrong codes from one number: 5 tries, then silence', async () => {
    const handle = '+15550100051';
    await Promise.all(
      Array.from({ length: 12 }, () => handleImessageInbound(inbound(handle, `Connect to Ops: ${newPairingCode()}`))),
    );
    const texts = await sentTo(handle);
    expect(texts.filter((t) => t.startsWith("That code didn't work"))).toHaveLength(4);
    expect(texts.filter((t) => t.startsWith('Too many wrong codes'))).toHaveLength(1);
    expect(texts).toHaveLength(5);
    expect(await throttleCount(handle)).toBe(12);
  });

  test('a retried pairing text pairs once, replies once and counts one try', async () => {
    const handle = '+15550100052';
    const pairing = await issueImessagePairing(await projectRow(), ownerActor, PRIVATE_BOT);
    const message = inbound(handle, `Connect to Ops: ${pairing.code}`);
    await handleImessageInbound(message);
    await handleImessageInbound(message);
    expect(await sentTo(handle)).toEqual([expect.stringMatching(/^Connected\. You're talking to Ops\./)]);
    expect(await getBotHandle(LINE, handle)).toMatchObject({ botId: PRIVATE_BOT, userId: OWNER });
    expect(await throttleCount(handle)).toBe(1);
  });

  test('a live link left by a deleted pairing does not block a new person', async () => {
    const handle = '+15550100053';
    // A link with no pairing row: what a deleted Bot or workspace leaves behind.
    expect(await linkChatIdentity(chatUser('imessage', LINE, handle), OWNER)).toEqual({ ok: true });
    const pairing = await issueImessagePairing(await projectRow(), memberActor, TEAM_BOT);
    await handleImessageInbound(inbound(handle, `Connect to Team: ${pairing.code}`));
    expect(await sentTo(handle)).toEqual([expect.stringMatching(/^Connected\. You're talking to Team\./)]);
    expect(await lookupChatIdentity(chatUser('imessage', LINE, handle))).toMatchObject({ userId: MEMBER });
    expect(await getBotHandle(LINE, handle)).toMatchObject({ botId: TEAM_BOT, userId: MEMBER });
  });
});

describe('answers: turn end and the stale sweep', () => {
  const SESSION = `synthetic-session-${crypto.randomUUID()}`;
  const turnEnd = {
    projectId: PROJECT,
    sessionId: SESSION,
    turnMessageId: null,
    errorMessage: null,
    promotedPromptKey: null,
  };

  async function waiting(handle: string, status: 'queued' | 'succeeded' | 'dead_lettered'): Promise<string> {
    const key = `prompt:${SESSION}:imessage:${crypto.randomUUID()}`;
    await upsertBotHandle({ lineId: LINE, handle, botId: TEAM_BOT, userId: MEMBER });
    await promptRow(key, status);
    await setHandlePending(LINE, handle, { key, sessionId: SESSION });
    return key;
  }

  test('a finished turn is texted once; a replayed turn end sends nothing more', async () => {
    const handle = '+15550100061';
    await waiting(handle, 'succeeded');
    await relayImessageTurnAnswer({ ...turnEnd, status: 'idle', aborted: false, finalText: 'The **report** is ready.' });
    await relayImessageTurnAnswer({ ...turnEnd, status: 'idle', aborted: false, finalText: 'Another turn.' });
    expect(await sentTo(handle)).toEqual(['The report is ready.']);
    expect((await getBotHandle(LINE, handle))?.pendingPromptKey).toBeNull();
  });

  test('a stopped turn sends nothing and clears the wait', async () => {
    const handle = '+15550100062';
    await waiting(handle, 'succeeded');
    await relayImessageTurnAnswer({ ...turnEnd, status: 'error', aborted: true, errorMessage: 'Aborted' });
    expect(await sentTo(handle)).toEqual([]);
    expect((await getBotHandle(LINE, handle))?.pendingPromptKey).toBeNull();
  });

  test("the prompt a turn end promoted waits for its own turn's answer", async () => {
    const handle = '+15550100063';
    const key = await waiting(handle, 'succeeded');
    await relayImessageTurnAnswer({ ...turnEnd, status: 'idle', aborted: false, finalText: 'Not yours.', promotedPromptKey: key });
    expect(await sentTo(handle)).toEqual([]);
    expect((await getBotHandle(LINE, handle))?.pendingPromptKey).toBe(key);
  });

  test('a dead-lettered prompt is answered by the sweep once, after a minute', async () => {
    const handle = '+15550100064';
    await waiting(handle, 'dead_lettered');
    expect(await answerStalePendingPrompts()).toBe(0);
    await db.update(botHandles).set({ pendingSince: new Date(Date.now() - 5 * 60_000) }).where(eq(botHandles.handle, handle));
    expect(await answerStalePendingPrompts()).toBe(1);
    expect(await answerStalePendingPrompts()).toBe(0);
    expect(await sentTo(handle)).toEqual(['Team could not take your message. Open the chat in Kortix.']);
    expect((await getBotHandle(LINE, handle))?.pendingPromptKey).toBeNull();
  });
});
