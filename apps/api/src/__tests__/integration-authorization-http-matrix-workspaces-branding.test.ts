import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { accountsView, updateAccountRowsReturning } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const emptyBranding = { app_name: null, logo_url: null, icon_url: null, favicon_url: null, logo_dark_url: null, icon_dark_url: null, favicon_dark_url: null };

async function branding(cell: AuthorizationMatrixCell, operation: string, remove: boolean) {
  const { caller, accountId, request, role, policy, sessionCaller, approvalId, held, resolve, decision, runHeldCall } = cell;
  // The URL is synthetic and not a storage URL: removing it makes no provider request.
  const initial = { app_name: 'Local matrix', logo_url: 'https://example.test/fixture-logo.svg' };
  await updateAccountRowsReturning(eq(accountsView.accountId, accountId), { branding: initial });
  const stored = async () => (await db.select({ branding: accountsView.branding }).from(accountsView).where(eq(accountsView.accountId, accountId)))[0]?.branding;
  const response = await request(operation, { ...(operation === 'branding.assets.delete' ? { params: { kind: 'logo' } } : {}) });
  const governed = ['named-agent', 'child', 'cron'].includes(caller);
  // The branding route requires a human membership in addition to account IAM.
  // A standalone service account has no such membership.
  const allowed = role !== 'none' && caller !== 'service-account' && (!remove || governed || role === 'owner');
  let changed = false;
  if (sessionCaller && policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (sessionCaller && (remove || policy.startsWith('ask'))) {
    const id = await approvalId(response, operation);
    expect(await stored()).toEqual(initial);
    expect((await resolve(id, decision)).status).toBe(role === 'none' ? 403 : 200);
    if (role !== 'none') {
      await runHeldCall(id);
      if (decision === 'deny') expect(await held(id)).toMatchObject({ state: 'cancelled' });
      else {
        expect(await held(id)).toMatchObject(allowed
          ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        changed = remove && allowed;
      }
    }
  } else {
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject({ branding: remove
      ? operation === 'branding.reset' ? emptyBranding : { ...emptyBranding, app_name: 'Local matrix' }
      : { ...emptyBranding, ...initial }, entitled: expect.any(Boolean) });
    changed = remove && allowed;
  }
  expect(await stored()).toEqual(changed ? operation === 'branding.reset' ? {} : { app_name: 'Local matrix' } : initial);
}

registerAuthorizationMatrix('workspaces-branding', {
  'branding.get': async cell => { await branding(cell, 'branding.get', false); },
  'branding.reset': async cell => { await branding(cell, 'branding.reset', true); },
  'branding.assets.delete': async cell => { await branding(cell, 'branding.assets.delete', true); },
});
