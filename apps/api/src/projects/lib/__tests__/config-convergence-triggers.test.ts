/**
 * Convergence triggers with injected deps: a fake clock, fake timers, a fake
 * session list, and a converge spy. Spec: "Convergence triggers".
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { config } from '../../../config';
import { viewModePossible } from '../../../config-releases/view-mode';
import {
  BASE_MOVE_WINDOW_MS,
  branchName,
  createConfigViewNotifier,
  createConvergenceTriggers,
  MAX_CONCURRENT_TRIGGERED_CONVERGENCES,
  MAX_SESSIONS_PER_BASE_MOVE,
  pushedBaseCandidates,
  type ConfigViewNotifierDeps,
  type ConvergenceTriggerDeps,
} from '../config-convergence-triggers';
import type { SessionConfigConvergenceOutcome } from '../session-config-convergence';

let now = 0;
let timers: Array<{ fn: () => void; at: number; id: number }> = [];
let nextId = 0;
let converged: Array<{ sessionId: string; context: string }> = [];
let listed: Array<{ projectId: string; branch: string; limit: number }> = [];
/** Sessions per `(project, branch)`, as the DB query would return them: running, active sandbox. */
let running: Record<string, string[]> = {};
let gate: Promise<void> | null = null;

function deps(): ConvergenceTriggerDeps {
  return {
    converge: async (sessionId, context): Promise<SessionConfigConvergenceOutcome> => {
      converged.push({ sessionId, context });
      if (gate) await gate;
      return 'converged';
    },
    listRunningSessionsOnBase: async (projectId, branch, limit) => {
      listed.push({ projectId, branch, limit });
      return (running[`${projectId}:${branch}`] ?? []).slice(0, limit);
    },
    listRunningSessionsOfProject: async (projectId, limit) => {
      listed.push({ projectId, branch: '*', limit });
      return Object.entries(running)
        .filter(([key]) => key.startsWith(`${projectId}:`))
        .flatMap(([, ids]) => ids)
        .slice(0, limit);
    },
    setTimer: (fn, ms) => {
      const id = ++nextId;
      timers.push({ fn, at: now + ms, id });
      return id;
    },
    clearTimer: (handle) => {
      timers = timers.filter((timer) => timer.id !== handle);
    },
    now: () => now,
  };
}

/** Advance the fake clock and fire due timers. */
async function advance(ms: number) {
  now += ms;
  const due = timers.filter((timer) => timer.at <= now);
  timers = timers.filter((timer) => timer.at > now);
  for (const timer of due) timer.fn();
  await flush();
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  now = 1_000_000;
  timers = [];
  converged = [];
  listed = [];
  running = {};
  gate = null;
});

describe('base-move trigger', () => {
  test('fans out to the running sessions on that branch only', async () => {
    running = { 'p1:main': ['s1', 's2'], 'p1:release': ['s3'] };
    const t = createConvergenceTriggers(deps());
    t.baseMoved('p1', 'refs/heads/main', 'cr-merge');
    await flush();
    await t.settled();
    expect(listed).toEqual([{ projectId: 'p1', branch: 'main', limit: MAX_SESSIONS_PER_BASE_MOVE }]);
    expect(converged.map((c) => c.sessionId)).toEqual(['s1', 's2']);
    expect(converged.every((c) => c.context === 'cr-merge')).toBe(true);
  });

  test('never reaches a stopped session: only what the running-session query returns', async () => {
    // The query filters `project_sessions.status = running` and an active
    // sandbox. A stopped session is absent from its result.
    running = { 'p1:main': [] };
    const t = createConvergenceTriggers(deps());
    t.baseMoved('p1', 'main', 'api-write');
    await flush();
    await t.settled();
    expect(converged).toEqual([]);
  });

  test('rate limit: one fan-out per window, plus one trailing fan-out for later moves', async () => {
    running = { 'p1:main': ['s1'] };
    const t = createConvergenceTriggers(deps());
    t.baseMoved('p1', 'main', 'api-write');
    await flush();
    await advance(1_000);
    t.baseMoved('p1', 'main', 'api-write');
    t.baseMoved('p1', 'main', 'api-write');
    t.baseMoved('p1', 'main', 'git-push');
    await flush();
    expect(listed.length).toBe(1);
    await advance(BASE_MOVE_WINDOW_MS - 1_000 - 1);
    expect(listed.length).toBe(1);
    await advance(1);
    await t.settled();
    expect(listed.length).toBe(2);
    // A move after the window runs at once.
    await advance(BASE_MOVE_WINDOW_MS);
    t.baseMoved('p1', 'main', 'api-write');
    await flush();
    expect(listed.length).toBe(3);
  });

  test('different branches and projects are limited separately', async () => {
    const t = createConvergenceTriggers(deps());
    t.baseMoved('p1', 'main', 'x');
    t.baseMoved('p1', 'release', 'x');
    t.baseMoved('p2', 'main', 'x');
    await flush();
    expect(listed.length).toBe(3);
  });

  test('at most MAX_CONCURRENT convergences run at once, and a session is queued once', async () => {
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    const sessions = Array.from({ length: 20 }, (_, i) => `s${i}`);
    running = { 'p1:main': sessions, 'p2:main': ['s0'] };
    const t = createConvergenceTriggers(deps());
    t.baseMoved('p1', 'main', 'x');
    await flush();
    expect(converged.length).toBe(MAX_CONCURRENT_TRIGGERED_CONVERGENCES);
    gate = null;
    release();
    await flush();
    await t.settled();
    expect(converged.length).toBe(20);
    expect(new Set(converged.map((c) => c.sessionId)).size).toBe(20);
  });
});

