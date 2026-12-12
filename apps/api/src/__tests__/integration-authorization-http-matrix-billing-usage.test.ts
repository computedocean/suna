import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const reads: Record<string, object> = {
  'usage.get': { data: { total_input_tokens: 0, total_output_tokens: 0, total_cached_tokens: 0, total_cache_write_tokens: 0, total_cost: 0, count: 0 } },
  'usage.session_costs.list': { sessions: [], total: 0, offset: 0, next_offset: null, reconciliation: { total_cost: 0, request_count: 0 } },
  'usage.cost_by_project.list': { projects: [], total: 0 },
  'usage.cost_summary.get': { totals: { total_cost: 0 }, previous: { total_cost: 0 }, models: [], members: [] },
};
registerAuthorizationMatrix('billing-usage', Object.fromEntries(Object.entries(reads).map(([operation, output]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request(operation);
    const allowed = cell.caller === 'person' && cell.role !== 'none';
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    const body = await response.json();
    if (allowed) expect(body).toMatchObject(output);
    else if (cell.sessionCaller) expect(body).toMatchObject(operation === 'usage.get'
      ? { code: 'credential_fence_refused', check: 'person-route' }
      : { code: 'operation_not_for_agents', operation });
  },
])));
