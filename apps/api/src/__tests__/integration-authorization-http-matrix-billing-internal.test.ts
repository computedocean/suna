import { afterAll, expect, mock } from 'bun:test';
import { config } from '../config';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const previous = { billing: config.KORTIX_BILLING_INTERNAL_ENABLED, internal: Object.getOwnPropertyDescriptor(config, 'INTERNAL_SERVICE_KEY') };
if (!previous.internal) throw new Error('Missing internal service key configuration');
const internalDescriptor = previous.internal;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
Object.defineProperty(config, 'INTERNAL_SERVICE_KEY', { configurable: true, value: `matrix-internal-${crypto.randomUUID()}` });
const calls: string[] = [];
const yearly = await import('../billing/services/yearly-rotation');
mock.module('../billing/services/yearly-rotation', () => ({ ...yearly, processYearlyCreditRotation: async () => { calls.push('billing.cron.yearly_rotation.run'); return { processed: 0 }; } }));
const free = await import('../billing/services/free-tier-rotation');
mock.module('../billing/services/free-tier-rotation', () => ({ ...free, processFreeTierCreditRotation: async () => { calls.push('billing.cron.free_tier_rotation.run'); return { processed: 0 }; } }));
const access = await import('../billing/services/access-sweep');
mock.module('../billing/services/access-sweep', () => ({ ...access, runAccessSweep: async () => { calls.push('billing.cron.trial_expiry.run'); return { contractsEnded: 0, warningsSent: 0 }; } }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
afterAll(() => {
  config.KORTIX_BILLING_INTERNAL_ENABLED = previous.billing;
  Object.defineProperty(config, 'INTERNAL_SERVICE_KEY', internalDescriptor);
});
const outputs: Record<string, object> = {
  'billing.cron.yearly_rotation.run': { processed: 0 },
  'billing.cron.free_tier_rotation.run': { processed: 0 },
  'billing.cron.trial_expiry.run': { contracts_ended: 0, warnings_sent: 0 },
};
registerAuthorizationMatrix('billing-internal', Object.fromEntries(Object.entries(outputs).map(([operation, output]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const before = calls.length;
    const refused = await cell.request(operation);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'Internal cron authentication required' });
    expect(calls).toHaveLength(before);
    const accepted = await cell.request(operation, { credential: config.INTERNAL_SERVICE_KEY });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual(output);
    expect(calls.slice(before)).toEqual([operation]);
  },
])));
