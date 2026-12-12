import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertBillingGatewayRead } from './helpers/billing-gateway-read-contract';

const reads: Record<string, object> = {
  'gateway.sessions.list': { window_days: 30, sessions: [] },
  'gateway.sources.list': { window_hours: 24, sources: [], total: { requests: 0, cost: 0 } },
  'gateway.usage.list': { groups: [], totals: { requests: 0 }, next_cursor: null },
  'gateway.budgets.list': { project_spend: { cost: 0, requests: 0 }, budgets: [], members: [], groups: [] },
  'gateway.logs.list': { logs: [], next_offset: null },
  'gateway.logs.facets.list': { models: [], providers: [], error_codes: [], sessions: [] },
  'gateway.errors.list': { window_days: 30, errors: [] },
};

registerAuthorizationMatrix('billing-gateway-usage-reads', Object.fromEntries(Object.entries(reads).map(([operation, output]) => [
  operation, (cell: AuthorizationMatrixCell) => assertBillingGatewayRead(cell, operation, output),
])));
