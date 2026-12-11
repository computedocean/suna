/**
 * Pure rules of Bots v1 (agent-bots/): the slug of a new Bot, the chat note
 * and the pointer note, the access rule, and the pieces of the serializer.
 * The DB rules are in `src/__tests__/integration-agent-bots.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { AGENT_CHAT_NOTE_MAX, BOT_LIMITS } from '@kortix/api-contract';
import { SLUG_RE } from '@kortix/manifest-schema';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN, stampBotSender } from '@kortix/shared';
import { agentBotAccess, botVisible, builtinBotRefusedKey } from './access';
import { applyBotBlock } from './agent-write';
import { POINTER_MAX_RETRIES, agentChatPointerKey, pointerRepairAction } from './chat';
import { agentChatBaseKey, newestFailedAttempt } from './chat-key';
import { config } from '../../../config';
import { agentChatNote, agentChatPointerNote, agentChatVersion } from './chat-note';
import { botVisibilityOf } from './grants';
import { DEFAULT_AGENT_PROFILE, capabilityListToStore } from './profiles';
import { agentChatStamp } from './session-hooks';
import { chatTailOf, chatUnread, visibleMessageText, type ChatLogRow } from './last-message';
import { runTitleFromBrief, serializeAgentChatRun } from './runs';
import { botSlugFor } from './slug';

describe('botSlugFor', () => {
  test('lowercase letters, digits and single dashes, valid for SLUG_RE', () => {
    for (const name of ['Research Bot', '  Ünïcode   Näme!! ', 'a__b..c', 'X'.repeat(300), '!!!']) {
      const slug = botSlugFor(name, new Set());
      expect(slug).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
      expect(SLUG_RE.test(slug)).toBe(true);
      expect(slug.length).toBeLessThanOrEqual(128);
    }
    expect(botSlugFor('Research Bot', new Set())).toBe('research-bot');
    expect(botSlugFor('!!!', new Set())).toBe('bot');
  });

  test('a taken slug gets -2, -3, … the first free one', () => {
    expect(botSlugFor('Research', new Set(['research']))).toBe('research-2');
    expect(botSlugFor('Research', new Set(['research', 'research-2']))).toBe('research-3');
  });

  test('never the platform agent or the default sentinel', () => {
    expect(botSlugFor('My Kortix', new Set())).toBe('my-kortix');
    expect(botSlugFor('mykortix', new Set())).toBe('mykortix-2');
    expect(botSlugFor('default', new Set())).toBe('default-2');
  });

  test('a long name with a suffix stays within 128 characters', () => {
    const name = 'a'.repeat(200);
    const slug = botSlugFor(name, new Set(['a'.repeat(128)]));
    expect(slug.endsWith('-2')).toBe(true);
    expect(slug.length).toBeLessThanOrEqual(128);
  });
});

describe('agentChatNote', () => {
  test('DM style, the agent tool for long work, files, decisions, memory, the earlier log', () => {
    const note = agentChatNote({ name: 'Ledger', driveEnabled: true, driveAvailable: true });
    expect(note.length).toBeLessThanOrEqual(AGENT_CHAT_NOTE_MAX);
    expect(note).toContain('You are Ledger.');
    expect(note).toContain('1-3 short sentences');
    expect(note).toContain('ONE line with the outcome');
    expect(note).toContain('`run_in_background: true`');
    expect(note).toContain('`/drives/agent/Files/`');
    expect(note).toContain('`show`');
    expect(note).toContain('`question` tool');
    expect(note).toContain('one fact per Markdown file in `/drives/agent/Memory/`');
    // The mount plan can still omit the folder: the agent checks it exists before it names it.
    expect(note).toContain('If `/drives/agent` does not exist in this session');
    expect(note).toContain('kortix sessions log <session_id> -n 50 --json');
    expect(note).toContain('Never guess');
  });

  test('a DM: the last message of a turn is posted; earlier posts and the history go through kortix chat', () => {
    const note = agentChatNote({ name: 'Ledger', driveEnabled: true, driveAvailable: true });
    expect(note).toContain('in a direct chat');
    expect(note).toContain('The last message of each of your turns is posted for you');
    expect(note).toContain('`kortix board post "<text>"`, with `--file <path>` for each file');
    expect(note).toContain('A task session you start can post here the same way.');
    expect(note).toContain('do not post it again with `kortix board post`');
    expect(note).toContain('`kortix board history` (`--search <words>`, `--before <seq>`, `--limit <n>`)');
  });

  test('a question shows in this chat and in Needs you, never in a Review inbox', () => {
    const note = agentChatNote({ name: 'Ledger', driveEnabled: false });
    expect(note).toContain('Your question shows in this chat and in the person\'s Needs you list.');
    expect(note).toContain('Never point them to a Review inbox.');
  });

  test('drive off: files stay in /workspace and the note says so; no memory folder', () => {
    const note = agentChatNote({ name: 'Ledger', driveEnabled: false });
    expect(note).toContain('`/workspace/`');
    expect(note).toContain('Drive folder is turned off');
    expect(note).not.toContain('/drives/agent');
  });

  test('switch on but no Drive storage: the folder cannot mount, so the note names /workspace only', () => {
    const note = agentChatNote({ name: 'Ledger', driveEnabled: true, driveAvailable: false });
    expect(note).not.toContain('/drives/agent');
    expect(note).toContain('`/workspace/`');
    expect(note).toContain('no Drive storage');
  });

  test('My Kortix never mounts /drives/agent: its chat note is the drive-off variant, whatever its switch', async () => {
    const settings = config as { PLATINUM_API_KEY?: string };
    const before = settings.PLATINUM_API_KEY;
    settings.PLATINUM_API_KEY = 'test-key';
    try {
      const myKortix = { slug: 'mykortix', name: 'My Kortix', title: null, description: '', color: null, model: null, enabled: true, builtin: true, inlinePrompt: null, promptFile: null };
      const { note } = await agentChatStamp({} as never, null, myKortix, { ...DEFAULT_AGENT_PROFILE, driveEnabled: true });
      expect(note).not.toContain('/drives/agent');
      expect(note).toContain('`/workspace/`');
      const bot = { ...myKortix, slug: 'ledger', name: 'Ledger', builtin: false };
      expect((await agentChatStamp({} as never, null, bot, { ...DEFAULT_AGENT_PROFILE, driveEnabled: true })).note).toContain('`/drives/agent/Files/`');
    } finally {
      settings.PLATINUM_API_KEY = before;
    }
  });

  test('a very long name keeps the note within the limit', () => {
    expect(agentChatNote({ name: 'n'.repeat(10_000), driveEnabled: true }).length).toBeLessThanOrEqual(AGENT_CHAT_NOTE_MAX);
  });
});

describe('pointerRepairAction', () => {
  test('a waiting, running or delivered note is enough', () => {
    for (const status of ['queued', 'running', 'succeeded']) expect(pointerRepairAction(['failed', status], false)).toEqual({ repair: false });
  });
  test('no row: write it, unless the marker says a row was pruned', () => {
    expect(pointerRepairAction([], false)).toEqual({ repair: true, attempt: 0 });
    expect(pointerRepairAction([], true)).toEqual({ repair: false });
  });
  test('every attempt failed for good: the next attempt, up to the retry bound', () => {
    expect(pointerRepairAction(['dead_lettered'], true)).toEqual({ repair: true, attempt: 1 });
    expect(pointerRepairAction(['failed', 'dead_lettered'], true)).toEqual({ repair: true, attempt: 2 });
    expect(pointerRepairAction(Array(POINTER_MAX_RETRIES + 1).fill('failed'), true)).toEqual({ repair: false });
  });
  test('each attempt has its own queue key', () => {
    expect(agentChatPointerKey('s1')).toBe('agent-chat-pointer:s1');
    expect(agentChatPointerKey('s1', 2)).toBe('agent-chat-pointer:s1:retry-2');
  });
});

describe('agentChatVersion', () => {
  const base = { note: 'note', title: 'Ledger', prompt: 'You keep the books.', model: null as string | null };
  test('stable for the same identity, whitespace at the ends ignored', () => {
    expect(agentChatVersion(base)).toBe(agentChatVersion({ ...base, prompt: '  You keep the books.\n' }));
  });
  test('any identity change makes a new version, the model pin included', () => {
    const v = agentChatVersion(base);
    expect(agentChatVersion({ ...base, note: 'other' })).not.toBe(v);
    expect(agentChatVersion({ ...base, title: 'Other' })).not.toBe(v);
    expect(agentChatVersion({ ...base, prompt: 'other' })).not.toBe(v);
    expect(agentChatVersion({ ...base, model: 'anthropic/claude-opus' })).not.toBe(v);
  });
  test('the description is no part of it: editing it never replaces a chat session', async () => {
    const bot = { slug: 'ledger', name: 'Ledger', title: null, description: 'books', color: null, model: null, enabled: true, builtin: false, inlinePrompt: 'p', promptFile: null };
    const before = await agentChatStamp({} as never, null, bot, DEFAULT_AGENT_PROFILE);
    const after = await agentChatStamp({} as never, null, { ...bot, description: 'ledgers and more' }, DEFAULT_AGENT_PROFILE);
    expect(after.version).toBe(before.version);
    expect((await agentChatStamp({} as never, null, { ...bot, model: 'm' }, DEFAULT_AGENT_PROFILE)).version).not.toBe(before.version);
  });
});

describe('capabilityListToStore', () => {
  const vaultOn = { experimental: { agent_vault: true } };
  test('a stored capability whose workspace flag is off is kept; one whose flag is on follows the input', () => {
    expect(capabilityListToStore({}, [], ['vault'])).toEqual(['vault']);
    expect(capabilityListToStore(vaultOn, [], ['vault'])).toEqual([]);
    expect(capabilityListToStore(vaultOn, ['vault'], ['payments'])).toEqual(['vault', 'payments']);
  });
  test('no stored list allows every capability: the first save keeps each one whose workspace flag is off', () => {
    expect(capabilityListToStore({}, [], null)).toEqual(['vault', 'payments', 'browser']);
    expect(capabilityListToStore(vaultOn, [], null)).toEqual(['payments', 'browser']);
    expect(capabilityListToStore(vaultOn, ['vault'], null)).toEqual(['vault', 'payments', 'browser']);
  });
});

describe('agentChatPointerNote', () => {
  test('hidden handoff text: the earlier ids newest first, the log command, no reply', () => {
    const ids = Array.from({ length: 25 }, (_, i) => `ses_${i}`);
    const note = agentChatPointerNote(ids);
    expect(note.startsWith(BOT_HANDOFF_OPEN)).toBe(true);
    expect(note.endsWith(BOT_HANDOFF_CLOSE)).toBe(true);
    expect(note).toContain('- ses_0');
    expect(note).toContain(`- ses_${BOT_LIMITS.previous_sessions_max - 1}`);
    expect(note).not.toContain(`- ses_${BOT_LIMITS.previous_sessions_max}\n`);
    expect(note).toContain('`kortix board history`');
    expect(note).toContain('kortix sessions log ses_0 -n 50 --json');
    expect(note).toContain('Continue as the same agent. Do not reply to this note.');
  });
});

describe('agentBotAccess', () => {
  const person = { userId: 'u1', mayWriteAgents: false, sessionBound: false };
  const facts = { mayRun: true, enabled: true, builtin: false, ownerUserId: null as string | null };

  test('use follows the agent gate and the enabled switch', () => {
    expect(agentBotAccess(facts, person).use).toBe(true);
    expect(agentBotAccess({ ...facts, mayRun: false }, person).use).toBe(false);
    expect(agentBotAccess({ ...facts, enabled: false }, person).use).toBe(false);
  });

  test('configure and share: the Personal owner or an agent writer', () => {
    expect(agentBotAccess(facts, person)).toEqual({ use: true, configure: false, share: false });
    expect(agentBotAccess({ ...facts, ownerUserId: 'u1' }, person)).toEqual({ use: true, configure: true, share: true });
    expect(agentBotAccess({ ...facts, ownerUserId: 'u2' }, person).configure).toBe(false);
    expect(agentBotAccess(facts, { ...person, mayWriteAgents: true }).configure).toBe(true);
  });

  test('a session-bound credential never configures', () => {
    expect(agentBotAccess({ ...facts, ownerUserId: 'u1' }, { ...person, mayWriteAgents: true, sessionBound: true })).toEqual({
      use: true,
      configure: false,
      share: false,
    });
  });

  test('My Kortix: configured only by agent writers, owners never count', () => {
    expect(agentBotAccess({ ...facts, builtin: true, ownerUserId: 'u1' }, person).configure).toBe(false);
    expect(agentBotAccess({ ...facts, builtin: true }, { ...person, mayWriteAgents: true }).configure).toBe(true);
  });

  test('visible when usable or configurable', () => {
    expect(botVisible({ use: false, configure: false, share: false })).toBe(false);
    expect(botVisible({ use: false, configure: true, share: true })).toBe(true);
  });

  test('My Kortix takes only capabilities: it has no Drive folder, so drive_enabled is refused', () => {
    expect(builtinBotRefusedKey({ capabilities: [] })).toBeNull();
    expect(builtinBotRefusedKey({ drive_enabled: false, capabilities: [] })).toBe('drive_enabled');
    expect(builtinBotRefusedKey({ capabilities: [], name: 'x' })).toBe('name');
    expect(builtinBotRefusedKey({ instructions: undefined })).toBeNull();
  });
});

describe('applyBotBlock', () => {
  test('identity keys, primary true, an empty value removes the key', () => {
    const block: Record<string, unknown> = { title: 'Old', model: 'm', tools: '*' };
    expect(applyBotBlock(block, { title: ' New ', description: 'd', prompt: 'p', model: null, color: '#112233' })).toBeNull();
    expect(block).toEqual({ title: 'New', description: 'd', prompt: 'p', color: '#112233', tools: '*', primary: true });
  });

  test('an agent with a prompt file gets its prompt written to that file', () => {
    const block: Record<string, unknown> = { prompt_file: 'agents/ledger.md' };
    expect(applyBotBlock(block, { prompt: 'hello' })).toEqual({ path: 'agents/ledger.md', content: 'hello\n' });
    expect(block.prompt).toBeUndefined();
  });
});

describe('chat key', () => {
  test('base key and the newest failed attempt', () => {
    const base = agentChatBaseKey('c1', 2);
    expect(base).toBe('agent-chat:c1:2');
    expect(newestFailedAttempt(base, [])).toBe(-1);
    expect(newestFailedAttempt(base, [base])).toBe(0);
    expect(newestFailedAttempt(base, [base, `${base}:retry-3`, `${base}:retry-1`, 'agent-chat:c1:20'])).toBe(3);
  });
});

describe('visibility', () => {
  test('workspace only with a workspace principal grant', () => {
    expect(botVisibilityOf(undefined)).toBe('private');
    expect(botVisibilityOf([{ principalType: 'user', principalId: 'u1' }])).toBe('private');
    expect(botVisibilityOf([{ principalType: 'project', principalId: 'p' }])).toBe('workspace');
  });
});

describe('last message', () => {
  const row = (role: string, text: string, at: number, extra: Record<string, unknown> = {}): ChatLogRow => ({
    sessionId: 's',
    role,
    createdAt: new Date(at),
    record: { blocks: [{ type: 'text', text, ...extra }] },
  });

  test('markers stripped, one line; the pointer note is never a message', () => {
    expect(visibleMessageText({ blocks: [{ type: 'text', text: stampBotSender('hi\n there', { id: 'u', name: 'A' }) }] })).toBe('hi there');
    expect(visibleMessageText({ blocks: [{ type: 'text', text: agentChatPointerNote(['s0']) }] })).toBe('');
    expect(visibleMessageText({ blocks: [{ type: 'text', text: 'x', synthetic: true }] })).toBe('');
  });

  test('the newest visible message, cut to the limit; unread after the last read', () => {
    const long = 'w'.repeat(500);
    const tail = chatTailOf([row('user', 'question', 1000), row('assistant', long, 2000), row('assistant', '', 3000)]);
    expect(tail.lastMessage?.from).toBe('bot');
    expect(tail.lastMessage!.text.length).toBe(BOT_LIMITS.last_message_chars);
    expect(tail.lastBotAt?.getTime()).toBe(2000);
    expect(chatUnread(tail, null)).toBe(true);
    expect(chatUnread(tail, new Date(1500))).toBe(true);
    expect(chatUnread(tail, new Date(2000))).toBe(false);
  });

  test('a person-last chat shows the person and is read', () => {
    const tail = chatTailOf([row('assistant', 'done', 1000), row('user', 'thanks', 2000)]);
    expect(tail.lastMessage).toEqual({ text: 'thanks', at: new Date(2000).toISOString(), from: 'person' });
    expect(chatUnread(tail, new Date(1500))).toBe(false);
  });
});

describe('runs', () => {
  test('a title from the first sentence of the brief', () => {
    expect(runTitleFromBrief('Find the Q3 invoices. Then total them.')).toBe('Find the Q3 invoices.');
    expect(runTitleFromBrief('Line one\nline two')).toBe('Line one');
    expect(runTitleFromBrief(null)).toBe('');
    expect(runTitleFromBrief('x'.repeat(400)).length).toBe(200);
  });

  test('a run on the wire: bot_id is the slug, no channel', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const run = serializeAgentChatRun(
      { runId: 'r', chatId: 'c', sessionId: 's', parentSessionId: 'p', trigger: 'child', requestedByUserId: 'u', title: 't', status: 'running', steps: [], createdAt: now, finishedAt: null, report: null, outputs: [], updatedAt: now },
      'ledger',
    );
    expect(run).toEqual({
      run_id: 'r',
      bot_id: 'ledger',
      session_id: 's',
      parent_session_id: 'p',
      trigger: 'child',
      requested_by_user_id: 'u',
      space_id: null,
      title: 't',
      status: 'running',
      created_at: now.toISOString(),
      finished_at: null,
      steps: [],
    });
  });
});
