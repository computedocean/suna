import type { Bot, BotRun } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import {
  botIdForAgentChat,
  botRowSignal,
  chatSidebarLayout,
  tasksNavCount,
  botRowPreview,
  botsInTab,
  botsTabOf,
  elapsedMinutes,
  groupRunsByBot,
  groupRunsOfBots,
  needsYouPath,
  ownBotCount,
  runProgress,
  runsOfBot,
  sidebarBotRows,
  sidebarListsBots,
} from './bot-nav-model';

const bot = (bot_id: string, extra: Partial<Bot> = {}) =>
  ({ bot_id, name: bot_id, description: '', open_inbox_count: 0, ...extra }) as Bot;

const run = (session: string, extra: Partial<BotRun> = {}): BotRun => ({
  run_id: `run-${session}`,
  bot_id: 'helper',
  session_id: session,
  parent_session_id: 'chat',
  trigger: 'child',
  requested_by_user_id: null,
  space_id: null,
  title: `Task ${session}`,
  status: 'done',
  created_at: '2026-12-09T10:00:00.000Z',
  finished_at: null,
  steps: [],
  ...extra,
});

describe('All bots tabs', () => {
  test('My Kortix and Personal Bots are Personal; the rest are Team', () => {
    expect(botsTabOf(bot('mykortix'))).toBe('personal');
    expect(botsTabOf(bot('kortix-own', { builtin: true }))).toBe('personal');
    expect(botsTabOf(bot('notes', { personal: true }))).toBe('personal');
    expect(botsTabOf(bot('support', { personal: false }))).toBe('team');
    expect(botsTabOf(bot('legacy'))).toBe('team');
  });

  test('a Personal Bot shared with the workspace is Team; My Kortix stays Personal', () => {
    expect(botsTabOf(bot('notes', { personal: true, visibility: 'workspace' }))).toBe('team');
    expect(botsTabOf(bot('notes', { personal: true, visibility: 'private' }))).toBe('personal');
    expect(botsTabOf(bot('mykortix', { builtin: true, visibility: 'workspace' }))).toBe('personal');
    expect(botsTabOf(bot('support', { visibility: 'workspace' }))).toBe('team');
  });

  test('a tab keeps the API order', () => {
    const list = [bot('mykortix', { builtin: true }), bot('support'), bot('notes', { personal: true })];
    expect(botsInTab(list, 'personal').map((b) => b.bot_id)).toEqual(['mykortix', 'notes']);
    expect(botsInTab(list, 'team').map((b) => b.bot_id)).toEqual(['support']);
  });
});

describe('Bot row', () => {
  const you = (text: string) => `You: ${text}`;

  test('the last message, prefixed when the caller wrote it', () => {
    expect(botRowPreview(bot('a', { last_message: { text: 'Done', at: 'x', from: 'bot' } }), you)).toBe('Done');
    expect(botRowPreview(bot('a', { last_message: { text: 'Hi', at: 'x', from: 'person' } }), you)).toBe('You: Hi');
  });

  test('the description when there is no message; null when there is neither', () => {
    expect(botRowPreview(bot('a', { description: ' Writes notes ', last_message: null }), you)).toBe('Writes notes');
    expect(botRowPreview(bot('a'), you)).toBeNull();
  });
});

describe('Needs you', () => {
  test('the path goes under the workspace base, and nothing leaves the app', () => {
    const base = '/workspaces/ws_1';
    expect(needsYouPath(base, '/review?item=r1')).toBe('/workspaces/ws_1/review?item=r1');
    expect(needsYouPath(base, '/workspaces/ws_1/sessions/s')).toBe('/workspaces/ws_1/sessions/s');
    expect(needsYouPath(base, 'https://example.com')).toBeNull();
    expect(needsYouPath(base, '//example.com/x')).toBeNull();
  });
});

describe('Bots column host', () => {
  test('the plain sidebar and the icon rail list the Bots; the agent rail and a phone do not', () => {
    expect(sidebarListsBots({ sidebarRail: true, agentRail: false, mobile: false })).toBe(true);
    expect(sidebarListsBots({ sidebarRail: false, agentRail: false, mobile: false })).toBe(true);
    expect(sidebarListsBots({ sidebarRail: true, agentRail: true, mobile: false })).toBe(false);
    expect(sidebarListsBots({ sidebarRail: false, agentRail: true, mobile: false })).toBe(false);
    expect(sidebarListsBots({ sidebarRail: true, agentRail: false, mobile: true })).toBe(false);
    expect(sidebarListsBots({ sidebarRail: false, agentRail: false, mobile: true })).toBe(false);
  });
});

describe('sidebarBotRows', () => {
  const list = ['a', 'b', 'c', 'd', 'e'].map((id) => bot(id));
  test('lists every Bot up to the limit', () => {
    expect(sidebarBotRows(list, null, 5)).toEqual({ rows: list, more: 0 });
  });
  test('past the limit keeps the first ones and counts the rest', () => {
    const out = sidebarBotRows(list, 'b', 3);
    expect(out.rows.map((b) => b.bot_id)).toEqual(['a', 'b', 'c']);
    expect(out.more).toBe(2);
  });
  test('an open Bot past the limit takes the last place', () => {
    expect(sidebarBotRows(list, 'e', 3).rows.map((b) => b.bot_id)).toEqual(['a', 'b', 'e']);
  });
  test('an unknown open Bot changes nothing', () => {
    expect(sidebarBotRows(list, 'zz', 2).rows.map((b) => b.bot_id)).toEqual(['a', 'b']);
  });
});

