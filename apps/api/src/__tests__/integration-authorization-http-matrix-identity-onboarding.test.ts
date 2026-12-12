import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('identity-onboarding', {
  'onboarding.update': async (cell: AuthorizationMatrixCell) => {
    const stored = async () => (await db.select({ metadata: projectsView.metadata }).from(projectsView)
      .where(eq(projectsView.projectId, cell.projectId)))[0]?.metadata;
    const before = await stored();
    const response = await cell.request('onboarding.update', { body: { completed: true } });
    const personMayWrite = cell.role === 'owner' || cell.role === 'manager';
    let wrote = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'onboarding.update' });
    } else if (cell.sessionCaller) {
      // Administration writes ask by default, even with no explicit Ask rule.
      const id = await cell.approvalId(response, 'onboarding.update');
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(await stored()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const allowed = cell.caller !== 'my-kortix' || personMayWrite;
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : allowed ? { state: 'ok', outcome: { status: 'ok', upstream_status: 200 } }
            : { state: 'error', outcome: { status: 'error', message: expect.stringContaining('project_role_insufficient') } });
        wrote = cell.decision === 'approve' && allowed;
      }
    } else {
      const allowed = cell.caller === 'person' && personMayWrite;
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toMatchObject({ workspace_id: cell.projectId, metadata: { onboarding_completed_at: expect.any(String) } });
      else expect(await response.json()).toMatchObject({ error: expect.anything() });
      wrote = allowed;
    }
    if (wrote) expect(await stored()).toMatchObject({ onboarding_completed_at: expect.any(String) });
    else expect(await stored()).toEqual(before);
  },
});
