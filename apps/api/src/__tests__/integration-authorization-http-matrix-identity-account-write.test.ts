import { expect, mock } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { accountsView, projectsView } from '../workspaces/rows';

// The manifest commit is local and inert; account/project writes remain real.
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the manifest persistence adapter, not the account/project rename orchestration.
const manifest = await import('../projects/lib/manifest-project-name');
const writes: Array<{ projectId: string; name: string }> = [];
mock.module('../projects/lib/manifest-project-name', () => ({ ...manifest,
  commitProjectName: async (project: { projectId: string }, name: string) => {
    writes.push({ projectId: project.projectId, name });
    return { ok: true };
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const update = 'accounts.update';
const accountName = async (id: string) => (await db.select({ name: accountsView.name }).from(accountsView).where(eq(accountsView.accountId, id)))[0]?.name;
const projectName = async (id: string) => (await db.select({ name: projectsView.name }).from(projectsView).where(eq(projectsView.projectId, id)))[0]?.name;

registerAuthorizationMatrix('identity-account-write', {
  [update]: async cell => {
    const oldAccount = await accountName(cell.accountId);
    const oldProject = await projectName(cell.projectId);
    const name = `Rename ${crypto.randomUUID().slice(0, 12)}`;
    const before = writes.length;
    const response = await cell.request(update, { params: { workspaceId: cell.accountId }, body: { name } });
    let changed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: update });
    } else if (cell.sessionCaller) {
      // The default policy holds account administration writes.
      const id = await cell.approvalId(response, update);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(await accountName(cell.accountId)).toBe(oldAccount);
      expect(await projectName(cell.projectId)).toBe(oldProject);
      expect(writes).toHaveLength(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        changed = cell.decision === 'approve' && (cell.caller !== 'my-kortix' || cell.role === 'owner');
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : changed ? { state: 'ok', outcome: { status: 'ok', upstream_status: 200 } }
            : { state: 'error', outcome: { status: 'error' } });
      }
    } else {
      changed = cell.caller === 'person' && cell.role === 'owner';
      expect(response.status).toBe(changed ? 200 : 403);
      if (changed) expect(await response.json()).toMatchObject({ account_id: cell.accountId, workspace_id: cell.projectId, name });
    }
    expect(await accountName(cell.accountId)).toBe(changed ? name : oldAccount);
    expect(await projectName(cell.projectId)).toBe(changed ? name : oldProject);
    expect(writes.slice(before)).toEqual(changed ? [{ projectId: cell.projectId, name }] : []);
  },
});
