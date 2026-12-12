import { afterAll, expect } from 'bun:test';
import { feedback } from '@kortix/db';
import { eq, inArray } from 'drizzle-orm';
import { validateServiceAccountToken } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const ids: string[] = [];
afterAll(async () => { if (ids.length) await db.delete(feedback).where(inArray(feedback.id, ids)); });

registerAuthorizationMatrix('product-feedback', {
  'feedback.create': async (cell: AuthorizationMatrixCell) => {
    const operation = 'feedback.create';
    const message = `Synthetic feedback ${cell.projectId}`;
    const input = { body: { source: cell.sessionCaller ? 'agent' : 'cli', kind: 'friction', message, context: { workspace: cell.projectId } } };
    const stored = () => db.select().from(feedback).where(eq(feedback.message, message));
    expect(await stored()).toEqual([]);
    expect((await cell.request(operation, { ...input, credential: '' })).status).toBe(401);
    expect(await stored()).toEqual([]);
    const response = await cell.request(operation, input);
    let persisted = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await stored()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        persisted = cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(persisted ? {
          state: 'ok', outcome: { output_preview: expect.stringContaining('"status":201') },
        } : { state: 'cancelled' });
        await cell.runHeldCall(id);
      }
    } else {
      // Global feedback uses caller identity, not workspace membership.
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ source: input.body.source, kind: 'friction', id: expect.any(String) });
      persisted = true;
    }
    const rows = await stored();
    ids.push(...rows.map(row => row.id));
    if (!persisted) expect(rows).toEqual([]);
    else {
      const userId = cell.caller === 'service-account' ? (await validateServiceAccountToken(cell.token)).serviceAccountId : cell.userId;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId, accountId: cell.accountId, source: input.body.source, kind: 'friction', message, context: { workspace: cell.projectId } });
    }
  },
});
