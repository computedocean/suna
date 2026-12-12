import { expect, mock } from 'bun:test';
import { getProjectRoutingPolicy } from '../repositories/project-routing-policies';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const routing = await import('../llm-gateway/routing');
mock.module('../llm-gateway/routing', () => ({ ...routing, resolveGatewayRoute: async () => ({ policyId: 'local', primaryModel: 'matrix/model', fallbackModels: [], fallbackOn: 'transient' }) }));
const resolution = await import('../llm-gateway/resolution/resolve-candidates');
mock.module('../llm-gateway/resolution/resolve-candidates', () => ({ ...resolution, resolveCandidates: async () => [] }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const input = { defaultModel: null, visionModel: 'matrix/vision', defaultFallback: null, rules: [], modelGenerationConfig: {} };
registerAuthorizationMatrix('billing-routing', Object.fromEntries(['gateway.routing_policy.get', 'gateway.routing_policy.set', 'gateway.routing_policy.delete', 'gateway.routing_policy.preview'].map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const initial = await getProjectRoutingPolicy(cell.projectId);
    const write = operation.endsWith('.set') || operation.endsWith('.delete');
    const response = await cell.request(operation, operation.endsWith('.set') ? { body: input } : operation.endsWith('.preview') ? { body: { requestedModel: 'matrix/model' } } : {});
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && (write || cell.policy.startsWith('ask'))) {
      const id = await cell.approvalId(response, operation);
      expect(await getProjectRoutingPolicy(cell.projectId)).toEqual(initial);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        const authorized = !write || cell.caller !== 'my-kortix' || ['owner', 'manager'].includes(cell.role);
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : authorized
          ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        if (operation.endsWith('.set') && authorized && cell.decision === 'approve') expect(await getProjectRoutingPolicy(cell.projectId)).toMatchObject({ visionModel: 'matrix/vision' });
        else expect(await getProjectRoutingPolicy(cell.projectId)).toEqual(operation.endsWith('.delete') && authorized && cell.decision === 'approve' ? null : initial);
      }
    } else {
      const allowed = write ? cell.caller !== 'service-account' && ['owner', 'manager'].includes(cell.role) : cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        const body = await response.json();
        if (operation.endsWith('.preview')) expect(body).toMatchObject({ version: 1, route: { primaryModel: 'matrix/model' }, models: [{ model: 'matrix/model', available: false }] });
        else expect(body).toMatchObject({ version: 1, project: { visionModel: operation.endsWith('.set') ? 'matrix/vision' : null } });
      }
    }
  },
])));
