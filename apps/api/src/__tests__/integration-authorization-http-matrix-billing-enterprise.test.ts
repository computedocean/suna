import { afterAll, expect, mock } from 'bun:test';
import { config } from '../config';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const sales = await import('../billing/services/enterprise-sales');
const calls: Array<{ accountId: string; signal: string; note: string | null }> = [];
mock.module('../billing/services/enterprise-sales', () => ({ ...sales, notifySales: async (input: { accountId: string; signal: string; note?: string | null }) => {
  calls.push({ accountId: input.accountId, signal: input.signal, note: input.note ?? null });
  return true;
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const previousBilling = config.KORTIX_BILLING_INTERNAL_ENABLED;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
afterAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = previousBilling; });
registerAuthorizationMatrix('billing-enterprise', {
  'billing.enterprise.contact': async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request('billing.enterprise.contact', { body: { note: 'Synthetic local inquiry' } });
    const allowed = cell.caller === 'person' && cell.role !== 'none';
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toEqual({ sent: true });
    else if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'billing.enterprise.contact' });
    expect(calls.slice(before)).toEqual(allowed ? [{ accountId: cell.accountId, signal: 'contact', note: 'Synthetic local inquiry' }] : []);
  },
});
