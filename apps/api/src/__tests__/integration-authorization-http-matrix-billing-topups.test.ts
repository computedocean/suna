import { expect, mock } from 'bun:test';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const topups = await import('../billing/services/top-up-requests');
const calls: Array<{ accountId: string; requesterUserId: string }> = [];
mock.module('../billing/services/top-up-requests', () => ({ ...topups, requestTopUp: async (input: { accountId: string; requesterUserId: string }) => {
  calls.push({ accountId: input.accountId, requesterUserId: input.requesterUserId });
  return { notified: 1 };
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
registerAuthorizationMatrix('billing-topups', {
  'top_up_requests.create': async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request('top_up_requests.create');
    const member = cell.caller === 'person' && ['manager', 'member'].includes(cell.role);
    expect(response.status).toBe(member ? 202 : cell.caller === 'person' && cell.role === 'owner' ? 409 : 403);
    if (member) expect(await response.json()).toEqual({ notified: 1 });
    else if (cell.caller === 'person' && cell.role === 'owner') expect(await response.json()).toMatchObject({ code: 'can_manage_billing' });
    else if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'top_up_requests.create' });
    expect(calls.slice(before)).toEqual(member ? [{ accountId: cell.accountId, requesterUserId: cell.userId }] : []);
  },
});
