import { expect } from 'bun:test';
import { gatewayBudgets } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('billing-budgets', Object.fromEntries(['gateway.budgets.set', 'gateway.budgets.delete'].map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const [seed] = await db.insert(gatewayBudgets).values({ projectId: cell.projectId, scope: 'project', limitUsd: '17', createdBy: cell.userId }).returning();
    if (!seed) throw new Error('Missing local budget fixture');
    const stored = () => db.select({ limit: gatewayBudgets.limitUsd }).from(gatewayBudgets).where(eq(gatewayBudgets.budgetId, seed.budgetId));
    try {
      const response = await cell.request(operation, operation.endsWith('.set')
        ? { body: { scope: 'project', limit_usd: 23, period: 'month', action: 'block' } }
        : { params: { budgetId: seed.budgetId } });
      const authorized = ['named-agent', 'child', 'cron'].includes(cell.caller) || (cell.caller !== 'service-account' && ['owner', 'manager'].includes(cell.role));
      let ran = false;
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      } else if (cell.sessionCaller) {
        const id = await cell.approvalId(response, operation);
        expect(await stored()).toEqual([{ limit: '17.0000' }]);
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          ran = authorized && cell.decision === 'approve';
          expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : authorized
            ? { state: 'ok', outcome: { upstream_status: 200 } }
            : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        }
      } else {
        expect(response.status).toBe(authorized ? 200 : 403);
        if (authorized) expect(await response.json()).toEqual({ ok: true });
        ran = authorized;
      }
      expect(await stored()).toEqual(ran ? operation.endsWith('.set') ? [{ limit: '23.0000' }] : [] : [{ limit: '17.0000' }]);
    } finally { await db.delete(gatewayBudgets).where(eq(gatewayBudgets.budgetId, seed.budgetId)); }
  },
])));
