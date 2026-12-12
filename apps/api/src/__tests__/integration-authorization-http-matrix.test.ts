import { expect } from 'bun:test';
import { registerAuthorizationMatrix, requireRegisteredRequest, type AuthorizationMatrixCell, type Caller, type Role } from './helpers/authorization-http-matrix';

// The registry supplies method, route and family, not the expected result.
// This table names valid synthetic workspace reads and their positive controls.
const reads: Record<string, (caller: Caller, role: Role) => object> = {
  'workspaces.get': (caller, role) => ({ role: caller === 'person' || caller === 'my-kortix' ? role : 'member' }),
  'model_access.get': () => ({ disabledProviders: ['anthropic'], disabledModels: [], enforced: true }),
  'sandbox_provider.transition.get': () => ({ active_provider: null, latest: null, history: [] }),
  'settings.region.get': () => ({ region: 'eu', regions: expect.arrayContaining([expect.objectContaining({ id: 'eu' })]) }),
  'triggers.scheduling_state.get': () => ({ paused: true, account_paused: false, project_paused: true }),
};
const contracts = Object.fromEntries(Object.entries(reads).map(([operation, output]) => [
  operation,
    async (cell: AuthorizationMatrixCell) => {
      const { caller, role, policy, sessionCaller, decision, resolve, held, runHeldCall, approvalId, request } = cell;
      if (operation === 'workspaces.get' && caller === 'person' && role === 'owner' && policy === 'allow') {
        const missing = `${operation} must execute its registered HTTP operation`;
        await expect(requireRegisteredRequest(cell, operation, async () => {})).rejects.toThrow(missing);
        await expect(requireRegisteredRequest(cell, operation, async ({ request: probe }) => {
          await expect(probe(operation, { query: { notARegistryParameter: 'example' } })).rejects.toThrow('notARegistryParameter');
        })).rejects.toThrow(missing);
      }
      const read = await request(operation);
      // Person bearer and standalone service account do not run agent policy.
      if (sessionCaller && policy === 'deny') {
        expect(read.status, operation).toBe(403);
        expect(await read.json()).toMatchObject({ code: 'policy_block', operation });
      } else if (sessionCaller && policy.startsWith('ask')) {
        const id = await approvalId(read, operation);
        expect(await held(id)).toMatchObject({ state: 'held' });
        expect((await resolve(id, decision)).status, operation).toBe(role === 'none' ? 403 : 200);
        if (role !== 'none') {
          await runHeldCall(id);
          expect(await held(id), operation).toMatchObject(decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
        }
      } else {
        // A standalone service account uses its own explicit member grant.
        expect(read.status, operation).toBe(role === 'none' && caller !== 'service-account' ? 403 : 200);
        const body = await read.json();
        if (read.status === 200) expect(body, operation).toMatchObject(output(caller, role));
        else expect(body.message ?? body.error, operation).toBe('You do not have access to this workspace');
      }
    },
]));

registerAuthorizationMatrix('workspace-reads', contracts, {
  metadata: { region: 'eu', model_access: { disabledProviders: ['anthropic'], disabledModels: [] }, triggers_paused: true },
});
