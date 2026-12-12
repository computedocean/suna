import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertBillingGatewayRead } from './helpers/billing-gateway-read-contract';

const reads: Record<string, object> = {
  'custom_providers.list': { providers: [] },
  'llm_catalog.get': { models: expect.any(Object) },
  'llm_catalog.providers.list': { providers: expect.any(Array) },
  'gateway.overview.get': { window_days: 30, requests: 0, errors: 0, total_cost: 0, input_tokens: 0, output_tokens: 0 },
  'gateway.breakdown.get': { window_days: 30, models: [] },
  'gateway.series.get': { window_days: 30, series: expect.arrayContaining([expect.objectContaining({ requests: 0, cost: 0 })]) },
};

registerAuthorizationMatrix('billing-gateway-reads', Object.fromEntries(Object.entries(reads).map(([operation, output]) => [
  operation, (cell: AuthorizationMatrixCell) => assertBillingGatewayRead(cell, operation, output),
])));
