import { afterAll, expect } from 'bun:test';
import { createAccountToken } from '../repositories/account-tokens';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The manifest read uses the existing local bare-Git fixture, never a service.
const upstream = createLocalGitUpstream('identity-keys', { 'kortix.yaml': 'agents:\n  fixture-agent:\n    mode: primary\n' });
afterAll(() => upstream.remove());

registerAuthorizationMatrix('identity-keys', {
  'keys.list': async (cell: AuthorizationMatrixCell) => {
    const target = await createAccountToken({ accountId: cell.accountId, userId: cell.userId, projectId: cell.projectId, name: 'synthetic-visible-key' });
    const response = await cell.request('keys.list');
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'keys.list' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'keys.list');
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : { state: 'ok', outcome: { status: 'ok', upstream_status: 200 } });
      }
    } else {
      const allowed = cell.caller !== 'service-account' && cell.role !== 'none';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        const body = await response.json();
        const canManage = cell.caller === 'person' && cell.role === 'owner';
        expect(body).toMatchObject({ can_manage_principals: canManage, bots: [],
          keys: [expect.objectContaining({ key_id: target.tokenId, name: target.name, acts_as: { type: 'me', name: null, service_account_id: null }, status: 'active' })],
          agents: canManage ? [{ name: 'fixture-agent' }] : [],
        });
        expect(body.keys[0]).not.toHaveProperty('secret_key');
      } else expect(await response.json()).toMatchObject({ error: expect.anything() });
    }
  },
}, { repoUrl: upstream.repoUrl });
