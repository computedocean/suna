import { expect } from 'bun:test';
import { changeRequests, connectorProjectPolicies, serviceAccounts } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { repository, check, cr, upstream, reader } from './helpers/authorization-git-fixture';

// Separate projects prevent a preceding merge's asynchronous manifest sync from
// racing the independent connection-policy and post-approval authority checks.
registerAuthorizationMatrix('git-current-authority', {
  'git.connection.get': async cell => {
    await repository(cell);
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: '' });
    await check(cell, 'git.connection.get', {}, reader(cell), body => { expect(body).toMatchObject({ state: 'not_connected' }); });
    if (['named-agent', 'my-kortix'].includes(cell.caller) && cell.role === 'manager' && cell.policy === 'ask-approve') {
      await db.delete(connectorProjectPolicies).where(and(eq(connectorProjectPolicies.projectId, cell.projectId), eq(connectorProjectPolicies.match, 'kortix.change_requests.update')));
      await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: 'kortix.change_requests.update', action: 'require_approval', position: 0 });
    }
    if (cell.caller === 'named-agent' && cell.role === 'manager' && cell.policy === 'ask-approve') {
      const before = await cr(cell);
      const execution = await cell.approvalId(await cell.request('change_requests.update', { params: { crId: '233' }, body: { title: 'Must not land after demotion' } }), 'change_requests.update');
      expect((await cell.resolve(execution, 'approve')).status).toBe(200);
      const [agent] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
      if (!agent) throw new Error('No governed identity');
      await db.execute(sql`update kortix.role_assignments set role_id = (select role_id from kortix.roles where account_id is null and key = 'member' and scope_type = 'project')
        where account_id = ${cell.accountId} and principal_type = 'service_account' and principal_id = ${agent.id} and scope_type = 'project' and scope_id = ${cell.projectId}::uuid`);
      invalidateIamCacheForUser(agent.id);
      await cell.runHeldCall(execution);
      expect(await cell.held(execution)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      expect((await db.select().from(changeRequests).where(eq(changeRequests.crId, before.crId)))[0]).toEqual(before);
    }
    if (cell.caller === 'my-kortix' && cell.role === 'manager' && cell.policy === 'ask-approve') {
      // Approval is not a permanent person grant: offboarding between the
      // decision and dispatch must stop the approved call.
      const before = await cr(cell);
      const execution = await cell.approvalId(await cell.request('change_requests.update', { params: { crId: '233' }, body: { title: 'Must not land after offboarding' } }), 'change_requests.update');
      expect((await cell.resolve(execution, 'approve')).status).toBe(200);
      await cell.revoke();
      invalidateIamCacheForUser(cell.userId);
      await cell.runHeldCall(execution);
      expect(await cell.held(execution)).toMatchObject({ state: 'refused', outcome: { status: 'refused', reason: 'caller_revoked' } });
      expect((await db.select().from(changeRequests).where(eq(changeRequests.crId, before.crId)))[0]).toEqual(before);
    }
  },
}, { repoUrl: upstream.repoUrl });
