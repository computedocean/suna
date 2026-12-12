import { afterAll, beforeAll, expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { accountsView, updateAccountRowsReturning } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const original = { KORTIX_BILLING_INTERNAL_ENABLED: config.KORTIX_BILLING_INTERNAL_ENABLED, ENTERPRISE_LICENSE_AVAILABLE: config.ENTERPRISE_LICENSE_AVAILABLE };
beforeAll(() => { config.KORTIX_BILLING_INTERNAL_ENABLED = false; config.ENTERPRISE_LICENSE_AVAILABLE = true; });
afterAll(() => { Object.assign(config, original); });

async function renameBranding(cell: AuthorizationMatrixCell) {
  const operation = 'branding.set';
  const initial = { app_name: 'Before' };
  await updateAccountRowsReturning(eq(accountsView.accountId, cell.accountId), { branding: initial });
  const stored = async () => (await db.select({ branding: accountsView.branding }).from(accountsView).where(eq(accountsView.accountId, cell.accountId)))[0]?.branding;
  const response = await cell.request(operation, { body: { app_name: 'After' } });
  const governed = ['named-agent', 'child', 'cron'].includes(cell.caller);
  const allowed = cell.role !== 'none' && cell.caller !== 'service-account' && (governed || cell.role === 'owner');
  let changed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller) {
    const id = await cell.approvalId(response, operation);
    expect(await stored()).toEqual(initial);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : allowed
        ? { state: 'ok', outcome: { upstream_status: 200 } }
        : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      changed = cell.decision === 'approve' && allowed;
    }
  } else {
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject({ branding: { app_name: 'After' }, entitled: true });
    changed = allowed;
  }
  expect(await stored()).toEqual(changed ? { app_name: 'After' } : initial);
}

registerAuthorizationMatrix('workspaces-local-writes', {
  'branding.set': renameBranding,
  'workspaces.data_boundary.set': async cell => {
    // The local account starts on with no volumes or external resources.
    // Turning it off changes only this synthetic database row.
    await updateAccountRowsReturning(eq(accountsView.accountId, cell.accountId), { dataBoundary: 'eu' });
    const response = await cell.request('workspaces.data_boundary.set', { body: { boundary: null } });
    const allowed = cell.caller === 'person' && cell.role === 'owner';
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject({ boundary: null, can_change: true });
    else if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'workspaces.data_boundary.set' });
    const [row] = await db.select({ boundary: accountsView.dataBoundary }).from(accountsView).where(eq(accountsView.accountId, cell.accountId));
    expect(row?.boundary).toBe(allowed ? null : 'eu');
  },
});
