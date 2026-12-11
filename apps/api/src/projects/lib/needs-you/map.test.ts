import { describe, expect, test } from 'bun:test';
import { NEEDS_YOU_LIMITS, NeedsYouResponseSchema } from '@kortix/api-contract';
import { askListable, inboxItem, openAskItem } from './items';
import { type SourceItem, assembleNeedsYou, isMobileClient, isTimeZone, isoOf, itemDetail, itemTitle, plainText, sessionIdsOf, startOfDay, withoutTaskItems } from './map';

const QID = '11111111-1111-4111-8111-111111111111';
const CALL = '22222222-2222-4222-8222-222222222222';
const CR = '33333333-3333-4333-8333-333333333333';
const NATIVE = '44444444-4444-4444-8444-444444444444';

function item(id: string, over: Partial<SourceItem> = {}): SourceItem {
  return { id, kind: 'question', title: id, detail: null, session_id: null, created_at: '2026-12-09T10:00:00.000Z', resolved_at: null, href: '/sessions/x', ...over };
}

describe('text limits', () => {
  test('folds whitespace and cuts at the limit with an ellipsis', () => {
    expect(plainText('  a \n\n b\tc ', 10)).toBe('a b c');
    expect(plainText('abcdefghij', 10)).toBe('abcdefghij');
    expect(plainText('abcdefghijk', 10)).toBe('abcdefghi…');
    expect(plainText('   ', 10)).toBeNull();
    expect(plainText(42, 10)).toBeNull();
  });

  test('title and detail keep the contract limits', () => {
    expect([...itemTitle('x'.repeat(500), 'f')].length).toBe(NEEDS_YOU_LIMITS.title_chars);
    expect([...(itemDetail('y'.repeat(900)) ?? '')].length).toBe(NEEDS_YOU_LIMITS.detail_chars);
    expect(itemTitle('', 'Fallback')).toBe('Fallback');
  });

  test('counts characters, not UTF-16 units', () => {
    expect(plainText('😀'.repeat(5), 3)).toBe('😀😀…');
  });
});

