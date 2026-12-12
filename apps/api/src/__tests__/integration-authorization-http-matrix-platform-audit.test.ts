import { expect } from 'bun:test';
import { auditWebhooks } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const webhookId = crypto.randomUUID();
  // Disabled, exact synthetic filter: the fixture never sends a webhook.
  await db.insert(auditWebhooks).values({ webhookId, accountId: cell.accountId, name: 'matrix-audit', url: 'https://example.test/audit', secret: 'synthetic-signing-secret', enabled: false, actionPrefix: 'matrix.never-delivered' });
  const stored = () => db.select().from(auditWebhooks).where(eq(auditWebhooks.webhookId, webhookId));
  const before = await stored();
  const params: Record<string, string> = operation === 'audit.webhooks.list' ? {} : { webhookId };
  try {
    const anonymous = await cell.request(operation, { params, credential: '' });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });
    const response = await cell.request(operation, { params });
    const owner = cell.caller === 'person' || cell.caller === 'my-kortix' ? cell.role === 'owner' : cell.caller !== 'service-account';
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && (cell.policy.startsWith('ask') || operation === 'audit.webhooks.delete')) {
      const id = await cell.approvalId(response, operation);
      expect(await stored()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
          ? { state: 'cancelled' }
          : owner ? { state: 'ok', outcome: { upstream_status: 200 } }
            : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    } else {
      expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(owner ? 200 : 403);
      const output = await response.json();
      if (owner && operation === 'audit.webhooks.list') {
        expect(output).toEqual({ webhooks: [expect.objectContaining({ webhook_id: webhookId, name: 'matrix-audit', enabled: false })] });
        expect(output.webhooks[0]).not.toHaveProperty('secret');
      } else if (owner && operation === 'audit.webhooks.deliveries.list') {
        expect(output).toEqual({ deliveries: [] });
      } else if (owner) expect(output).toEqual({ deleted: true });
      else if (cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix')) {
        expect(output).toMatchObject({ code: 'workspace_access_denied' });
      } else {
        expect(output).toMatchObject({ code: 'account_role_insufficient', action: 'account.write' });
      }
    }
    const deleted = operation === 'audit.webhooks.delete' && owner && (!cell.sessionCaller || ((cell.policy === 'allow' || cell.policy === 'ask-approve') && cell.role !== 'none'));
    expect(await stored()).toEqual(deleted ? [] : before);
  } finally {
    await db.delete(auditWebhooks).where(eq(auditWebhooks.webhookId, webhookId));
  }
}

registerAuthorizationMatrix('platform-audit', {
  'audit.webhooks.list': async (cell: AuthorizationMatrixCell) => contract(cell, 'audit.webhooks.list'),
  'audit.webhooks.deliveries.list': async (cell: AuthorizationMatrixCell) => contract(cell, 'audit.webhooks.deliveries.list'),
  'audit.webhooks.delete': async (cell: AuthorizationMatrixCell) => contract(cell, 'audit.webhooks.delete'),
});