describe('Sessions', () => {
  test('groups by Bot: running first, then newest; the Bot that moved last on top', () => {
    const groups = groupRunsByBot([
      run('a1', { bot_id: 'a', created_at: '2026-12-09T09:00:00Z' }),
      run('b1', { bot_id: 'b', created_at: '2026-12-09T11:00:00Z' }),
      run('a2', { bot_id: 'a', created_at: '2026-12-09T10:00:00Z' }),
      run('a3', { bot_id: 'a', created_at: '2026-12-09T08:00:00Z', status: 'running' }),
    ]);
    expect(groups.map((g) => [g.botId, g.runs.map((r) => r.session_id)])).toEqual([
      ['b', ['b1']],
      ['a', ['a3', 'a2', 'a1']],
    ]);
    expect(runsOfBot(undefined, 'a')).toEqual([]);
  });

  test('a group whose Bot is not in the list is left out', () => {
    const runs = [run('a1', { bot_id: 'a' }), run('x1', { bot_id: 'disabled-agent' })];
    expect(groupRunsOfBots(runs, [bot('a')]).map((g) => g.botId)).toEqual(['a']);
  });

  test('progress counts completed steps; a finished task counts all; no plan is null', () => {
    const steps = [
      { title: 'One', status: 'completed' as const },
      { title: 'Two', status: 'in_progress' as const },
      { title: 'Three', status: 'pending' as const },
    ];
    expect(runProgress(run('x', { status: 'running', steps }))).toEqual({ done: 1, total: 3 });
    expect(runProgress(run('x', { status: 'done', steps }))).toEqual({ done: 3, total: 3 });
    expect(runProgress(run('x'))).toBeNull();
  });

  test('elapsed minutes floor and never go negative', () => {
    const now = Date.parse('2026-12-09T10:03:59Z');
    expect(elapsedMinutes('2026-12-09T10:00:00Z', now)).toBe(3);
    expect(elapsedMinutes('2026-12-09T11:00:00Z', now)).toBe(0);
    expect(elapsedMinutes('not a date', now)).toBe(0);
  });
});

describe('ownBotCount', () => {
  test('a Personal Bot shared with the workspace still counts, so the first-Bot shortcuts stay away', () => {
    const shared = bot('notes', { personal: true, visibility: 'workspace' });
    expect(botsInTab([bot('mykortix'), shared], 'personal').length).toBe(1);
    expect(ownBotCount([bot('mykortix'), shared], 'user-1')).toBe(1);
  });

  test('a Bot the viewer owns counts in either tab; My Kortix and other people\'s Bots never do', () => {
    const bots = [
      bot('mykortix', { owner_user_id: 'user-1' }),
      bot('support', { owner_user_id: 'user-1', visibility: 'workspace' }),
      bot('sales', { owner_user_id: 'user-2', visibility: 'workspace' }),
    ];
    expect(ownBotCount(bots, 'user-1')).toBe(1);
    expect(ownBotCount(bots, 'user-2')).toBe(1);
    expect(ownBotCount(bots, undefined)).toBe(0);
  });
});

describe('sidebar layout by kortix_bot', () => {
  test('chat layout: only with chat on and kortix_bot off', () => {
    expect(chatSidebarLayout({ chat: true, kortixBot: false })).toBe(true);
    expect(chatSidebarLayout({ chat: true, kortixBot: true })).toBe(false);
    expect(chatSidebarLayout({ chat: false, kortixBot: false })).toBe(false);
    expect(chatSidebarLayout({ chat: false, kortixBot: true })).toBe(false);
  });
});

describe('tasksNavCount', () => {
  test('needs you plus ready for review; working and scheduled do not count', () => {
    expect(tasksNavCount({ needs_you: 2, ready: 3 })).toBe(5);
    expect(tasksNavCount({ needs_you: 0, ready: 0, working: 4, scheduled: 1 } as never)).toBe(0);
  });

  test('no answer yet is 0', () => {
    expect(tasksNavCount(undefined)).toBe(0);
    expect(tasksNavCount(null)).toBe(0);
  });
});

describe('botRowSignal', () => {
  test('unread wins over working; a needs-you count is never a signal', () => {
    expect(botRowSignal(bot('a', { unread: true, working_count: 2, needs_you_count: 4 } as Partial<Bot>))).toBe('unread');
    expect(botRowSignal(bot('a', { working_count: 1, needs_you_count: 4 } as Partial<Bot>))).toBe('working');
    expect(botRowSignal(bot('a', { status: 'working' } as Partial<Bot>))).toBe('working');
    expect(botRowSignal(bot('a', { needs_you_count: 4, open_inbox_count: 3 } as Partial<Bot>))).toBeNull();
  });

  test('an archived Bot shows nothing', () => {
    expect(botRowSignal(bot('a', { unread: true, archived_at: '2026-12-01T00:00:00.000Z' } as Partial<Bot>))).toBeNull();
  });
});

describe('botIdForAgentChat', () => {
  test('/chat opens My Kortix; the legacy name maps to the current one', () => {
    expect(botIdForAgentChat()).toBe('mykortix');
    expect(botIdForAgentChat(null)).toBe('mykortix');
    expect(botIdForAgentChat('meta')).toBe('mykortix');
  });

  test('/dm/<agent> opens that agent\'s Bot; a blank name opens nothing', () => {
    expect(botIdForAgentChat('ledger')).toBe('ledger');
    expect(botIdForAgentChat('  ')).toBeNull();
  });
});