describe('startOfDay', () => {
  const now = new Date('2026-12-09T03:30:00.000Z');
  test('UTC by default', () => {
    expect(startOfDay(now, null).toISOString()).toBe('2026-12-09T00:00:00.000Z');
  });
  test('a zone behind UTC is still on the previous day', () => {
    expect(startOfDay(now, 'America/New_York').toISOString()).toBe('2026-12-08T05:00:00.000Z');
  });
  test('a zone ahead of UTC with a half-hour offset', () => {
    expect(startOfDay(now, 'Asia/Kolkata').toISOString()).toBe('2026-12-08T18:30:00.000Z');
  });
  test('a day that starts in winter time and is read in summer time (Berlin, last Sunday of March)', () => {
    expect(startOfDay(new Date('2026-03-29T12:00:00.000Z'), 'Europe/Berlin').toISOString()).toBe('2026-03-28T23:00:00.000Z');
  });
  test('validates zones', () => {
    expect(isTimeZone('Europe/Berlin')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('isoOf', () => {
  test('reads Postgres text timestamps and Dates', () => {
    expect(isoOf('2026-12-09 10:00:00.123456+00')).toBe('2026-12-09T10:00:00.123Z');
    expect(isoOf(new Date('2026-12-09T10:00:00Z'))).toBe('2026-12-09T10:00:00.000Z');
  });
});

describe('items', () => {
  test('a question ask links to the session a person opens', () => {
    const out = openAskItem({
      id: `question:${QID}`,
      kind: 'question',
      session_id: 'worker',
      surface_session_id: 'root',
      agent_name: null,
      request_id: 'que_1',
      title: 'Which branch?',
      asked_at: '2026-12-09 10:00:00+00',
      expires_at: null,
      question: { questions: [] },
    });
    expect(out).toEqual({ id: `ask:question:${QID}`, kind: 'question', title: 'Which branch?', detail: null, session_id: 'worker', created_at: '2026-12-09T10:00:00.000Z', resolved_at: null, href: '/sessions/root', answer_session_id: 'root' });
  });

  test('a connector approval ask takes the Review id of the same call', () => {
    const out = openAskItem({
      id: `approval:${CALL}`,
      kind: 'approval',
      session_id: 's',
      surface_session_id: 's',
      agent_name: null,
      request_id: CALL,
      title: 'gmail.send',
      asked_at: '2026-12-09T10:00:00.000Z',
      expires_at: null,
      approval: { action: 'gmail.send' },
    });
    expect(out.id).toBe(`call:${CALL}`);
    expect(out.kind).toBe('approval');
    expect(out.href).toBe(`/review?id=call%3A${CALL}`);
    expect(out.answer_session_id).toBeUndefined();
  });

  test('a connector approval links to the session that made the call when the caller may not read Review', () => {
    const out = openAskItem(
      {
        id: `approval:${CALL}`,
        kind: 'approval',
        session_id: 'worker',
        surface_session_id: 'root',
        agent_name: null,
        request_id: CALL,
        title: 'gmail.send',
        asked_at: '2026-12-09T10:00:00.000Z',
        expires_at: null,
        approval: { action: 'gmail.send' },
      },
      false,
    );
    expect(out.href).toBe('/sessions/worker');
    expect(out.answer_session_id).toBe('worker');
  });

  test('a child task\'s connector approval is listed only where its call can be decided, never on its surface', () => {
    const child = { kind: 'approval', session_id: 'worker', surface_session_id: 'root' };
    const decidedOn: string[] = [];
    const mayDecide = (pair: { session_id: string; surface_session_id: string }) => {
      decidedOn.push(pair.session_id, pair.surface_session_id);
      return pair.session_id === 'root';
    };
    // The caller launched the surface (the DM), not the task: the resolve route refuses it, so it is not listed.
    expect(askListable(child, { openable: new Set(['root', 'worker']), reviewVisible: new Set<string>(), mayDecide })).toBe(false);
    expect(decidedOn).toEqual(['worker', 'worker']);
    // The caller decides on the task but opens only the surface and reads no Review: no control to reach.
    expect(askListable(child, { openable: new Set(['root']), reviewVisible: new Set<string>(), mayDecide: () => true })).toBe(false);
    expect(askListable(child, { openable: new Set(['root']), reviewVisible: new Set(['worker']), mayDecide: () => true })).toBe(true);
    // Review read alone does not list it: the Review row filter must admit the task's session.
    expect(askListable(child, { openable: new Set(['root']), reviewVisible: new Set(['root']), mayDecide: () => true })).toBe(false);
    expect(askListable(child, { openable: new Set(['worker']), reviewVisible: new Set<string>(), mayDecide: () => true })).toBe(true);
    // A question still answers on its surface.
    expect(askListable({ ...child, kind: 'question' }, { openable: new Set(['root']), reviewVisible: new Set<string>(), mayDecide: (pair) => pair.surface_session_id === 'root' })).toBe(true);
  });

  test('a permission ask lists its paths when it names more than one', () => {
    const out = openAskItem({
      id: `permission:${QID}`,
      kind: 'permission',
      session_id: 's',
      surface_session_id: 's',
      agent_name: null,
      request_id: 'per_1',
      title: 'bash: rm a',
      asked_at: '2026-12-09T10:00:00.000Z',
      expires_at: null,
      permission: { tool: 'bash', permission: 'bash', patterns: ['rm a', 'rm b'], args: null },
    });
    expect(out.detail).toBe('rm a, rm b');
  });

  test('Review items keep their store prefix and link to the Review page', () => {
    const base = { title: 'T', summary: 'S', detail: { description: 'D' }, origin_session_id: 's', created_at: '2026-12-09T10:00:00.000Z', acted_at: '2026-12-09T11:00:00.000Z' };
    expect(inboxItem({ ...base, review_item_id: NATIVE, kind: 'output' }, false)).toMatchObject({ id: `review:${NATIVE}`, kind: 'review', detail: 'S', resolved_at: null, href: `/review?id=${NATIVE}` });
    expect(inboxItem({ ...base, review_item_id: `cr:${CR}`, kind: 'change' }, true)).toMatchObject({ id: `cr:${CR}`, kind: 'change_request', detail: 'D', resolved_at: '2026-12-09T11:00:00.000Z' });
    expect(inboxItem({ ...base, review_item_id: `call:${CALL}`, kind: 'approval' }, false)).toMatchObject({ id: `call:${CALL}`, kind: 'approval' });
  });
});

describe('assembleNeedsYou', () => {
  const attribution = new Map([
    ['s1', { agentName: 'viewer', botId: 'support' }],
    ['s2', { agentName: 'research', botId: 'research' }],
  ]);

  test('attributes, dedupes by id, sorts newest first and counts per Bot', () => {
    const out = assembleNeedsYou({
      open: [
        item('a', { session_id: 's1', created_at: '2026-12-09T09:00:00.000Z' }),
        item('b', { session_id: 's2', created_at: '2026-12-09T11:00:00.000Z' }),
        item(`call:${CALL}`, { kind: 'approval', session_id: 's1', created_at: '2026-12-09T10:00:00.000Z' }),
        item(`call:${CALL}`, { kind: 'approval', session_id: 's1', created_at: '2026-12-09T10:00:00.000Z', title: 'dup' }),
        item('c', { created_at: '2026-12-09T08:00:00.000Z' }),
      ],
      resolved: [
        item('r1', { session_id: 's1', resolved_at: '2026-12-09T01:00:00.000Z' }),
        item('r2', { session_id: 's2', resolved_at: '2026-12-09T02:00:00.000Z' }),
      ],
      attribution,
      bot: null,
    });
    expect(NeedsYouResponseSchema.parse(out)).toEqual(out);
    expect(out.items.map((i) => i.id)).toEqual(['b', `call:${CALL}`, 'a', 'c']);
    expect(out.items.find((i) => i.id === `call:${CALL}`)?.title).toBe(`call:${CALL}`);
    expect(out.items[0]).toMatchObject({ agent_name: 'research', bot_id: 'research' });
    expect(out.items[3]).toMatchObject({ agent_name: null, bot_id: null });
    expect(out.resolved_today.map((i) => i.id)).toEqual(['r2', 'r1']);
    expect(out.by_bot).toEqual({ support: 2, research: 1 });
  });

  test('?bot keeps one Bot in items and resolved_today, by_bot still counts every Bot', () => {
    const out = assembleNeedsYou({
      open: [item('a', { session_id: 's1' }), item('b', { session_id: 's2' })],
      resolved: [item('r1', { session_id: 's1', resolved_at: '2026-12-09T01:00:00.000Z' }), item('r2', { session_id: 's2', resolved_at: '2026-12-09T02:00:00.000Z' })],
      attribution,
      bot: 'support',
    });
    expect(out.items.map((i) => i.id)).toEqual(['a']);
    expect(out.resolved_today.map((i) => i.id)).toEqual(['r1']);
    expect(out.by_bot).toEqual({ support: 1, research: 1 });
  });

  test("an ask the caller's current DM answers links to the Bot; every other item keeps its link", () => {
    const chat = new Map([
      ['dm', { agentName: 'support', botId: 'support', chatBot: 'support', chatSession: 'dm' }],
      ['task', { agentName: 'viewer', botId: 'support', chatBot: 'support', chatSession: 'dm' }],
      ['old', { agentName: 'support', botId: 'support', chatBot: 'support' }],
      ['plain', { agentName: 'support', botId: 'support' }],
    ]);
    const out = assembleNeedsYou({
      open: [
        item('ask:question:q1', { session_id: 'dm', href: '/sessions/dm', answer_session_id: 'dm' }),
        item('ask:question:q2', { session_id: 'task', href: '/sessions/dm', answer_session_id: 'dm' }),
        item('ask:question:q3', { session_id: 'task', href: '/sessions/task', answer_session_id: 'task' }),
        item('ask:question:q4', { session_id: 'old', href: '/sessions/old', answer_session_id: 'old' }),
        item(`call:${CALL}`, { kind: 'approval', session_id: 'task', href: `/review?id=call%3A${CALL}` }),
        item('call:c2', { kind: 'approval', session_id: 'task', href: '/sessions/task', answer_session_id: 'task' }),
        item('call:c3', { kind: 'approval', session_id: 'dm', href: '/sessions/dm', answer_session_id: 'dm' }),
        item('ask:permission:p1', { session_id: 'plain', href: '/sessions/plain', answer_session_id: 'plain' }),
        item(`review:${NATIVE}`, { kind: 'review', session_id: 'dm', href: `/review?id=${NATIVE}` }),
        item('goal:g1', { kind: 'goal', session_id: 'task', href: '/goals/g1' }),
      ],
      resolved: [item('ask:question:q0', { session_id: 'task', href: '/sessions/dm', answer_session_id: 'dm', resolved_at: '2026-12-09T01:00:00.000Z' })],
      attribution: chat,
      bot: null,
    });
    const href = Object.fromEntries(out.items.map((i) => [i.id, i.href]));
    expect(href).toEqual({
      'ask:question:q1': '/bot/support',
      'ask:question:q2': '/bot/support',
      'ask:question:q3': '/sessions/task',
      'ask:question:q4': '/sessions/old',
      [`call:${CALL}`]: `/review?id=call%3A${CALL}`,
      'call:c2': '/sessions/task',
      'call:c3': '/bot/support',
      'ask:permission:p1': '/sessions/plain',
      [`review:${NATIVE}`]: `/review?id=${NATIVE}`,
      'goal:g1': '/goals/g1',
    });
    expect(out.resolved_today[0]?.href).toBe('/bot/support');
    expect(out.items.some((i) => 'answer_session_id' in i)).toBe(false);
  });

  test('names each failed store once', () => {
    const out = assembleNeedsYou({ open: [], resolved: [], attribution, bot: null, failed: ['asks', 'asks', 'goals'] });
    expect(out.failed_sources).toEqual(['asks', 'goals']);
    expect(assembleNeedsYou({ open: [], resolved: [], attribution, bot: null }).failed_sources).toEqual([]);
  });

  test('caps items and resolved_today at the contract limits', () => {
    const many = Array.from({ length: NEEDS_YOU_LIMITS.items_max + 20 }, (_, i) => item(`i${i}`, { resolved_at: '2026-12-09T01:00:00.000Z' }));
    const out = assembleNeedsYou({ open: many, resolved: many, attribution, bot: null });
    expect(out.items).toHaveLength(NEEDS_YOU_LIMITS.items_max);
    expect(out.resolved_today).toHaveLength(NEEDS_YOU_LIMITS.resolved_max);
  });

  test('sessionIdsOf collects each session once', () => {
    expect(sessionIdsOf([item('a', { session_id: 's1' }), item('b')], [item('c', { session_id: 's1' }), item('d', { session_id: 's2' })])).toEqual(['s1', 's2']);
  });
});

describe('a client without a Tasks page', () => {
  test('reads a ready task as a review of its session; one with no session is left out; other items stay', () => {
    const base = { agent_name: 'ledger', bot_id: 'ledger' };
    const ready = { ...item('task:t1', { kind: 'task_ready', session_id: 's1', href: '/tasks?task=t1' }), ...base };
    const lost = { ...item('task:t2', { kind: 'task_ready', session_id: null, href: '/tasks?task=t2' }), ...base };
    const ask = { ...item('ask:question:q1'), ...base };
    const out = withoutTaskItems({ items: [ready, lost, ask], resolved_today: [{ ...ready, resolved_at: '2026-12-09T11:00:00.000Z' }], by_bot: { ledger: 3 } });
    expect(out.items.map((entry) => [entry.id, entry.kind, entry.href])).toEqual([
      ['task:t1', 'review', '/sessions/s1'],
      ['ask:question:q1', 'question', '/sessions/x'],
    ]);
    expect(out.resolved_today[0]).toMatchObject({ kind: 'review', href: '/sessions/s1' });
    expect(out.by_bot).toEqual({ ledger: 3 });
  });

  test('the mobile app is the client with no Tasks page', () => {
    expect(isMobileClient('mobile/1.6.23')).toBe(true);
    expect(isMobileClient(' Mobile/2.0.0')).toBe(true);
    expect(isMobileClient('web/1.0.0')).toBe(false);
    expect(isMobileClient('desktop/1.0.0')).toBe(false);
    expect(isMobileClient(undefined)).toBe(false);
  });
});
