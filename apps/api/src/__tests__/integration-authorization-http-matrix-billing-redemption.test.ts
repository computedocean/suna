import { afterAll, expect } from 'bun:test';
import { creditAccounts, creditCodes, creditCodeRedemptions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
const previousBilling = config.KORTIX_BILLING_INTERNAL_ENABLED;
config.KORTIX_BILLING_INTERNAL_ENABLED = true;
afterAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = previousBilling; });
registerAuthorizationMatrix('billing-redemption', {
  'billing.credit_codes.redeem': async (cell: AuthorizationMatrixCell) => {
    const code = `MATRIX_${crypto.randomUUID().replaceAll('-', '').toUpperCase()}`;
    const [row] = await db.insert(creditCodes).values({ code, amountUsd: '3.00' }).returning();
    if (!row) throw new Error('Missing local credit code');
    await db.insert(creditAccounts).values({ accountId: cell.accountId });
    try {
      const response = await cell.request('billing.credit_codes.redeem', { body: { code } });
      const allowed = cell.caller === 'person' && cell.role === 'owner';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) expect(await response.json()).toEqual({ code, amount_usd: 3, balance: 3 });
      expect(await db.select({ accountId: creditCodeRedemptions.accountId }).from(creditCodeRedemptions).where(eq(creditCodeRedemptions.codeId, row.codeId))).toEqual(allowed ? [{ accountId: cell.accountId }] : []);
      const [balance] = await db.select({ balance: creditAccounts.balance }).from(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
      expect(Number(balance?.balance)).toBe(allowed ? 3 : 0);
    } finally {
      await db.delete(creditCodes).where(eq(creditCodes.codeId, row.codeId));
      await db.delete(creditAccounts).where(eq(creditAccounts.accountId, cell.accountId));
    }
  },
});
