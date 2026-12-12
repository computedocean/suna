import { expect, mock } from 'bun:test';
import { accountSecretResources, projectSecrets } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The only provider and delivery adapters exercised here are offline doubles.
// eslint-disable-next-line kortix-api/projects-surface -- Replace the assembled app's specific Codex transport.
const provider = await import('../projects/codex-device-auth');
// eslint-disable-next-line kortix-api/projects-surface -- Replace only sandbox delivery, not persistence.
const sync = await import('../projects/lib/sandbox-env-sync');
const verificationUrl = 'https://example.test/authorize';
const syntheticAuth = JSON.stringify({ openai: { access: 'synthetic-only', expires: 4_102_444_800_000 } });
let starts = 0;
let polls = 0;
mock.module('../projects/codex-device-auth', () => ({ ...provider,
  startCodexDeviceAuth: async () => ({ verificationUrl, userCode: 'LOCAL-MATRIX', deviceAuthId: `local-${++starts}`, intervalMs: 5_000 }),
  pollCodexDeviceAuth: async ({ deviceAuthId, userCode }: { deviceAuthId: string; userCode: string }) => {
    if (!deviceAuthId.startsWith('local-') || userCode !== 'LOCAL-MATRIX') throw new Error('Expected the offline provider challenge');
    polls++;
    return { status: 'authorized', authJson: syntheticAuth };
  },
}));
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...sync, propagateProjectSecretsToActiveSandboxes: async () => ({ ok: true }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const start = 'oauth.provider_logins.start';
const poll = 'oauth.provider_logins.poll';
const remove = 'oauth.provider_logins.delete';
const params = { provider: 'openai' };
const label = 'Synthetic test connection';
const requestStart = (cell: AuthorizationMatrixCell) => cell.request(start, { params, body: { resource_label: label, sharing: { mode: 'private' } } });
const resources = (cell: AuthorizationMatrixCell) => db.select().from(accountSecretResources).where(eq(accountSecretResources.accountId, cell.accountId));
const secretName = 'CODEX_AUTH_JSON';

async function checkStart(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ verification_url: verificationUrl, user_code: 'LOCAL-MATRIX', interval_ms: 5_000 });
  if (typeof body.flow_id !== 'string') throw new Error('Expected the registered opaque flow ID');
  return body.flow_id;
}

registerAuthorizationMatrix('identity-provider-oauth', {
  [start]: async cell => {
    const before = starts;
    const response = await requestStart(cell);
    const allowed = cell.caller === 'person' && cell.role !== 'none';
    if (allowed) await checkStart(response);
    else expect(response.status).toBe(403);
    expect(starts).toBe(before + Number(allowed));
    expect(await resources(cell)).toEqual([]);
  },
  [poll]: async cell => {
    const before = polls;
    const allowed = cell.caller === 'person' && cell.role !== 'none';
    const flowId = allowed ? await checkStart(await requestStart(cell)) : 'no-issued-flow';
    const response = await cell.request(poll, { params, body: { flow_id: flowId } });
    if (!allowed) {
      expect(response.status).toBe(cell.caller === 'service-account' ? 200 : 403);
      if (cell.caller === 'service-account') expect(await response.json()).toEqual({ status: 'expired' });
      expect(await resources(cell)).toEqual([]);
    } else {
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ status: 'success', credential: { provider_id: 'codex', label } });
      const stored = await resources(cell);
      expect(stored).toEqual([expect.objectContaining({ secretId: result.credential.secret_id, projectId: cell.projectId, createdBy: cell.userId, providerId: 'codex', label })]);
    }
    expect(polls).toBe(before + Number(allowed));
  },
  [remove]: async cell => {
    const otherOwner = crypto.randomUUID();
    const [own, shared, other] = await db.insert(projectSecrets).values([cell.userId, null, otherOwner].map((ownerUserId): typeof projectSecrets.$inferInsert => ({
      projectId: cell.projectId, identifier: secretName, name: secretName, ownerUserId,
      valueEnc: 'synthetic-unused-for-delete', scope: 'connector', consumer: 'llm_gateway', strategy: 'broker',
    }))).returning({ id: projectSecrets.secretId });
    if (!own || !shared || !other) throw new Error('Expected the isolated legacy login rows');
    const remaining = () => db.select({ id: projectSecrets.secretId }).from(projectSecrets).where(eq(projectSecrets.projectId, cell.projectId));
    const response = await cell.request(remove, { params });
    const roleMayWrite = cell.role === 'owner' || cell.role === 'manager';
    let removed = false;
    if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, remove);
      expect(await remaining()).toHaveLength(3);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const allowed = cell.caller === 'my-kortix' ? roleMayWrite : true;
        removed = cell.decision === 'approve' && allowed;
        expect(await cell.held(id)).toMatchObject({ state: cell.decision === 'deny' ? 'cancelled' : removed ? 'ok' : 'error' });
      }
    } else {
      removed = cell.caller === 'person' ? roleMayWrite : cell.sessionCaller && cell.policy === 'allow' && cell.role !== 'none'
        && (cell.caller !== 'my-kortix' || roleMayWrite);
      expect(response.status).toBe(removed ? 200 : 403);
      if (removed) expect(await response.json()).toEqual({ ok: true });
    }
    const after = await remaining();
    expect(after).toContainEqual(other);
    if (!removed) expect(after).toHaveLength(3);
    else if (cell.caller === 'person' || cell.caller === 'my-kortix') expect(after).toEqual([other]);
  },
});
