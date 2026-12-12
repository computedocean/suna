import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Expected outputs come from the route contracts, not the operation registry.
const reads: Record<string, (cell: AuthorizationMatrixCell, body: unknown) => void> = {
  'accounts.get': (cell, body) => expect(body).toMatchObject({ account_id: cell.accountId, workspace_id: cell.projectId, project_count: 1,
    role: cell.role === 'owner' ? 'owner' : 'member' }),
  'tokens.list': (_cell, body) => {
    expect(body).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'fixture-person', project_id: null, status: 'active', scope: 'full' })]));
    expect(JSON.stringify(body)).not.toContain('secret_key');
  },
  'oauth.provider_logins.list': (_cell, body) => expect(body).toEqual({ items: [] }),
};

registerAuthorizationMatrix('identity-reads', Object.fromEntries(Object.entries(reads).map(([operation, assertOutput]) => [
  operation,
  async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request(operation);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const roleDenied = operation === 'oauth.provider_logins.list' && cell.caller === 'my-kortix' && cell.role === 'member';
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
          ? { state: 'cancelled' }
          : roleDenied ? { state: 'error', outcome: { status: 'error', message: expect.stringContaining('project_role_insufficient') } }
            : { state: 'ok', outcome: { status: 'ok', upstream_status: 200 } });
      }
    } else {
      const denied = cell.caller === 'service-account' || cell.role === 'none'
        || (operation === 'oauth.provider_logins.list' && (cell.caller === 'person' || cell.caller === 'my-kortix') && cell.role === 'member');
      expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(denied ? 403 : 200);
      if (!denied) assertOutput(cell, await response.json());
      else expect(await response.json()).toMatchObject({ error: expect.anything() });
    }
  },
])));
