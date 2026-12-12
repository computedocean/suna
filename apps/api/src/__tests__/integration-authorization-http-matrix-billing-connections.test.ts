import { expect, mock } from 'bun:test';
import { accountSecretResources } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const subscriptions = await import('../llm-gateway/subscription-usage');
const calls: string[] = [];
const usage = { windows: [{ id: 'five_hour', window_minutes: 300, used_percent: 12, resets_at: null }], limited: false, observed_at: '2026-12-01T00:00:00.000Z', source: 'usage_endpoint' as const };
mock.module('../llm-gateway/subscription-usage', () => ({ ...subscriptions, refreshSubscriptionUsage: async (row: typeof accountSecretResources.$inferSelect) => {
  calls.push(row.secretId);
  return usage;
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
registerAuthorizationMatrix('billing-connections', {
  'subscription_connections.list': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('subscription_connections.list');
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'subscription_connections.list' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'subscription_connections.list');
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
      }
    } else {
      const allowed = cell.caller !== 'service-account' && cell.role !== 'none';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual({ subscriptions: [] });
    }
  },
  'subscription_connections.usage.refresh': async (cell: AuthorizationMatrixCell) => {
    const secretId = crypto.randomUUID();
    await db.insert(accountSecretResources).values({ secretId, accountId: cell.accountId, projectId: cell.projectId, label: 'Synthetic Claude', providerId: 'claude-agent', name: 'CLAUDE_SUBSCRIPTION', valueEnc: 'inert-fixture-not-a-credential', consumer: 'llm_gateway', strategy: 'broker', accessMode: 'project', createdBy: cell.userId });
    const before = calls.length;
    try {
      const response = await cell.request('subscription_connections.usage.refresh', { params: { secretId }, query: { storage: 'account_resource' } });
      const allowed = cell.caller !== 'service-account' && cell.role !== 'none';
      let ran = false;
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'subscription_connections.usage.refresh' });
      } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
        const id = await cell.approvalId(response, 'subscription_connections.usage.refresh');
        expect(calls).toHaveLength(before);
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
          ran = cell.decision === 'approve';
        }
      } else {
        expect(response.status).toBe(allowed ? 200 : 403);
        if (allowed) expect(await response.json()).toEqual({ usage, provider_account: null });
        ran = allowed;
      }
      expect(calls.slice(before)).toEqual(ran ? [secretId] : []);
    } finally { await db.delete(accountSecretResources).where(eq(accountSecretResources.secretId, secretId)); }
  },
});
