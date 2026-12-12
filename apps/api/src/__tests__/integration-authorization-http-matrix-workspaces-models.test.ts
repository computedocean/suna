import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { accountModelPreferences, projectLlmRoutingPolicies } from '@kortix/db';
import { db } from '../shared/db';
import { projectsView } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

async function changeModels(cell: AuthorizationMatrixCell, operation: string, input: Parameters<AuthorizationMatrixCell['request']>[1], check: (changed: boolean) => Promise<void>) {
  const { request, caller, role, sessionCaller, policy, decision, approvalId, held, resolve, runHeldCall } = cell;
  const mayWrite = ['named-agent', 'child', 'cron'].includes(caller) || (caller !== 'service-account' && (role === 'owner' || role === 'manager'));
  const response = await request(operation, input);
  if (sessionCaller && policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (sessionCaller) {
    const id = await approvalId(response, operation);
    expect(await held(id)).toMatchObject({ state: 'held' });
    await check(false);
    expect((await resolve(id, decision)).status).toBe(role === 'none' ? 403 : 200);
    if (role !== 'none') {
      await runHeldCall(id);
      if (decision === 'deny') expect(await held(id)).toMatchObject({ state: 'cancelled' });
      else expect(await held(id)).toMatchObject(mayWrite
        ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }
        : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    }
  } else {
    expect(response.status).toBe(mayWrite ? 200 : 403);
    if (mayWrite) expect(await response.json()).toBeObject();
  }
  await check(mayWrite && (!sessionCaller || (role !== 'none' && (policy === 'allow' || policy === 'ask-approve'))));
}

registerAuthorizationMatrix('workspaces-model-writes', {
  'model_access.set': async cell => {
    await changeModels(cell, 'model_access.set', { body: { target: 'provider', id: 'anthropic', enabled: false } }, async changed => {
      const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId));
      expect(row?.metadata).toMatchObject(changed ? { model_access: { disabledProviders: ['anthropic'], disabledModels: [] } } : {});
      if (!changed) expect(row?.metadata).not.toHaveProperty('model_access');
    });
  },
  'model_enablement.set': async cell => {
    await changeModels(cell, 'model_enablement.set', { body: { modelOverrides: { 'anthropic/claude-sonnet-4-6': true } } }, async changed => {
      const rows = await db.select({ overrides: projectLlmRoutingPolicies.modelOverrides }).from(projectLlmRoutingPolicies).where(eq(projectLlmRoutingPolicies.projectId, cell.projectId));
      expect(rows).toEqual(changed ? [{ overrides: { 'anthropic/claude-sonnet-4-6': true } }] : []);
    });
  },
  'model_defaults.set': async cell => {
    await changeModels(cell, 'model_defaults.set', { body: { scope: 'project', model: 'matrix/local-model' } }, async changed => {
      const rows = await db.select({ model: accountModelPreferences.model }).from(accountModelPreferences).where(eq(accountModelPreferences.accountId, cell.accountId));
      expect(rows).toEqual(changed ? [{ model: 'matrix/local-model' }] : []);
    });
    // The following delete callback starts from its own independent pin.
    await db.delete(accountModelPreferences).where(eq(accountModelPreferences.accountId, cell.accountId));
  },
  'model_defaults.delete': async cell => {
    await db.insert(accountModelPreferences).values({ accountId: cell.accountId, scope: 'project', scopeKey: cell.projectId, model: 'anthropic/claude-sonnet-4-6', updatedBy: cell.userId });
    await changeModels(cell, 'model_defaults.delete', { query: { scope: 'project' } }, async changed => {
      const rows = await db.select({ model: accountModelPreferences.model }).from(accountModelPreferences).where(eq(accountModelPreferences.accountId, cell.accountId));
      expect(rows).toEqual(changed ? [] : [{ model: 'anthropic/claude-sonnet-4-6' }]);
    });
  },
}, { metadata: { custom_llm_providers: [{ id: 'matrix', name: 'Local matrix', base_url: 'http://127.0.0.1:1/v1', models: [{ id: 'local-model', name: 'Local model', context: 4096, output: 1024 }] }] } });
