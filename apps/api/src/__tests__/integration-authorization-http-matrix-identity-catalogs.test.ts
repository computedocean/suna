import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('identity-catalogs', {
  'accounts.list': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('accounts.list');
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(cell.caller === 'service-account' || cell.role === 'none' ? [] : [expect.objectContaining({
        account_id: cell.accountId, workspace_id: cell.projectId, account_role: cell.role === 'owner' ? 'owner' : 'member',
      })]);
    }
  },
  'accounts.tokens.list': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('accounts.tokens.list', { query: { account_id: cell.accountId, mine: 'true' } });
    expect(response.status).toBe(cell.caller === 'person' && cell.role !== 'none' ? 200 : 403);
    if (cell.caller === 'person' && cell.role !== 'none') expect(await response.json()).toEqual([
      expect.objectContaining({ name: 'fixture-person', project_id: null, status: 'active' }),
    ]);
    else if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    else expect(await response.json()).toMatchObject({ error: expect.anything() });
  },
  'cli_tokens.list': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('cli_tokens.list');
    const allowed = cell.caller !== 'service-account' && cell.role !== 'none'
      && (cell.caller !== 'person' && cell.caller !== 'my-kortix' || cell.role === 'owner' || cell.role === 'manager');
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'cli_tokens.list' });
    } else if (cell.sessionCaller) {
      const id = await cell.approvalId(response, 'cli_tokens.list');
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : allowed ? { state: 'ok', outcome: { status: 'ok' } }
            : { state: 'error', outcome: { status: 'error', message: expect.stringContaining('project_role_insufficient') } });
      }
    } else {
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual({ session_tokens: cell.caller === 'person' ? 0 : 1, items: [] });
      else expect(await response.json()).toMatchObject({ error: expect.anything() });
    }
  },
});
