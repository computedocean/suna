import { expect } from 'bun:test';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('sessions-lookup', {
  'sessions.lookup': async (cell: AuthorizationMatrixCell) => {
    const sessionId = crypto.randomUUID();
    const owner = cell.caller === 'service-account'
      ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
      : cell.userId;
    if (!owner) throw new Error('Missing local lookup owner');
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: owner, status: 'stopped', visibility: 'project', agentName: 'mykortix', metadata: { name: 'Synthetic lookup session' } });
    const before = await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    const response = await cell.request('sessions.lookup', { params: { sessionId } });
    const output = await response.json();
    if (cell.sessionCaller) {
      // This global path has no workspace segment. A workspace-bound session
      // credential is refused by the credential fence before policy dispatch.
      expect(response.status).toBe(403);
      expect(output).toMatchObject({ code: 'credential_fence_refused', status: 403 });
    } else if (cell.role === 'none' && cell.caller !== 'service-account') {
      // The row exists, but global lookup deliberately conceals inaccessible
      // rows; unlike the workspace path, the membership refusal is a 404.
      expect(response.status).toBe(404);
      expect(output).toEqual({ error: 'Not found' });
    } else {
      expect(response.status).toBe(200);
      expect(output).toMatchObject({ session_id: sessionId, project_id: cell.projectId, agent_name: 'mykortix', name: 'Synthetic lookup session', visibility: 'project' });
    }
    expect(await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId))).toEqual(before);
  },
});
