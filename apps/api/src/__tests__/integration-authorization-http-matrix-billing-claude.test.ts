import { expect, mock } from 'bun:test';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// No Claude binary, OAuth exchange, remote account or credential storage runs.
const flows = await import('../projects/claude-subscription/flows');
const calls: Array<{ operation: string; accountId: string; userId: string }> = [];
const flowId = crypto.randomUUID();
const secretId = crypto.randomUUID();
const expires = '2030-01-01T00:00:00.000Z';
mock.module('../projects/claude-subscription/flows', () => ({
  ...flows,
  startClaudeLogin: async (who: { accountId: string; userId: string }) => {
    calls.push({ operation: 'claude_subscription.login.start', accountId: who.accountId, userId: who.userId });
    return { flowId, authorizeUrl: 'https://example.test/authorize', expiresAt: expires };
  },
  completeClaudeLogin: async (who: { accountId: string; userId: string; flowId: string; code: string }) => {
    expect(who.flowId).toBe(flowId);
    expect(who.code).toBe('synthetic-code');
    calls.push({ operation: 'claude_subscription.login.complete', accountId: who.accountId, userId: who.userId });
    return { secretId };
  },
  storeClaudeAccount: async (who: { accountId: string; userId: string; token: string }) => {
    expect(who.token).toBe(`sk-ant-oat01-${'x'.repeat(24)}`);
    calls.push({ operation: 'claude_subscription.token.set', accountId: who.accountId, userId: who.userId });
    return secretId;
  },
  cancelClaudeLogins: async (accountId: string, userId: string) => {
    calls.push({ operation: 'claude_subscription.delete', accountId, userId });
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const contracts: Record<string, { body?: object; output: object; adapter: boolean }> = {
  'claude_subscription.get': { output: { connected: false, accounts: 0 }, adapter: false },
  'claude_subscription.login.start': { body: {}, output: { flow_id: flowId, authorize_url: 'https://example.test/authorize', expires_at: expires }, adapter: true },
  'claude_subscription.login.complete': { body: { flow_id: flowId, code: 'synthetic-code' }, output: { connected: true, secret_id: secretId }, adapter: true },
  'claude_subscription.token.set': { body: { token: `sk-ant-oat01-${'x'.repeat(24)}` }, output: { connected: true, secret_id: secretId }, adapter: true },
  'claude_subscription.delete': { output: { connected: false, accounts: 0 }, adapter: true },
};
registerAuthorizationMatrix('billing-claude', Object.fromEntries(Object.entries(contracts).map(([operation, contract]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const response = await cell.request(operation, { body: contract.body });
    const allowed = cell.caller === 'person' && cell.role !== 'none';
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toEqual(contract.output);
    else if (cell.sessionCaller && ['claude_subscription.get', 'claude_subscription.login.complete', 'claude_subscription.delete'].includes(operation)) {
      expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation });
    } else if (cell.caller === 'service-account') expect(await response.json()).toMatchObject({ code: 'person_required' });
    expect(calls.slice(before)).toEqual(allowed && contract.adapter ? [{ operation, accountId: cell.accountId, userId: cell.userId }] : []);
  },
])));
