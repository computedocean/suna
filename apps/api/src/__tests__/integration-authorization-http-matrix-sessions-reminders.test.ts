import { expect, mock } from 'bun:test';
import { projectSessions, projectTriggerRuntime } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// No reminder is fired, and approval resumes are never delivered to a runtime.
// eslint-disable-next-line kortix-api/projects-surface -- Disable only cloud runtime delivery.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
// eslint-disable-next-line kortix-api/projects-surface -- Reuse the valid reminder writer for a future local-only fixture.
const { insertSessionReminder, reminderSpec } = await import('../projects/lib/session-reminders');

async function reminder(cell: AuthorizationMatrixCell) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
  if (cell.sessionId) await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' })
    .where(eq(projectSessions.sessionId, sessionId));
  const id = `reminder.${crypto.randomUUID().replaceAll('-', '')}`;
  const now = new Date();
  const firstFireAt = new Date(now.getTime() + 86_400_000);
  const spec = reminderSpec({ id, sessionId, agent: cell.sessionCaller && cell.caller !== 'my-kortix' ? 'fixture-agent' : 'mykortix', now,
    draft: { prompt: 'Synthetic future reminder', name: 'Local reminder', everySeconds: null, cron: null, timezone: 'UTC', firstFireAt } });
  await insertSessionReminder({ projectId: cell.projectId, spec, createdBy: cell.userId, now, firstFireAt });
  return { sessionId, id };
}
const rows = (projectId: string, id: string) => db.select().from(projectTriggerRuntime)
  .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, id)));

async function execute(cell: AuthorizationMatrixCell, operation: string, sessionId: string, id: string, expected: object, body?: object) {
  const before = await rows(cell.projectId, id);
  const response = await cell.request(operation, { params: { sessionId, ...(operation === 'sessions.reminders.list' ? {} : { reminderId: id }) }, body });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const execution = await cell.approvalId(response, operation);
    expect(await rows(cell.projectId, id)).toEqual(before);
    expect((await cell.resolve(execution, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(execution);
      if (cell.decision === 'approve') {
        expect(await cell.held(execution)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(execution);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
        return true;
      }
      expect(await cell.held(execution)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toMatchObject(expected);
      return true;
    }
    expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  expect(await rows(cell.projectId, id)).toEqual(before);
  return false;
}

registerAuthorizationMatrix('sessions-reminders', {
  'sessions.reminders.list': async cell => {
    const { sessionId, id } = await reminder(cell);
    const allowed = await execute(cell, 'sessions.reminders.list', sessionId, id, { reminders: expect.arrayContaining([expect.objectContaining({ id, session_id: sessionId, prompt: 'Synthetic future reminder', state: 'active' })]) });
    if (allowed) expect((await rows(cell.projectId, id))[0]).toMatchObject({ enabled: true, sessionId });
  },
  'sessions.reminders.get': async cell => {
    const { sessionId, id } = await reminder(cell);
    await execute(cell, 'sessions.reminders.get', sessionId, id, { id, session_id: sessionId, name: 'Local reminder', prompt: 'Synthetic future reminder', state: 'active', scheduling: { paused: false } });
  },
  'sessions.reminders.update': async cell => {
    const { sessionId, id } = await reminder(cell);
    const allowed = await execute(cell, 'sessions.reminders.update', sessionId, id, { id, state: 'paused', enabled: false }, { enabled: false });
    expect((await rows(cell.projectId, id))[0]?.enabled).toBe(!allowed);
  },
  'sessions.reminders.delete': async cell => {
    const { sessionId, id } = await reminder(cell);
    const allowed = await execute(cell, 'sessions.reminders.delete', sessionId, id, { ok: true });
    expect(await rows(cell.projectId, id)).toHaveLength(allowed ? 0 : 1);
  },
}, { metadata: { experimental: { reminders: true } } });
