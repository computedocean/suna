import { expect } from 'bun:test';
import { serviceAccounts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('identity-self', {
  'me.get': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('me.get');
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'me.get' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'me.get');
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : { state: 'ok', outcome: { upstream_status: 200 } });
      }
    } else {
      expect(response.status).toBe(200);
      const body = await response.json();
      if (cell.caller === 'service-account') {
        const [service] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
          .where(eq(serviceAccounts.accountId, cell.accountId));
        expect(service).toBeDefined();
        expect(body).toMatchObject({ user_id: service?.id, email: '', accounts: [], token_context: { auth_type: 'service_account', session_id: null, agent: null } });
      } else {
        expect(body).toMatchObject({ user_id: cell.userId, email: `${cell.userId}@example.test`, token_context: {
          auth_type: 'pat', workspace_id: cell.sessionCaller ? cell.projectId : null,
          session_id: cell.sessionId, agent: cell.sessionCaller ? cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent' : null,
        } });
        expect(body.accounts).toEqual(cell.role === 'none' ? [] : [expect.objectContaining({ account_id: cell.accountId, workspace_id: cell.projectId, role: cell.role === 'owner' ? 'owner' : 'member' })]);
        expect(body.token_context.token_id).toEqual(expect.any(String));
      }
      expect(body).not.toHaveProperty('secret_key');
    }
  },
});
