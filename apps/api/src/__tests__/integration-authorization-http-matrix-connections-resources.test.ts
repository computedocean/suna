import { expect } from 'bun:test';
import { accountSecretResources } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { encryptAccountSecret } from '../secrets/account-resource';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Observe the replay response before the audit preview redacts nested arrays.
// This forwards the original request and env to the real assembled app.
// eslint-disable-next-line kortix-api/layers -- Integration test forwards approved calls to the assembled HTTP app.
const { app: replayApp } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replayResponse: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await replayApp.fetch(request, env);
  replayResponse = response.clone();
  return response;
});
async function replayJson() {
  if (!replayResponse) throw new Error('The approved operation did not execute its HTTP route');
  return replayResponse.json();
}

registerAuthorizationMatrix('connections-account-resource-metadata', {
  'secret_resources.list': async (cell: AuthorizationMatrixCell) => {
    const [resource] = await db.insert(accountSecretResources).values({ accountId: cell.accountId, projectId: cell.projectId,
      name: 'SYNTHETIC_RESOURCE', label: 'Synthetic account resource', createdBy: cell.userId,
      valueEnc: encryptAccountSecret(cell.accountId, 'synthetic-resource-value'), consumer: 'llm_gateway', strategy: 'broker', accessMode: 'project',
    }).returning({ id: accountSecretResources.secretId });
    if (!resource) throw new Error('Missing synthetic account resource');
    const response = await cell.request('secret_resources.list');
    const denied = async (result: Response) => {
      expect(result.status).toBe(403);
      expect(await result.json()).toMatchObject((cell.caller === 'person' || cell.caller === 'my-kortix') && cell.role === 'none'
        ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' } : { error: 'Forbidden' });
    };
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'secret_resources.list' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'secret_resources.list');
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
      else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else {
        replayResponse = null;
        await cell.runHeldCall(id);
        const final = await cell.held(id);
        expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const text = final?.outcome?.output_preview;
        if (typeof text !== 'string') throw new Error('Missing resource route outcome');
        // The persisted audit preview deliberately redacts secret metadata.
        expect(JSON.parse(text)).toMatchObject({ status: 200, data: { secrets: '[redacted]' } });
        expect(await replayJson()).toMatchObject({ secrets: expect.arrayContaining([expect.objectContaining({ secret_id: resource.id, label: 'Synthetic account resource', status: 'ok', can_use: true })]) });
      }
    } else if (cell.role === 'none' || cell.caller === 'service-account') {
      // A standalone service account's project role is NOT a directory membership.
      // This is an explicit special-principal refusal, not skipped coverage.
      await denied(response);
    } else {
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ secrets: expect.arrayContaining([expect.objectContaining({ secret_id: resource.id, label: 'Synthetic account resource', status: 'ok', can_use: true })]) });
      expect(JSON.stringify(body)).not.toContain('synthetic-resource-value');
    }
    expect(await db.select({ id: accountSecretResources.secretId }).from(accountSecretResources).where(eq(accountSecretResources.secretId, resource.id))).toEqual([{ id: resource.id }]);
  },
}, { repoUrl: 'file:///nonexistent/account-resource-matrix.git' });
