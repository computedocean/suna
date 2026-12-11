import { describe, expect, test } from 'bun:test';
import { BOT_TASK_START_GRACE_MS, botTaskCounts, currentStepOf, deriveBotTaskStatus, taskSummaryOf, type BotTaskStatusFacts } from './task-status';

const NOW = new Date('2026-12-11T12:00:00.000Z');
const started: BotTaskStatusFacts = { state: 'started', archivedAt: null, runStatus: 'running', hasOpenAsk: false, hasActiveReminder: false, createdAt: NOW, now: NOW };

describe('deriveBotTaskStatus', () => {
  test('the stored states win over every session fact', () => {
    const busy = { ...started, hasOpenAsk: true, hasActiveReminder: true };
    expect(deriveBotTaskStatus({ ...busy, state: 'archived' })).toBe('archived');
    expect(deriveBotTaskStatus({ ...busy, state: 'done', archivedAt: new Date() })).toBe('archived');
    expect(deriveBotTaskStatus({ ...busy, state: 'done' })).toBe('done');
    expect(deriveBotTaskStatus({ ...busy, state: 'suggested' })).toBe('suggested');
  });

  test('an open ask beats a running run, a reminder and a settled run', () => {
    expect(deriveBotTaskStatus({ ...started, hasOpenAsk: true })).toBe('needs_you');
    expect(deriveBotTaskStatus({ ...started, runStatus: 'done', hasOpenAsk: true, hasActiveReminder: true })).toBe('needs_you');
    expect(deriveBotTaskStatus({ ...started, runStatus: 'failed', hasOpenAsk: true })).toBe('needs_you');
  });

  test('a running run is working, also with a reminder; no run yet is working', () => {
    expect(deriveBotTaskStatus(started)).toBe('working');
    expect(deriveBotTaskStatus({ ...started, hasActiveReminder: true })).toBe('working');
    expect(deriveBotTaskStatus({ ...started, runStatus: null })).toBe('working');
  });

  test('no run past the start grace is failed: the session never came up, or its run link is gone', () => {
    const at = (ms: number) => new Date(NOW.getTime() + ms);
    expect(deriveBotTaskStatus({ ...started, runStatus: null, now: at(BOT_TASK_START_GRACE_MS - 1) })).toBe('working');
    expect(deriveBotTaskStatus({ ...started, runStatus: null, now: at(BOT_TASK_START_GRACE_MS) })).toBe('failed');
    expect(deriveBotTaskStatus({ ...started, runStatus: null, now: at(BOT_TASK_START_GRACE_MS), hasOpenAsk: true })).toBe('needs_you');
  });

  test('a settled run with an active reminder is scheduled, before failed and ready', () => {
    expect(deriveBotTaskStatus({ ...started, runStatus: 'done', hasActiveReminder: true })).toBe('scheduled');
    expect(deriveBotTaskStatus({ ...started, runStatus: 'failed', hasActiveReminder: true })).toBe('scheduled');
  });

  test('a failed run is failed; a done run is ready for review', () => {
    expect(deriveBotTaskStatus({ ...started, runStatus: 'failed' })).toBe('failed');
    expect(deriveBotTaskStatus({ ...started, runStatus: 'done' })).toBe('ready_for_review');
  });
});

describe('the task facts on the wire', () => {
  test('the current step is the one in progress, else the first pending one', () => {
    expect(currentStepOf([])).toBeNull();
    expect(
      currentStepOf([
        { title: 'Read', status: 'completed' },
        { title: 'Write', status: 'in_progress' },
        { title: 'Send', status: 'pending' },
      ]),
    ).toBe('Write');
    expect(currentStepOf([{ title: 'Read', status: 'completed' }, { title: 'Send', status: 'pending' }])).toBe('Send');
    expect(currentStepOf([{ title: 'Read', status: 'completed' }])).toBeNull();
  });

  test('the summary is the first sentence of the report, at most 160 characters', () => {
    expect(taskSummaryOf(null)).toBeNull();
    expect(taskSummaryOf('  ')).toBeNull();
    expect(taskSummaryOf('## Totals\nThe sum is 12.')).toBe('Totals');
    expect(taskSummaryOf('The sum is 12. Two rows had no date.')).toBe('The sum is 12.');
    const long = taskSummaryOf('x'.repeat(400))!;
    expect([...long].length).toBe(160);
    expect(long.endsWith('…')).toBe(true);
  });

  test('counts take the open statuses; the rest is not counted', () => {
    expect(botTaskCounts(['needs_you', 'ready_for_review', 'ready_for_review', 'working', 'scheduled', 'failed', 'done'])).toEqual({
      needs_you: 1,
      ready: 2,
      working: 1,
      scheduled: 1,
    });
  });
});
