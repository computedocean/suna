import { expect } from 'bun:test';
import { auditWebhookDeliveries, auditWebhooks } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { applyAdminOverride } from '../billing/services/account-write-owner';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

type AuditWrite = 'audit.webhooks.update' | 'audit.webhooks.deliveries.replay' | 'audit.reconcile';

async function contract(cell: AuthorizationMatrixCell, operation: AuditWrite) {
  const webhookId = crypto.randomUUID();
  const deliveryId = crypto.randomUUID();
  const update = operation === 'audit.webhooks.update';
  const replay = operation === 'audit.webhooks.deliveries.replay';
  const reconcile = operation === 'audit.reconcile';
  if (!replay) await applyAdminOverride(cell.accountId, { tier: 'enterprise' }, { action: 'test.matrix.enterprise' });
  if (!reconcile) {
    // Neither test enables this hook. No HTTP delivery is attempted, even if a worker runs.
    await db.insert(auditWebhooks).values({ webhookId, accountId: cell.accountId, name: 'before', url: 'https://example.test/audit', secret: 'synthetic-signing-secret', enabled: false });
  }
  if (replay) {
    const eventId = crypto.randomUUID();
    await db.execute(sql`insert into kortix.audit_events (event_id, account_id, project_id, action, resource_type, authoritative_source, occurred_at)
      values (${eventId}::uuid, ${cell.accountId}::uuid, ${cell.projectId}::uuid, 'matrix.audit.delivery', 'test', 'system', now())`);
    await db.insert(auditWebhookDeliveries).values({ deliveryId, webhookId, eventId, status: 'dead_letter', attempts: 8, lastStatus: 503, lastError: 'synthetic failure' });
  }
  const hook = () => db.select().from(auditWebhooks).where(eq(auditWebhooks.webhookId, webhookId));
  const delivery = () => db.select().from(auditWebhookDeliveries).where(eq(auditWebhookDeliveries.deliveryId, deliveryId));
  const mark = () => db.execute(sql`select account_id, checked_at::text, full_scan_at::text from kortix.audit_reconciliation_state where account_id = ${cell.accountId}::uuid`);
  const state = update ? hook : replay ? delivery : mark;
  const before = await state();
  const input: Parameters<AuthorizationMatrixCell['request']>[1] = update ? { params: { webhookId }, body: { name: 'after' } }
    : replay ? { params: { webhookId, deliveryId } }
      : { query: { limit: '100' } };
  const allowed = cell.caller === 'person' || cell.caller === 'my-kortix' ? cell.role === 'owner' : cell.caller !== 'service-account';
  let committed = false;
  try {
    const unauthenticated = await cell.request(operation, { ...input, credential: '' });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });
    expect(await state()).toEqual(before);
    const response = await cell.request(operation, input);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller) {
      // Account-admin writes ask by default, even with no tightening rule.
      const id = await cell.approvalId(response, operation);
      expect(await state()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        expect(await state()).toEqual(before);
        await cell.runHeldCall(id);
        committed = allowed && cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : committed ? { state: 'ok', outcome: { upstream_status: 200 } }
            : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    } else {
      expect(response.status, operation).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (!allowed) {
        expect(output).toMatchObject(cell.caller === 'person' && cell.role === 'none'
          ? { code: 'workspace_access_denied' }
          : { code: 'account_role_insufficient', action: 'account.write' });
      } else {
        committed = true;
        if (update) {
          expect(output).toMatchObject({ webhook_id: webhookId, name: 'after', enabled: false });
          expect(output).not.toHaveProperty('secret');
        } else if (replay) expect(output).toEqual({ replayed: true });
        else expect(output).toEqual({ inserted: 0, complete: true, by_source: {} });
      }
    }
    if (!committed) expect(await state()).toEqual(before);
    else if (update) expect(await hook()).toEqual([expect.objectContaining({ webhookId, name: 'after', enabled: false })]);
    else if (replay) expect(await delivery()).toEqual([expect.objectContaining({ deliveryId, status: 'pending', attempts: 0, lastStatus: null, lastError: null })]);
    else expect(Array.from(await mark())).toEqual([expect.objectContaining({ account_id: cell.accountId, checked_at: expect.any(String), full_scan_at: expect.any(String) })]);
    if (replay) expect(await hook()).toEqual([expect.objectContaining({ webhookId, enabled: false })]);
  } finally {
    if (reconcile) await db.execute(sql`delete from kortix.audit_reconciliation_state where account_id = ${cell.accountId}::uuid`);
    else await db.delete(auditWebhooks).where(eq(auditWebhooks.webhookId, webhookId));
  }
}

registerAuthorizationMatrix('platform-audit-writes', {
  'audit.webhooks.update': (cell) => contract(cell, 'audit.webhooks.update'),
  'audit.webhooks.deliveries.replay': (cell) => contract(cell, 'audit.webhooks.deliveries.replay'),
  'audit.reconcile': (cell) => contract(cell, 'audit.reconcile'),
});