describe('new config version trigger', () => {
  test('fans out to every running session of the project, whatever its base ref', async () => {
    running = { 'p1:main': ['s1'], 'p1:release': ['s2'], 'p2:main': ['s9'] };
    const t = createConvergenceTriggers(deps());
    t.versionSaved('p1', 'config-version');
    await flush();
    await t.settled();
    expect(listed).toEqual([{ projectId: 'p1', branch: '*', limit: MAX_SESSIONS_PER_BASE_MOVE }]);
    expect(converged.map((c) => c.sessionId).sort()).toEqual(['s1', 's2']);
  });

  test('one fan-out per window plus one trailing, apart from the branch windows', async () => {
    running = { 'p1:main': ['s1'] };
    const t = createConvergenceTriggers(deps());
    t.versionSaved('p1', 'v1');
    t.baseMoved('p1', 'main', 'push');
    await flush();
    t.versionSaved('p1', 'v2');
    t.versionSaved('p1', 'v3');
    await flush();
    expect(listed.map((l) => l.branch)).toEqual(['*', 'main']);
    await advance(BASE_MOVE_WINDOW_MS);
    await t.settled();
    expect(listed.map((l) => l.branch)).toEqual(['*', 'main', '*']);
  });
});

describe('branchName', () => {
  test('strips refs/heads/', () => {
    expect(branchName('refs/heads/main')).toBe('main');
    expect(branchName('main')).toBe('main');
  });
});

describe('pushedBaseCandidates (git-proxy push trigger)', () => {
  const sha = 'a'.repeat(40);
  const zero = '0'.repeat(40);
  test('reports moved and created branches, skips deletions, tags, and session branches', () => {
    expect(
      pushedBaseCandidates([
        { ref: 'refs/heads/main', newSha: sha },
        { ref: 'refs/heads/release', newSha: sha },
        { ref: 'refs/heads/old', newSha: zero },
        { ref: 'refs/tags/v1', newSha: sha },
        { ref: 'refs/heads/3f2b1c4d-1111-4222-8333-944455556666', newSha: sha },
        { ref: 'refs/heads/main', newSha: sha },
      ]),
    ).toEqual(['main', 'release']);
  });
});

