import { afterAll, expect } from 'bun:test';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Billing is enabled only inside this isolated suite; these routes read the local ledger.
const previousBilling = config.KORTIX_BILLING_INTERNAL_ENABLED;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
afterAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = previousBilling; });

const reads: Record<string, object> = {
  'billing.transactions.list': { transactions: [], pagination: { total: 0, limit: 50, offset: 0, has_more: false } },
  'billing.transactions.summary.get': { totalCredits: 0, totalDebits: 0, count: 0 },
  'billing.credit_usage.list': { records: [], count: 0 },
  'billing.credit_breakdown.get': { total: 0, expiring: 0, non_expiring: 0, daily: 0 },
  'billing.usage_history.get': { totalCredits: 0, totalDebits: 0, count: 0 },
  'billing.auto_topup.settings.get': { enabled: true, threshold: 1, amount: 5, disabled_reason: null, last_failure_reason: null, last_failure_at: null },
  'billing.auto_topup.setup_status.get': { has_payment_method: false, has_default_payment_method: false, payment_method_source: null },
};

async function ledgerRead(cell: AuthorizationMatrixCell, operation: string, output: object) {
  // Use the credential's bound account, including the standalone service account.
  const response = await cell.request(operation);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
        ? { state: 'cancelled' }
        : { state: 'ok', outcome: { upstream_status: 200, output_preview: expect.stringContaining('"status":200') } });
    }
  } else {
    // The standalone SA has a project member role, not an account billing role.
    const allowed = cell.caller !== 'service-account' && (cell.role !== 'none' || ['named-agent', 'child', 'cron'].includes(cell.caller));
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toEqual(output);
  }
}

registerAuthorizationMatrix('billing-ledger', Object.fromEntries(Object.entries(reads).map(([operation, output]) => [
  operation, (cell: AuthorizationMatrixCell) => ledgerRead(cell, operation, output),
])));
