import type { BotTask } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import {
  groupOf,
  groupTasks,
  nextAfterRemoval,
  pagerOf,
  quickAddTitle,
  readTasksUrl,
  remindPresets,
  scheduledTasks,
  shortAge,
  statusTone,
  stepTask,
  taskKeyAction,
  tasksUrl,
  taskThread,
  visibleTasks,
  walkableIds,
} from './task-model';

const task = (id: string, extra: Partial<BotTask> = {}): BotTask => ({
  kind: 'task',
  task_id: id,
  bot_id: 'kortix',
  title: `Task ${id}`,
  brief: '',
  state: 'started',
  origin: 'person',
  status: 'working',
  session_id: `session-${id}`,
  run_id: `run-${id}`,
  current_step: null,
  steps: [],
  summary: null,
  next_at: null,
  created_at: '2026-12-11T10:00:00.000Z',
  updated_at: '2026-12-11T10:00:00.000Z',
  started_at: '2026-12-11T10:00:00.000Z',
  done_at: null,
  archived_at: null,
  ...extra,
});

const params = (query: string) => new URLSearchParams(query);

describe('groups', () => {
  test('what waits on the person comes first, resting work last; an empty group is not drawn', () => {
    const groups = groupTasks([
      task('w', { status: 'working' }),
      task('d', { status: 'done', state: 'done', done_at: '2026-12-11T11:00:00.000Z' }),
      task('r', { status: 'ready_for_review' }),
      task('n', { status: 'needs_you' }),
      task('s', { status: 'scheduled', next_at: '2026-12-12T09:00:00.000Z' }),
    ]);
    expect(groups.map((group) => group.id)).toEqual(['needs_you', 'ready', 'working', 'scheduled', 'done']);
  });

  test('a failed task is its own attention group, after Needs you', () => {
    expect(groupTasks([task('r', { status: 'ready_for_review' }), task('f', { status: 'failed' })]).map((group) => group.id)).toEqual([
      'failed',
      'ready',
    ]);
  });

  test('a chat reminder is Scheduled; an archived task rests with Done', () => {
    expect(groupOf({ kind: 'reminder', status: 'working' })).toBe('scheduled');
    expect(groupOf({ kind: 'task', status: 'archived' })).toBe('done');
  });

  test('a task just added sits at the top of Working', () => {
    const [working] = groupTasks([
      task('old', { created_at: '2026-12-11T09:00:00.000Z' }),
      task('new', { created_at: '2026-12-11T10:30:00.000Z' }),
    ]);
    expect(working!.tasks.map((row) => row.task_id)).toEqual(['new', 'old']);
  });

  test('Scheduled reads by the next fire, Ready by the latest change, ties by id', () => {
    const groups = groupTasks([
      task('late', { status: 'scheduled', next_at: '2026-12-12T09:00:00.000Z' }),
      task('soon', { status: 'scheduled', next_at: '2026-12-11T16:06:00.000Z' }),
      task('r1', { status: 'ready_for_review', updated_at: '2026-12-11T09:00:00.000Z' }),
      task('r3', { status: 'ready_for_review', updated_at: '2026-12-11T11:00:00.000Z' }),
      task('r2', { status: 'ready_for_review', updated_at: '2026-12-11T11:00:00.000Z' }),
    ]);
    expect(groups.find((group) => group.id === 'scheduled')!.tasks.map((row) => row.task_id)).toEqual(['soon', 'late']);
    expect(groups.find((group) => group.id === 'ready')!.tasks.map((row) => row.task_id)).toEqual(['r2', 'r3', 'r1']);
  });

  test('a task in both reads (open and done) shows once, as its latest copy', () => {
    const groups = groupTasks([
      task('a', { status: 'ready_for_review', updated_at: '2026-12-11T10:00:00.000Z' }),
      task('a', { status: 'done', state: 'done', updated_at: '2026-12-11T10:05:00.000Z' }),
    ]);
    expect(groups.map((group) => group.id)).toEqual(['done']);
  });

  test('the Scheduled tab holds the scheduled tasks and reminders only, the next fire first', () => {
    const rows = scheduledTasks([
      task('w'),
      task('rem', { kind: 'reminder', next_at: '2026-12-11T17:00:00.000Z' }),
      task('s', { status: 'scheduled', next_at: '2026-12-11T16:00:00.000Z' }),
    ]);
    expect(rows.map((row) => row.task_id)).toEqual(['s', 'rem']);
  });

  test('status tones: color only for live and attention states', () => {
    expect(statusTone('needs_you')).toBe('warning');
    expect(statusTone('ready_for_review')).toBe('success');
    expect(statusTone('working')).toBe('info');
    expect(statusTone('failed')).toBe('destructive');
    expect(statusTone('scheduled')).toBe('neutral');
    expect(statusTone('done')).toBe('neutral');
  });
});