describe('a view change (notifyConfigViewChanged, Drive-style Access Plan A5.2)', () => {
  const PROJECT = '0b6c1f8e-5a3d-4c2b-9e1f-7d8a9b0c1d2e';
  const SEED = { version: 'vc_synthetic_seed', at: '2026-12-01T00:00:00.000Z' };
  const ON = { experimental: { config_volume: true, path_access: true } };
  let savedKey: string | undefined;
  let steps: string[];
  let projectMetadata: unknown;
  let head: string | null;

  beforeEach(() => {
    // `config_volume` (which `path_access` requires) is available only with a Platinum key: a synthetic one.
    savedKey = config.PLATINUM_API_KEY;
    config.PLATINUM_API_KEY = 'pt_synthetic_view_notice';
    steps = [];
    projectMetadata = { ...ON, path_access_seed: SEED };
    head = 'vc_synthetic_head';
  });
  afterEach(() => {
    config.PLATINUM_API_KEY = savedKey as string;
  });

  function notifierDeps(over: Partial<ConfigViewNotifierDeps> = {}): ConfigViewNotifierDeps {
    return {
      possible: () => {
        steps.push('possible');
        return true;
      },
      loadProject: async (id) => {
        steps.push(`load:${id}`);
        return projectMetadata === undefined ? null : { metadata: projectMetadata };
      },
      servedHead: async () => {
        steps.push('head');
        return head;
      },
      invalidate: (id) => steps.push(`invalidate:${id}`),
      fanOut: (id, context) => steps.push(`fan-out:${id}:${context}`),
      publishViewHeads: (id) => steps.push(`view-heads:${id}`),
      ...over,
    };
  }

  test('view mode: the desired release drops everywhere, then every running session converges, then the view heads (PR7d hook)', async () => {
    const notice = await createConfigViewNotifier(notifierDeps())(PROJECT, 'iam:assignment');
    expect(notice).toBe('view-mode');
    expect(steps).toEqual(['possible', `load:${PROJECT}`, 'head', `invalidate:${PROJECT}`, `fan-out:${PROJECT}:iam:assignment`, `view-heads:${PROJECT}`]);
  });

  test('not view mode: one read of the project row, nothing else (flag off, unseeded, git serves it, no project)', async () => {
    let possible = true;
    const cases: Array<[string, () => void, string[]]> = [
      ['flag off', () => (projectMetadata = { experimental: { config_volume: true, path_access: false }, path_access_seed: SEED }), ['possible', `load:${PROJECT}`]],
      ['unseeded', () => (projectMetadata = ON), ['possible', `load:${PROJECT}`]],
      ['git serves it', () => (head = null), ['possible', `load:${PROJECT}`, 'head']],
      ['no project', () => (projectMetadata = undefined), ['possible', `load:${PROJECT}`]],
      // KORTIX_PATH_ACCESS=off, or no config volume on the platform: not even the read of the row.
      ['off on the platform', () => (possible = false), ['possible']],
    ];
    for (const [name, arrange, expected] of cases) {
      steps = [];
      projectMetadata = { ...ON, path_access_seed: SEED };
      head = 'vc_synthetic_head';
      possible = true;
      arrange();
      const notify = createConfigViewNotifier(notifierDeps({ possible: () => (steps.push('possible'), possible) }));
      expect([name, await notify(PROJECT, 'iam:assignment')]).toEqual([name, name === 'off on the platform' ? 'not-possible' : 'not-view-mode']);
      expect([name, steps]).toEqual([name, expected]);
    }
  });

  test('the platform check is the registry: off with KORTIX_PATH_ACCESS=off or no Platinum key, on otherwise', () => {
    const saved = config.KORTIX_PATH_ACCESS;
    try {
      config.KORTIX_PATH_ACCESS = '';
      expect(viewModePossible()).toBe(true);
      config.KORTIX_PATH_ACCESS = 'off';
      expect(viewModePossible()).toBe(false);
      config.KORTIX_PATH_ACCESS = '';
      config.PLATINUM_API_KEY = '';
      expect(viewModePossible()).toBe(false);
    } finally {
      config.KORTIX_PATH_ACCESS = saved;
    }
  });

  test('the path_access switch: every step, with no read, whatever the mode after the write', async () => {
    projectMetadata = { experimental: { config_volume: true, path_access: false }, path_access_seed: SEED };
    const notice = await createConfigViewNotifier(notifierDeps())(PROJECT, 'feature-flag:path_access', { switched: true });
    expect(notice).toBe('switched');
    expect(steps).toEqual([`invalidate:${PROJECT}`, `fan-out:${PROJECT}:feature-flag:path_access`, `view-heads:${PROJECT}`]);
  });

  test('the fan-out is the new-version trigger: every running session of the project converges, on every branch, once per window', async () => {
    running = { [`${PROJECT}:main`]: ['s1', 's2'], [`${PROJECT}:release`]: ['s3'], 'other-project:main': ['x1'] };
    const t = createConvergenceTriggers(deps());
    const notify = createConfigViewNotifier(notifierDeps({ fanOut: (id, context) => t.versionSaved(id, context) }));
    await notify(PROJECT, 'iam:assignment');
    await t.settled();
    expect(converged.map((c) => c.sessionId).sort()).toEqual(['s1', 's2', 's3']);
    expect(new Set(converged.map((c) => c.context))).toEqual(new Set(['iam:assignment']));

    // A second change in the window: one trailing fan-out at its end, not one per change.
    await notify(PROJECT, 'iam:assignment');
    await notify(PROJECT, 'iam:assignment');
    await t.settled();
    expect(converged).toHaveLength(3);
    await advance(BASE_MOVE_WINDOW_MS);
    await t.settled();
    expect(converged).toHaveLength(6);
  });

  test('a failing read rejects the notice, after the platform check (notifyConfigViewChanged catches it and logs it)', async () => {
    const failing = createConfigViewNotifier(notifierDeps({ loadProject: async () => { throw new Error('synthetic read failure'); } }));
    await expect(failing(PROJECT, 'iam:assignment')).rejects.toThrow('synthetic read failure');
    expect(steps).toEqual(['possible']);
  });
});
