import { expect, mock } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The adapter doubles cannot resolve DNS, probe a provider or contact a sandbox.
const custom = await import('../llm-gateway/custom-providers');
mock.module('../llm-gateway/custom-providers', () => ({ ...custom, probeCustomModels: async () => new Map() }));
const egress = await import('../shared/ssrf-guard');
mock.module('../shared/ssrf-guard', () => ({ ...egress, assertSafeEgressUrl: async () => {} }));
const sync = await import('../projects/lib/sandbox-env-sync');
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...sync, propagateProjectSecretsToActiveSandboxes: async () => ({ ok: true }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const original = { id: 'matrix', name: 'Original provider', base_url: 'https://example.test/v1', models: [{ id: 'local-model', name: 'Local model' }] };
const updated = { ...original, name: 'Updated provider' };
// The two operations share a workspace cell; use different rows so DELETE
// does not depend on the result of PUT.
const removable = { ...original, id: 'removable' };
registerAuthorizationMatrix('billing-custom-providers', Object.fromEntries(['custom_providers.set', 'custom_providers.delete'].map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const isSet = operation === 'custom_providers.set';
    const providerId = isSet ? original.id : removable.id;
    const stored = async () => {
      const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId));
      const providers = row?.metadata?.custom_llm_providers;
      expect(Array.isArray(providers)).toBe(true);
      return Array.isArray(providers) ? providers.find(provider => provider.id === providerId) : undefined;
    };
    const initial = isSet ? original : removable;
    const changed = isSet ? updated : undefined;
    expect(await stored()).toEqual(initial);
    const response = await cell.request(operation, { params: { providerId }, ...(isSet ? { body: updated } : {}) });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(await stored()).toEqual(initial);
      return;
    }
    const authorized = ['named-agent', 'child', 'cron'].includes(cell.caller) || (cell.caller !== 'service-account' && ['owner', 'manager'].includes(cell.role));
    // Model administration asks by default even when no explicit policy is stored.
    if (cell.sessionCaller) {
      const id = await cell.approvalId(response, operation);
      expect(await stored()).toEqual(initial);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : authorized
          ? { state: 'ok', outcome: { upstream_status: 200 } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
      expect(await stored()).toEqual(cell.role !== 'none' && cell.decision === 'approve' && authorized ? changed : initial);
    } else {
      expect(response.status).toBe(authorized ? isSet ? 200 : 204 : 403);
      expect(await stored()).toEqual(authorized ? changed : initial);
    }
  },
])), { metadata: { custom_llm_providers: [original, removable] } });
