import { expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { applyAdminOverride } from '../billing/services/account-write-owner';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  // Existing local integration-fixture seam: an entitled synthetic account,
  // not a billing-provider request or a subscription change outside this DB.
  await applyAdminOverride(cell.accountId, { tier: 'enterprise' }, { action: 'test.matrix.enterprise' });
  const projectRead = operation === 'audit.events.list';
  const action = `matrix.read.${cell.projectId}.${operation}`;
  if (operation === 'audit.list' || projectRead || operation === 'audit.export') {
    await db.execute(sql`insert into kortix.audit_events (account_id, project_id, action, resource_type, authoritative_source, occurred_at)
      values (${cell.accountId}::uuid, ${cell.projectId}::uuid, ${action}, 'test', 'system', now())`);
  }
  if (operation === 'audit.activity.list') {
    await db.execute(sql`insert into kortix.audit_activity_daily
      (account_id, day, project_id, actor_user_id, actor_type, credential_kind, client, events, hours_mask, first_at, last_at)
      values (${cell.accountId}::uuid, '2026-12-01', ${cell.projectId}::uuid, ${cell.userId}::uuid, 'human', 'pat', 'program', 3, 5, '2026-12-01T00:00:00Z', '2026-12-01T02:00:00Z')`);
  }
  const query = operation === 'audit.activity.list' ? { since: '2026-12-01', until: '2026-12-01' }
    : { action, ...(operation === 'audit.export' ? { format: 'jsonl' } : {}) };
  const anonymous = await cell.request(operation, { query, credential: '' });
  expect(anonymous.status).toBe(401);
  expect(await anonymous.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });
  const response = await cell.request(operation, { query });
  const allowed = cell.caller === 'person' || cell.caller === 'my-kortix'
    ? cell.role === 'owner' || (projectRead && cell.role === 'manager')
    : cell.caller !== 'service-account' && (!projectRead || cell.role !== 'none');
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : allowed ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    if (!allowed) {
      const refusal = await response.json();
      if (cell.role === 'none' && (cell.caller === 'person' || cell.caller === 'my-kortix')) {
        expect(refusal).toMatchObject({ error: 'You do not have access to this workspace', code: 'workspace_access_denied' });
      } else if (cell.caller === 'service-account' && projectRead) {
        expect(refusal).toMatchObject({ code: 'service_account_scope_insufficient', action: 'project.members.manage' });
      } else if (projectRead && cell.role === 'none') {
        expect(refusal.message).toBe('You do not have access to this workspace');
      } else {
        expect(refusal).toMatchObject({ code: projectRead ? 'project_role_insufficient' : 'account_role_insufficient', action: projectRead ? 'project.members.manage' : 'audit.read' });
      }
    } else if (operation === 'audit.export') {
      expect(response.headers.get('content-type')).toContain('application/x-ndjson');
      expect(response.headers.get('x-audit-row-count')).toBe('1');
      expect(JSON.parse(await response.text())).toMatchObject({ account_id: cell.accountId, project_id: cell.projectId, action });
    } else if (operation === 'audit.activity.list') {
      expect(await response.json()).toMatchObject({ since: '2026-12-01', until: '2026-12-01', actors: [expect.objectContaining({ actor_user_id: cell.userId, events: 3, active_days: 1, active_hours: 2, days: [{ day: '2026-12-01', events: 3, active_hours: 2 }] })] });
    } else {
      expect(await response.json()).toMatchObject({ events: [expect.objectContaining({ account_id: cell.accountId, project_id: cell.projectId, action })], next_cursor: null });
    }
  }
}

registerAuthorizationMatrix('platform-audit-reads', {
  'audit.list': async (cell: AuthorizationMatrixCell) => contract(cell, 'audit.list'),
  'audit.events.list': async (cell: AuthorizationMatrixCell) => contract(cell, 'audit.events.list'),
  'audit.activity.list': async (cell: AuthorizationMatrixCell) => contract(cell, 'audit.activity.list'),
  'audit.export': async (cell: AuthorizationMatrixCell) => contract(cell, 'audit.export'),
});
