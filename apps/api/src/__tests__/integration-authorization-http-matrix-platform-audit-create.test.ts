import { expect, mock } from 'bun:test';
import { auditWebhooks } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { applyAdminOverride } from '../billing/services/account-write-owner';
import { db } from '../shared/db';

const destination = 'https://receiver.example.test/audit';
let deliveries = 0;
const egress = await import('../shared/ssrf-guard');
mock.module('../shared/ssrf-guard', () => ({
  ...egress,
  safeEgressFetch: async (url: string, init?: RequestInit) => {
    deliveries += 1;
    if (url !== destination || init?.method !== 'POST') throw new Error('Unexpected request in the inert audit receiver');
    return new Response(null, { status: 204 });
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

registerAuthorizationMatrix('platform-audit-create', {
  'audit.webhooks.create': async (cell) => {
    const operation = 'audit.webhooks.create';
    const before = deliveries;
    const hooks = () => db.select().from(auditWebhooks).where(eq(auditWebhooks.accountId, cell.accountId));
    await applyAdminOverride(cell.accountId, { tier: 'enterprise' }, { action: 'test.matrix.enterprise' });
    const input = { body: { name: 'synthetic receiver', url: destination, action_prefix: 'example.synthetic' } };
    try {
      const denied = await cell.request(operation, { ...input, credential: '' });
      expect(denied.status).toBe(401);
      expect(await denied.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });
      expect(await hooks()).toEqual([]);
      expect(deliveries).toBe(before);
      const response = await cell.request(operation, input);
      const output = await response.json();
      if (cell.caller === 'person' && cell.role === 'owner') {
        expect(response.status).toBe(201);
        expect(output).toMatchObject({ webhook_id: expect.any(String), name: 'synthetic receiver', url: destination, enabled: true, secret: expect.any(String), test: { ok: true, status: 204 } });
        expect(await hooks()).toEqual([expect.objectContaining({ webhookId: output.webhook_id, createdBy: cell.userId, url: destination, enabled: true, actionPrefix: 'example.synthetic', lastDeliveredAt: expect.any(Date) })]);
        expect(deliveries).toBe(before + 1);
      } else {
        expect(response.status).toBe(403);
        expect(output).toMatchObject(cell.sessionCaller ? { code: 'operation_not_for_agents', operation }
          : cell.caller === 'person' && cell.role === 'none' ? { code: 'workspace_access_denied' }
            : { code: 'account_role_insufficient', action: 'account.write' });
        expect(await hooks()).toEqual([]);
        expect(deliveries).toBe(before);
      }
    } finally {
      await db.delete(auditWebhooks).where(eq(auditWebhooks.accountId, cell.accountId));
    }
  },
});
