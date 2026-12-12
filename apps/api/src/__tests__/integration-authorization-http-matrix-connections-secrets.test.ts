import { afterAll, expect } from 'bun:test';
import { projectSecrets, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { clearAuthorizeCaches } from '../iam/authorize';
// eslint-disable-next-line kortix-api/projects-surface -- Fixture writes a valid synthetic envelope; no real secret is accessed.
import { encryptProjectSecret } from '../projects/secrets/envelope';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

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

const upstream = createLocalGitUpstream('matrix-secret-metadata', { 'kortix.yaml': `default_agent: fixture-agent
project:
  name: synthetic-secret-metadata
agents:
  fixture-agent:
    secrets: all
` });
afterAll(() => upstream.remove());

async function control(cell: AuthorizationMatrixCell, operation: string, preview: object, output: object) {
  const response = await cell.request(operation);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    return;
  }
  if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
    else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    else {
      replayResponse = null;
      await cell.runHeldCall(id);
      const final = await cell.held(id);
      if (operation === 'secrets.list' && cell.caller === 'my-kortix' && cell.role === 'member') {
        expect(final).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        return;
      }
      expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      const text = final?.outcome?.output_preview;
      if (typeof text !== 'string') throw new Error('Missing metadata route result');
      expect(JSON.parse(text)).toMatchObject({ status: 200, data: preview });
      expect(await replayJson(), operation).toMatchObject(output);
    }
  } else {
    const allowed = cell.caller === 'service-account' || (cell.role !== 'none' &&
      (operation !== 'secrets.list' || cell.caller === 'named-agent' || cell.caller === 'child' || cell.caller === 'cron' || cell.role !== 'member'));
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    const body = await response.json();
    if (allowed) {
      expect(body).toMatchObject(output);
      // Metadata only: the encrypted fixture's synthetic payload is not returned.
      expect(JSON.stringify(body)).not.toContain('synthetic-matrix-value');
    } else if (cell.role === 'none') expect(body.message ?? body.error).toBe('You do not have access to this workspace');
    else expect(body).toMatchObject({ action: 'project.secret.read' });
  }
}

const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const operation of ['secrets.list', 'browser_logins.list']) contracts[operation] = async cell => {
  if (cell.caller === 'service-account') {
    const [principal] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!principal) throw new Error('Missing standalone service account');
    // Explicit permission owned by this credential, independently of creator.
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${principal.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project' on conflict do nothing`);
    clearAuthorizeCaches();
  }
  const name = operation === 'secrets.list' ? 'MATRIX_METADATA_KEY' : 'MATRIX_WEBSITE_LOGIN';
  const [seeded] = await db.insert(projectSecrets).values({ projectId: cell.projectId, identifier: name, name,
    valueEnc: encryptProjectSecret(cell.projectId, operation === 'browser_logins.list'
      ? JSON.stringify({ username: 'synthetic-user', password: 'synthetic-matrix-value' }) : 'synthetic-matrix-value'),
    ...(operation === 'browser_logins.list' ? { strategy: 'broker' as const, consumer: 'browser' as const, strategyLocked: true,
      egressPolicy: { rules: [{ host: 'login.example.test' }] } } : {}),
  }).returning({ id: projectSecrets.secretId });
  if (!seeded) throw new Error('Missing metadata fixture');
  await control(cell, operation, { items: '[array]' }, operation === 'secrets.list'
    ? { items: expect.arrayContaining([expect.objectContaining({ identifier: name, name, configured: true })]), required: [], optional: [], manifest_status: 'loaded' }
    : { items: [{ name, sites: ['login.example.test'], available: true }] });
  expect(await db.select({ id: projectSecrets.secretId }).from(projectSecrets).where(eq(projectSecrets.secretId, seeded.id))).toEqual([{ id: seeded.id }]);
};

registerAuthorizationMatrix('connections-secret-metadata', contracts, { repoUrl: upstream.repoUrl });
