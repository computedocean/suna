import { afterAll, expect } from 'bun:test';
import { personDeletionRequests } from '@kortix/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const graceMs = 14 * 86_400_000;
const users: string[] = [];
afterAll(async () => {
  await db.delete(personDeletionRequests).where(inArray(personDeletionRequests.userId, users));
});
const rows = (userId: string) => db.select().from(personDeletionRequests).where(eq(personDeletionRequests.userId, userId));
const pending = async (userId: string) => {
  users.push(userId);
  await db.insert(personDeletionRequests).values({ userId, scheduledFor: new Date(Date.now() + graceMs), status: 'pending' });
};

registerAuthorizationMatrix('identity-deletion-state', {
  'account.deletion_plan.get': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('account.deletion_plan.get');
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
      return;
    }
    expect(response.status).toBe(200);
    const body = await response.json();
    const member = cell.caller === 'person' && cell.role !== 'none';
    expect(body.delete_workspaces).toEqual(member && cell.role === 'owner' ? [cell.projectId] : []);
    expect(body.leave_workspaces).toEqual(member && cell.role !== 'owner' ? [cell.projectId] : []);
    expect(body.blockers).toEqual([]);
    expect(await rows(cell.userId)).toEqual([]);
  },
  'account.deletion_status.get': async (cell: AuthorizationMatrixCell) => {
    await pending(cell.userId);
    const response = await cell.request('account.deletion_status.get');
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    } else {
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.has_pending_deletion).toBe(cell.caller === 'person');
      if (cell.caller === 'person') expect(body).toMatchObject({ can_cancel: true, deletion_scheduled_for: (await rows(cell.userId))[0]?.scheduledFor.toISOString() });
      else expect(body.can_cancel).toBe(false);
    }
    expect((await rows(cell.userId))[0]?.status).toBe('pending');
    await db.delete(personDeletionRequests).where(eq(personDeletionRequests.userId, cell.userId));
  },
  'account.deletion.request': async (cell: AuthorizationMatrixCell) => {
    users.push(cell.userId);
    const sessionId = crypto.randomUUID();
    await db.execute(sql`insert into auth.sessions (id, user_id, created_at, updated_at) values (${sessionId}::uuid, ${cell.userId}::uuid, now(), now())`);
    const started = Date.now();
    const response = await cell.request('account.deletion.request', { body: { reason: 'Synthetic local contract' } });
    const finished = Date.now();
    const allowed = cell.caller === 'person' && cell.role !== 'none';
    expect(response.status).toBe(allowed ? 200 : cell.caller === 'person' ? 409 : 403);
    const body = await response.json();
    if (allowed) {
      expect(body).toMatchObject({ success: true, can_cancel: true, grace_period_days: 14 });
      const [row] = await rows(cell.userId);
      if (!row) throw new Error('Expected a persisted deletion request');
      expect(row.status).toBe('pending');
      expect(row.scheduledFor.getTime()).toBeGreaterThanOrEqual(started + graceMs);
      expect(row.scheduledFor.getTime()).toBeLessThanOrEqual(finished + graceMs);
      expect(row.scheduledFor.toISOString()).toBe(body.deletion_scheduled_for);
      expect(await db.execute(sql`select id from auth.sessions where id = ${sessionId}::uuid`)).toHaveLength(0);
    } else {
      expect(await rows(cell.userId)).toEqual([]);
      expect(await db.execute(sql`select id from auth.sessions where id = ${sessionId}::uuid`)).toHaveLength(1);
    }
  },
  'account.deletion.cancel': async (cell: AuthorizationMatrixCell) => {
    // The earlier request operation may have created this row.
    await db.delete(personDeletionRequests).where(eq(personDeletionRequests.userId, cell.userId));
    await pending(cell.userId);
    const otherUserId = crypto.randomUUID();
    await pending(otherUserId);
    const otherBefore = await rows(otherUserId);
    expect(otherBefore).toMatchObject([{ userId: otherUserId, status: 'pending' }]);
    const response = await cell.request('account.deletion.cancel');
    expect(response.status).toBe(cell.caller === 'person' ? 200 : cell.sessionCaller ? 403 : 400);
    if (cell.caller === 'person') expect(await response.json()).toEqual({ success: true, message: 'Account deletion cancelled' });
    expect((await rows(cell.userId))[0]?.status).toBe(cell.caller === 'person' ? 'cancelled' : 'pending');
    expect(await rows(otherUserId)).toEqual(otherBefore);
  },
});
