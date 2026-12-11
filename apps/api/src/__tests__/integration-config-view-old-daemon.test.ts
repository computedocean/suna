/**
 * Integration test (in-process app, real Postgres, Platinum faked at `fetch`):
 * a daemon without `config.view.v1` in a workspace in view mode (Drive-style
 * Access Plan A5.2, PR7c, trap T31). Such a daemon keeps every release it ran
 * on its disk, so a file its session's view no longer shows stays readable
 * there:
 * - its answer carries no `view`; its sandbox row records the view it was
 *   given (`configViewKey`);
 * - a box that holds files of another view (a new view, or a box created
 *   before the seed) is queued for a new box (`configViewRestartQueuedAt`, the
 *   log line `view purge unsupported`), and every later request schedules a
 *   try;
 * - the try replaces the box only when no turn holds it
 *   (`replaceBoxForViewPurge`; the replacement itself, `replaceRefusedRuntimeOnOpen`,
 *   is spied: this suite has no box).
 *
 * Every id, name and file is synthetic.
 */
import { describe, expect, test } from 'bun:test';

const { useConfigViewWorld, NEW_DAEMON, OLD_DAEMON, SKILL_FILE } = await import('./helpers/config-view-world');
const { eq, sql } = await import('drizzle-orm');
const { sessionSandboxes } = await import('@kortix/db');
const { db } = await import('../shared/db');
const purge = await import('../projects/lib/view-purge-restart');

const { s, running, descriptorOf, agentGrantId, unshare, boxMetadata, viewMode } = useConfigViewWorld('kortix-view-old-daemon-', 'integration-config-view-old-daemon');

describe('a daemon without config.view.v1 (T31)', () => {
  test('no `view` in its answer; its first view is recorded; a new view queues a new box, once logged, every request scheduled', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const first = await descriptorOf(w, drafter, OLD_DAEMON);
    expect(first.hasView).toBe(false);
    const stamped = await boxMetadata(drafter.sessionId);
    expect(stamped[purge.SERVED_VIEW_KEY]).toMatch(/^[0-9a-f]{64}$/);
    expect(stamped[purge.VIEW_RESTART_QUEUED_AT]).toBeUndefined();
    expect(s.scheduled).toEqual([]);
    // The same view again: nothing written, nothing queued.
    await descriptorOf(w, drafter, OLD_DAEMON);
    expect(s.scheduled).toEqual([]);

    expect(await unshare(w, await agentGrantId(w, '/Skills', 'drafter'))).toBe(204);
    const narrower = await descriptorOf(w, drafter, OLD_DAEMON);
    expect(narrower.hasView).toBe(false);
    expect(narrower.paths).not.toContain(SKILL_FILE);
    const queued = await boxMetadata(drafter.sessionId);
    expect(typeof queued[purge.VIEW_RESTART_QUEUED_AT]).toBe('string');
    expect(queued[purge.SERVED_VIEW_KEY]).toMatch(/^[0-9a-f]{64}$/);
    expect(queued[purge.SERVED_VIEW_KEY]).not.toBe(stamped[purge.SERVED_VIEW_KEY]);
    expect(s.scheduled).toEqual([drafter.sessionId]);
    // A later request while queued schedules another try; the queue mark stays the first one.
    await descriptorOf(w, drafter, OLD_DAEMON);
    expect(s.scheduled).toEqual([drafter.sessionId, drafter.sessionId]);
    expect((await boxMetadata(drafter.sessionId))[purge.VIEW_RESTART_QUEUED_AT]).toBe(queued[purge.VIEW_RESTART_QUEUED_AT]);

    // The new daemon of the same box gets the view and writes nothing.
    const current = await descriptorOf(w, drafter, NEW_DAEMON);
    expect(current.view?.key).toBe(queued[purge.SERVED_VIEW_KEY] as string);
  });

  test('a box created before the seed holds releases of the whole tree: its first view request queues a new box', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    await db.update(sessionSandboxes).set({ createdAt: new Date('2026-01-01T00:00:00.000Z') }).where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    await descriptorOf(w, drafter, OLD_DAEMON);
    expect(typeof (await boxMetadata(drafter.sessionId))[purge.VIEW_RESTART_QUEUED_AT]).toBe('string');
    expect(s.scheduled).toEqual([drafter.sessionId]);
  });

  test('the replacement: busy while a turn holds the box; replaced when idle; never a box with nothing queued', async () => {
    const w = await viewMode();
    const drafter = await running(w, 'drafter');
    const replaced: Array<{ sessionId: string; userId: string; sandboxId: string }> = [];
    const deps = {
      replace: async (input: { session: { sessionId: string }; box: { sandboxId: string }; userId: string }) => {
        replaced.push({ sessionId: input.session.sessionId, userId: input.userId, sandboxId: input.box.sandboxId });
        return 'provisioning';
      },
    };
    expect(await purge.replaceBoxForViewPurge(drafter.sessionId, deps as never)).toBe('not-queued');
    await db.update(sessionSandboxes).set({ createdAt: new Date('2026-01-01T00:00:00.000Z') }).where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    await descriptorOf(w, drafter, OLD_DAEMON);
    const turn = { activeTurns: { 'turn-synthetic': { token: 'turn-synthetic', state: 'active', runtimeSessionId: 'rt-synthetic' } } };
    await db
      .update(sessionSandboxes)
      .set({ metadata: sql`coalesce(${sessionSandboxes.metadata}, '{}'::jsonb) || ${JSON.stringify(turn)}::jsonb` })
      .where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    expect(await purge.replaceBoxForViewPurge(drafter.sessionId, deps as never)).toBe('busy');
    await db
      .update(sessionSandboxes)
      .set({ metadata: sql`${sessionSandboxes.metadata} - 'activeTurns'` })
      .where(eq(sessionSandboxes.sandboxId, drafter.sessionId));
    expect(await purge.replaceBoxForViewPurge(drafter.sessionId, deps as never)).toBe('replaced');
    expect(replaced).toEqual([{ sessionId: drafter.sessionId, userId: w.owner, sandboxId: drafter.sessionId }]);
  });

  test('the decision, pure: current, stamp, restart', () => {
    const seededAt = new Date('2026-12-10T00:00:00.000Z');
    const key = 'a'.repeat(64);
    const at = (iso: string) => new Date(iso);
    expect(purge.oldDaemonViewDecision({ served: key, key, queued: false, boxCreatedAt: at('2026-12-01T00:00:00.000Z'), seededAt })).toBe('current');
    expect(purge.oldDaemonViewDecision({ served: null, key, queued: false, boxCreatedAt: at('2026-12-11T00:00:00.000Z'), seededAt })).toBe('stamp');
    expect(purge.oldDaemonViewDecision({ served: null, key, queued: false, boxCreatedAt: at('2026-12-09T00:00:00.000Z'), seededAt })).toBe('restart');
    expect(purge.oldDaemonViewDecision({ served: 'b'.repeat(64), key, queued: false, boxCreatedAt: at('2026-12-11T00:00:00.000Z'), seededAt })).toBe('restart');
    expect(purge.oldDaemonViewDecision({ served: key, key, queued: true, boxCreatedAt: at('2026-12-11T00:00:00.000Z'), seededAt })).toBe('restart');
  });
});

