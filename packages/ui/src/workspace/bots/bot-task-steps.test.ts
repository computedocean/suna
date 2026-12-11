import type { BotRun } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { withTasks } from './bot-conversation-items';
import { foldSteps, shownSteps, stepProgress, workingSubagents, type ShownStep } from './bot-task-steps';

const run = (session: string, extra: Partial<BotRun> = {}): BotRun => ({
  run_id: `run-${session}`,
  bot_id: 'bot',
  session_id: session,
  parent_session_id: 'chat',
  trigger: 'child',
  requested_by_user_id: null,
  space_id: null,
  title: `Task ${session}`,
  status: 'running',
  created_at: '2026-12-07T10:00:00.000Z',
  finished_at: null,
  steps: [],
  ...extra,
});

const plan = [
  { title: 'Install the repo', status: 'completed' as const },
  { title: 'Install the command', status: 'in_progress' as const },
  { title: 'Run the setup', status: 'pending' as const },
];

describe('task steps', () => {
  test('a running task shows each step as its session wrote it', () => {
    const steps = shownSteps(run('a', { steps: plan }));
    expect(steps.map((step) => step.state)).toEqual(['done', 'now', 'todo']);
    expect(stepProgress(steps)).toEqual({ done: 1, total: 3 });
  });

  test('a finished task has no step in progress: done counts it done, failed stops there', () => {
    expect(shownSteps(run('a', { status: 'done', steps: plan })).map((step) => step.state)).toEqual(['done', 'done', 'todo']);
    expect(shownSteps(run('a', { status: 'failed', steps: plan })).map((step) => step.state)).toEqual(['done', 'stopped', 'todo']);
  });

  test('a server older than plans sends no steps', () => {
    const { steps: _steps, ...old } = run('a');
    expect(shownSteps(old)).toEqual([]);
  });

  test('a session a task started is its subagent, not a task of its own', () => {
    const runs = [
      run('a', { created_at: '2026-12-07T10:00:00.000Z' }),
      run('b', { created_at: '2026-12-07T10:01:00.000Z' }),
      run('a1', { parent_session_id: 'a', created_at: '2026-12-07T10:02:00.000Z' }),
      run('a2', { parent_session_id: 'a', status: 'done' }),
    ];
    expect(workingSubagents(runs[0]!, runs)).toBe(1);
    const task = withTasks([], runs, 'chat').find((item) => item.kind === 'task' && item.run.session_id === 'a');
    expect(task && task.kind === 'task' ? task.subagents : undefined).toBe(1);
  });
});

describe('earlier steps fold', () => {
  const step = (title: string, state: ShownStep['state']): ShownStep => ({ title, state });

  test('the finished steps before the one in progress fold', () => {
    const { earlier, rest } = foldSteps([step('a', 'done'), step('b', 'done'), step('c', 'done'), step('d', 'now'), step('e', 'todo')]);
    expect(earlier.map((s) => s.title)).toEqual(['a', 'b', 'c']);
    expect(rest.map((s) => s.title)).toEqual(['d', 'e']);
  });

  test('a finished plan keeps its last step in view', () => {
    const { earlier, rest } = foldSteps([step('a', 'done'), step('b', 'done'), step('c', 'done'), step('d', 'done')]);
    expect(earlier.map((s) => s.title)).toEqual(['a', 'b', 'c']);
    expect(rest.map((s) => s.title)).toEqual(['d']);
  });

  test('one finished step does not fold, and nothing folds before the first step', () => {
    expect(foldSteps([step('a', 'done'), step('b', 'now')]).earlier).toEqual([]);
    expect(foldSteps([step('a', 'now'), step('b', 'todo')]).earlier).toEqual([]);
    expect(foldSteps([]).rest).toEqual([]);
  });
});
