import { expect } from 'bun:test';
import { accountSecretGrants, accountSecretResources } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { encryptAccountSecret } from '../secrets/account-resource';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Capture the actual replay response rather than its redacted audit preview.
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replay: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replay = response.clone();
  return response;
});
function replayed() {
  if (!replay) throw new Error('Missing resource-control HTTP replay');
  return replay;
}

const value = 'synthetic-controls-resource-value';
const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const operation of ['secret_resources.controls.set', 'secret_resources.retry']) {
  contracts[operation] = async cell => {
    const pause = operation === 'secret_resources.controls.set';
    const { accountId, projectId, userId } = cell;
    const cooldown = new Date(Date.now() + 60 * 60_000);
    const label = pause ? 'Synthetic pause control' : 'Synthetic retry control';
    const [resource] = await db.insert(accountSecretResources).values({ accountId, projectId, label,
      name: pause ? 'SYNTHETIC_PAUSE' : 'SYNTHETIC_RETRY', createdBy: userId,
      valueEnc: encryptAccountSecret(accountId, value), consumer: 'llm_gateway', strategy: 'broker', accessMode: 'members',
      cooldownUntil: cooldown, cooldownProbeAt: cooldown,
    }).returning({ id: accountSecretResources.secretId });
    if (!resource) throw new Error('Missing synthetic account resource');
    if (cell.role !== 'none') await db.insert(accountSecretGrants).values({ accountId, secretId: resource.id, userId, grantedBy: userId });
    const stored = async () => (await db.select({ pausedAt: accountSecretResources.pausedAt, pausedBy: accountSecretResources.pausedBy,
      cooldownUntil: accountSecretResources.cooldownUntil, cooldownProbeAt: accountSecretResources.cooldownProbeAt,
      valueEnc: accountSecretResources.valueEnc, active: accountSecretResources.active,
    }).from(accountSecretResources).where(eq(accountSecretResources.secretId, resource.id)))[0];
    const before = await stored();
    expect(before).toMatchObject({ pausedAt: null, pausedBy: null, cooldownUntil: cooldown, cooldownProbeAt: cooldown, active: true });
    const unchanged = async () => { expect(await stored()).toEqual(before); };
    const success = async (result: Response) => {
      expect(result.status).toBe(200);
      const output = await result.json();
      const after = await stored();
      if (pause) expect(after?.pausedAt).toBeInstanceOf(Date);
      expect(output).toMatchObject({ secret_id: resource.id, project_id: projectId, label, status: 'ok', active: true, access_mode: 'members',
        granted_user_ids: [userId], cooldown_until: pause ? cooldown.toISOString() : null,
        paused_at: pause ? after?.pausedAt?.toISOString() : null, paused_by: pause ? userId : null,
      });
      expect(JSON.stringify(output)).not.toContain(value);
      expect(after).toEqual({ ...before, ...(pause ? { pausedAt: after?.pausedAt, pausedBy: userId } : { cooldownUntil: null, cooldownProbeAt: null }) });
    };
    const allowed = cell.caller !== 'service-account' && cell.role !== 'none';
    const result = await cell.request(operation, { params: { secretId: resource.id }, ...(pause ? { body: { paused: true } } : {}) });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(result.status).toBe(403);
      expect(await result.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller) {
      // account.write asks by default, even with no workspace rule.
      const id = await cell.approvalId(result, operation);
      await unchanged();
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
      else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else {
        replay = null;
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        await success(replayed());
        return;
      }
    } else if (allowed) {
      await success(result);
      return;
    } else {
      expect(result.status, operation).toBe(403);
      expect(await result.json(), operation).toMatchObject((cell.caller === 'person' || cell.caller === 'my-kortix') && cell.role === 'none'
        ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' } : { error: 'Forbidden' });
    }
    await unchanged();
  };
}
registerAuthorizationMatrix('connections-resource-controls', contracts, { repoUrl: 'file:///nonexistent/account-resource-controls.git' });
