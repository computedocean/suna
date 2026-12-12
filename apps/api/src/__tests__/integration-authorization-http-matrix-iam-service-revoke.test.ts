import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { serviceAccounts } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

const operations = ['iam.service_accounts.disable', 'iam.service_accounts.delete'] as const;
registerAuthorizationMatrix('iam-service-revoke', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const saId = crypto.randomUUID();
  const remove = operation === 'iam.service_accounts.delete';
  await db.insert(serviceAccounts).values({ serviceAccountId: saId, accountId: cell.accountId, name: 'Revocation target',
    secretHash: createHash('sha256').update(saId).digest('hex'), publicPrefix: 'synthetic-only' });
  try {
    const applied = await assertIamOperation(cell, operation, { params: { saId } }, {
      allowed: accountAdmin(cell), output: remove ? { deleted: true } : { disabled: true },
    });
    const rows = await db.select({ status: serviceAccounts.status, disabledBy: serviceAccounts.disabledBy, disabledAt: serviceAccounts.disabledAt })
      .from(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, saId));
    expect(rows).toHaveLength(remove && applied ? 0 : 1);
    if (rows[0]) expect(rows[0]).toEqual(!remove && applied
      ? { status: 'disabled', disabledBy: cell.userId, disabledAt: expect.any(Date) }
      : { status: 'active', disabledBy: null, disabledAt: null });
  } finally {
    await db.delete(serviceAccounts).where(eq(serviceAccounts.serviceAccountId, saId));
  }
}])));