describe('pager', () => {
  const groups = groupTasks([
    task('n', { status: 'needs_you' }),
    task('r', { status: 'ready_for_review' }),
    task('d', { status: 'done', state: 'done' }),
  ]);

  test('a folded group leaves the pager', () => {
    const ids = visibleTasks(groups, new Set(['done'])).map((row) => row.task_id);
    expect(ids).toEqual(['n', 'r']);
    expect(pagerOf(ids, 'r')).toEqual({ index: 2, total: 2, prev: 'n', next: null });
  });

  test('a task off the list has no position', () => {
    expect(pagerOf(['a', 'b'], 'x')).toEqual({ index: 0, total: 2, prev: null, next: null });
    expect(pagerOf(['a', 'b'], null).index).toBe(0);
  });

  test('a task inserted above moves "1 of 2" to "2 of 3"', () => {
    expect(pagerOf(['a', 'b'], 'a').index).toBe(1);
    expect(pagerOf(['new', 'a', 'b'], 'a')).toMatchObject({ index: 2, total: 3 });
  });

  test('after Mark as done the selection moves down, else up, else nowhere', () => {
    expect(nextAfterRemoval(['a', 'b', 'c'], 'b')).toBe('c');
    expect(nextAfterRemoval(['a', 'b', 'c'], 'c')).toBe('b');
    expect(nextAfterRemoval(['a'], 'a')).toBeNull();
  });
});

describe('keyboard', () => {
  test('letters and arrows move the list only outside a field', () => {
    expect(taskKeyAction({ key: 'c' })).toBe('focus-add');
    expect(taskKeyAction({ key: 'j' })).toBe('next');
    expect(taskKeyAction({ key: 'ArrowDown' })).toBe('next');
    expect(taskKeyAction({ key: 'k' })).toBe('prev');
    expect(taskKeyAction({ key: 'ArrowUp' })).toBe('prev');
    expect(taskKeyAction({ key: 'Enter' })).toBe('open');
    expect(taskKeyAction({ key: 'j', editable: true })).toBeNull();
    expect(taskKeyAction({ key: 'c', editable: true })).toBeNull();
    expect(taskKeyAction({ key: 'Enter', editable: true })).toBeNull();
  });

  test('⌘⏎ or Ctrl+⏎ marks as done; Esc goes back; a composition does nothing', () => {
    expect(taskKeyAction({ key: 'Enter', metaKey: true })).toBe('done');
    expect(taskKeyAction({ key: 'Enter', ctrlKey: true })).toBe('done');
    expect(taskKeyAction({ key: 'Enter', metaKey: true, editable: true })).toBeNull();
    expect(taskKeyAction({ key: 'Escape' })).toBe('back');
    expect(taskKeyAction({ key: 'Escape', editable: true })).toBeNull();
    expect(taskKeyAction({ key: 'j', composing: true })).toBeNull();
  });

  test('a shortcut with a modifier belongs to the browser', () => {
    expect(taskKeyAction({ key: 'c', metaKey: true })).toBeNull();
    expect(taskKeyAction({ key: 'k', ctrlKey: true })).toBeNull();
    expect(taskKeyAction({ key: 'j', altKey: true })).toBeNull();
    expect(taskKeyAction({ key: 'C', shiftKey: true })).toBeNull();
  });
});

describe('URL state', () => {
  test('reads ?task, ?view and ?bot; anything else is the default', () => {
    expect(readTasksUrl(params('task=t1&view=scheduled&bot=ledger'))).toEqual({ taskId: 't1', tab: 'scheduled', doneOpen: false, botId: 'ledger' });
    expect(readTasksUrl(params('view=done'))).toEqual({ taskId: null, tab: 'all', doneOpen: true, botId: null });
    expect(readTasksUrl(params('view=nonsense&task='))).toEqual({ taskId: null, tab: 'all', doneOpen: false, botId: null });
  });

  test('writes the defaults out and keeps other parameters', () => {
    expect(tasksUrl('/workspaces/p/tasks', { tab: 'all' })).toBe('/workspaces/p/tasks');
    expect(tasksUrl('/workspaces/p/tasks', { taskId: 't1', tab: 'scheduled', botId: 'ledger' })).toBe(
      '/workspaces/p/tasks?task=t1&view=scheduled&bot=ledger',
    );
    expect(tasksUrl('/workspaces/p/bot/ledger?pane=tasks&task=old', { taskId: 'new' })).toBe('/workspaces/p/bot/ledger?pane=tasks&task=new');
    expect(tasksUrl('/workspaces/p/tasks?task=t1', { doneOpen: true })).toBe('/workspaces/p/tasks?view=done');
  });

  test('a URL read back gives the same state', () => {
    const state = { taskId: 't9', tab: 'scheduled' as const, doneOpen: false, botId: 'my-kortix' };
    expect(readTasksUrl(new URLSearchParams(tasksUrl('/x', state).split('?')[1]))).toEqual(state);
  });
});

