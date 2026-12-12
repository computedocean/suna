import { expect } from 'bun:test';
import { notificationWatchers, projectSessions, projectSessionUserStates } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

async function target(cell: AuthorizationMatrixCell) {
  const sessionId = crypto.randomUUID();
  await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
  return sessionId;
}

async function personal(cell: AuthorizationMatrixCell, operation: string, sessionId: string, body?: object) {
  const response = await cell.request(operation, { params: { sessionId }, body });
  // The exposure gate refuses session credentials before role/policy checks.
  // Standalone service accounts reach the handler, which requires a person.
  const allowed = cell.caller === 'person' && cell.role !== 'none';
  expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(allowed ? 200 : 403);
  const output = await response.json();
  if (!allowed) {
    if (cell.sessionCaller) {
      expect(output).toMatchObject({ code: 'operation_not_for_agents', operation });
      expect(output.message ?? output.error).toBe(`"${operation}" is for people only. Ask a person in the workspace to do it.`);
    } else expect(output.message ?? output.error).toBe(cell.caller === 'person'
      ? 'You do not have access to this workspace'
      : operation.startsWith('sessions.watch.') ? 'Only a person can follow a session' : 'Only a person can pin or archive a session');
  }
  return { allowed, output };
}

registerAuthorizationMatrix('sessions-personal', {
  'sessions.watch.get': async cell => {
    const sessionId = await target(cell);
    const { allowed, output } = await personal(cell, 'sessions.watch.get', sessionId);
    if (allowed) expect(output).toEqual({ watching: true });
  },
  'sessions.watch.set': async cell => {
    const sessionId = await target(cell);
    const { allowed, output } = await personal(cell, 'sessions.watch.set', sessionId, { watching: false });
    const rows = await db.select({ user: notificationWatchers.userId, muted: notificationWatchers.muted })
      .from(notificationWatchers).where(eq(notificationWatchers.sessionId, sessionId));
    expect(rows).toEqual(allowed ? [{ user: cell.userId, muted: true }] : []);
    if (allowed) {
      expect(output).toEqual({ watching: false });
      expect(await (await cell.request('sessions.watch.get', { params: { sessionId } })).json()).toEqual({ watching: false });
    }
  },
  'sessions.pin.set': async cell => {
    const sessionId = await target(cell);
    const { allowed, output } = await personal(cell, 'sessions.pin.set', sessionId, { pinned: true });
    const rows = await db.select().from(projectSessionUserStates).where(and(eq(projectSessionUserStates.sessionId, sessionId), eq(projectSessionUserStates.userId, cell.userId)));
    expect(rows).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(output).toEqual({ pinned_at: rows[0]?.pinnedAt?.toISOString(), archived_at: null });
      expect(rows[0]?.pinnedAt).toBeInstanceOf(Date);
    }
  },
  'sessions.archive.set': async cell => {
    const sessionId = await target(cell);
    const { allowed, output } = await personal(cell, 'sessions.archive.set', sessionId, { archived: true });
    const rows = await db.select().from(projectSessionUserStates).where(and(eq(projectSessionUserStates.sessionId, sessionId), eq(projectSessionUserStates.userId, cell.userId)));
    expect(rows).toHaveLength(allowed ? 1 : 0);
    if (allowed) {
      expect(output).toEqual({ pinned_at: null, archived_at: rows[0]?.archivedAt?.toISOString() });
      expect(rows[0]?.archivedAt).toBeInstanceOf(Date);
    }
  },
});
