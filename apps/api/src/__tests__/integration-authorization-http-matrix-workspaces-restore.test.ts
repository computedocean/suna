import { expect } from 'bun:test';
import { accountDeletionRequests } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('workspaces-restore', {
  'workspaces.restore': async cell => {
    // Model a pending local close directly. No close handler, subscription,
    // provider, running worker or remote deletion is involved.
    const [request] = await db.insert(accountDeletionRequests).values({ accountId: cell.accountId, userId: cell.userId, status: 'pending', reason: 'workspace_deleted', scheduledFor: new Date(Date.now() + 86400000).toISOString() }).returning({ id: accountDeletionRequests.id });
    if (!request) throw new Error('Pending local deletion fixture was not inserted');
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { status: 'archived' });
    const response = await cell.request('workspaces.restore');
    const allowed = cell.caller === 'person' && cell.role === 'owner';
    expect(response.status).toBe(allowed ? 200 : cell.sessionCaller ? 401 : 404);
    if (allowed) expect(await response.json()).toMatchObject({ workspace_id: cell.projectId, state: 'active' });
    else if (cell.sessionCaller) {
      // Archiving invalidates workspace-bound session credentials before the
      // operation gate; a personal key remains the way to restore.
      expect(await response.json()).toMatchObject({ message: expect.stringContaining('is revoked') });
    }
    else expect(await response.json()).toEqual({ error: 'Workspace not found', code: 'workspace_not_found' });
    const [project] = await db.select({ status: projectsView.status }).from(projectsView).where(eq(projectsView.projectId, cell.projectId));
    const [deletion] = await db.select({ status: accountDeletionRequests.status }).from(accountDeletionRequests).where(eq(accountDeletionRequests.id, request.id));
    expect(project?.status).toBe(allowed ? 'active' : 'archived');
    expect(deletion?.status).toBe(allowed ? 'cancelled' : 'pending');
    await db.delete(accountDeletionRequests).where(eq(accountDeletionRequests.id, request.id));
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { status: 'active' });
  },
});