describe('row text', () => {
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  test('the time slot is short: now, minutes, hours, days, weeks', () => {
    expect(shortAge('2026-12-11T11:59:40.000Z', now)).toBe('now');
    expect(shortAge('2026-12-11T11:51:00.000Z', now)).toBe('9m');
    expect(shortAge('2026-12-11T09:00:00.000Z', now)).toBe('3h');
    expect(shortAge('2026-12-09T12:00:00.000Z', now)).toBe('2d');
    expect(shortAge('2026-11-20T12:00:00.000Z', now)).toBe('3w');
    expect(shortAge('2026-12-11T12:05:00.000Z', now)).toBe('now');
    expect(shortAge(null, now)).toBe('');
    // The units come from the locale, not from English literals.
    expect(shortAge('2026-12-11T11:51:00.000Z', now, 'de')).toBe('9min');
    expect(shortAge('2026-12-11T11:59:40.000Z', now, 'de')).toBe('jetzt');
    expect(shortAge('2026-12-09T12:00:00.000Z', now, 'fr')).toBe('2j');
  });

  test('a quick-add title folds whitespace and caps the length', () => {
    expect(quickAddTitle('  remind me   in 30 sec \n', 200)).toBe('remind me in 30 sec');
    expect(quickAddTitle('   ', 200)).toBe('');
    expect(quickAddTitle('abcdef', 3)).toBe('abc');
  });
});

describe('remind me presets', () => {
  test('at 4 PM: in 1 hour, later today at 7 PM, tomorrow at 9 AM', () => {
    const now = new Date(2026, 11, 11, 16, 3, 0);
    const presets = remindPresets(now);
    expect(presets.map((preset) => preset.id)).toEqual(['hour', 'later', 'tomorrow']);
    expect(presets[0]!.at.getTime() - now.getTime()).toBe(60 * 60_000);
    expect([presets[1]!.at.getHours(), presets[1]!.at.getMinutes(), presets[1]!.at.getDate()]).toEqual([19, 0, 11]);
    expect([presets[2]!.at.getHours(), presets[2]!.at.getDate()]).toEqual([9, 12]);
  });

  test('from 5 PM "Later today" is hidden', () => {
    expect(remindPresets(new Date(2026, 11, 11, 17, 0, 0)).map((preset) => preset.id)).toEqual(['hour', 'tomorrow']);
  });

  test('tomorrow crosses a month end', () => {
    const tomorrow = remindPresets(new Date(2026, 11, 31, 10, 0, 0)).at(-1)!.at;
    expect([tomorrow.getFullYear(), tomorrow.getMonth(), tomorrow.getDate()]).toEqual([2027, 0, 1]);
  });
});

describe('thread', () => {
  const items = [
    { kind: 'person', key: 'm-brief', text: 'Plan the rework' },
    { kind: 'bot', key: 'b1', text: 'The plan has 12 steps.' },
    { kind: 'person', key: 'm-reply', text: 'Shorter please' },
    { kind: 'bot', key: 'b2', text: 'Here it is in 5 steps.' },
  ];

  test('the brief and the first turn stay out: the result bubble says the report', () => {
    const thread = taskThread(items.slice(0, 2), 'The plan has 12 steps.');
    expect(thread.replies).toEqual([]);
    expect(thread.showReport).toBe(true);
  });

  test('a reply starts the thread; a report the thread already says is not drawn twice', () => {
    const thread = taskThread(items, 'Here it is in 5 steps.');
    expect(thread.replies.map((item) => item.key)).toEqual(['m-reply', 'b2']);
    expect(thread.showReport).toBe(false);
  });

  test('a log without the brief still starts at the first reply after the Bot spoke', () => {
    expect(taskThread(items.slice(1), null).replies.map((item) => item.key)).toEqual(['m-reply', 'b2']);
  });

  test('a reply bubble leaves once the transcript holds its message', () => {
    const bubbles = [{ message_id: 'm-reply' }, { message_id: 'm-new' }];
    expect(taskThread(items, null, bubbles).pending).toEqual([{ message_id: 'm-new' }]);
  });
});

describe('j/k and the pager', () => {
  test('a step moves from the focused row and stops at both ends', () => {
    const ids = ['a', 'b', 'c'];
    expect(stepTask(ids, 'b', 'next')).toBe('c');
    expect(stepTask(ids, 'b', 'prev')).toBe('a');
    expect(stepTask(ids, 'c', 'next')).toBe('c');
    expect(stepTask(ids, 'a', 'prev')).toBe('a');
  });

  test('with no row focused, or a row that left the list, the step lands on the first task', () => {
    expect(stepTask(['a', 'b'], null, 'next')).toBe('a');
    expect(stepTask(['a', 'b'], 'gone', 'prev')).toBe('a');
    expect(stepTask([], null, 'next')).toBeNull();
  });

  test('a reminder row is not a step: it opens no task', () => {
    expect(
      walkableIds([
        { kind: 'task', task_id: 't1' },
        { kind: 'reminder', task_id: 'r1' },
        { kind: 'task', task_id: 't2' },
      ] as Pick<BotTask, 'kind' | 'task_id'>[]),
    ).toEqual(['t1', 't2']);
  });
});
