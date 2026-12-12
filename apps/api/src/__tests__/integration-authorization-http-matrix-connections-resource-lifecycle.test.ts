import { expect } from 'bun:test';
import { accountMembers, accountSecretGrants, accountSecretResources, sessionProviderSecretPools } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { decryptAccountSecret, encryptAccountSecret } from '../secrets/account-resource';
import { BEDROCK_PROVIDER_ID, BEDROCK_REGION_NAME } from '../secrets/llm-credential-names';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { deleteFromView, insertIntoView } from './helpers/compat-views';
import { seedSession } from './helpers/integration-fixtures';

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
  if (!replay) throw new Error('Missing resource lifecycle HTTP replay');
  return replay;
}

const original = 'synthetic-resource-original';
const rotated = 'synthetic-resource-rotated';
const region = 'us-east-1';
const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const action of ['create', 'value.set', 'delete', 'access.set', 'grants.set', 'grants.delete']) {
  const operation = `secret_resources.${action}`;
  contracts[operation] = async cell => {
    const { accountId, projectId, userId } = cell;
    const create = action === 'create';
    const rotate = action === 'value.set';
    const remove = action === 'delete';
    const widen = action === 'access.set' || action === 'grants.set';
    const grant = action === 'grants.set' || action === 'grants.delete';
    const revoke = action === 'grants.delete';
    const label = `Synthetic lifecycle ${action}`;
    const secretId = crypto.randomUUID();
    const memberId = widen || revoke ? crypto.randomUUID() : null;
    const poolId = remove ? await seedSession({ account_id: accountId, project_id: projectId }, userId) : null;
    try {
      if (memberId) {
        await db.execute(sql`insert into auth.users (id, email) values (${memberId}::uuid, ${`${memberId}@example.test`})`);
        await insertIntoView(db, accountMembers, { accountId, userId: memberId, accountRole: 'member' });
      }
      if (!create) {
        await db.insert(accountSecretResources).values({ secretId, accountId, projectId, label, name: 'SYNTHETIC_LIFECYCLE',
          createdBy: userId, valueEnc: encryptAccountSecret(accountId, original), consumer: 'llm_gateway', strategy: 'broker', accessMode: 'members',
          ...(rotate ? { cooldownUntil: new Date('2030-01-01'), needsReauthAt: new Date('2026-01-01'), verifyStatus: 'invalid' } : {}),
        });
        if (cell.role !== 'none') await db.insert(accountSecretGrants).values({ accountId, secretId, userId, grantedBy: userId });
        if (revoke && memberId) await db.insert(accountSecretGrants).values({ accountId, secretId, userId: memberId, grantedBy: userId });
        if (poolId) await db.insert(sessionProviderSecretPools).values({ sessionId: poolId, providerId: 'synthetic', secretIds: [secretId] });
      }
      const stored = async () => {
        const [resource] = await db.select({ id: accountSecretResources.secretId, value: accountSecretResources.valueEnc, mode: accountSecretResources.accessMode,
          cooldown: accountSecretResources.cooldownUntil, reauth: accountSecretResources.needsReauthAt, verification: accountSecretResources.verifyStatus,
        }).from(accountSecretResources).where(and(eq(accountSecretResources.accountId, accountId), eq(accountSecretResources.label, label)));
        const grants = await db.select({ user: accountSecretGrants.userId, by: accountSecretGrants.grantedBy })
          .from(accountSecretGrants).where(eq(accountSecretGrants.secretId, resource?.id ?? secretId)).orderBy(accountSecretGrants.userId);
        const [pool] = poolId ? await db.select({ ids: sessionProviderSecretPools.secretIds }).from(sessionProviderSecretPools)
          .where(eq(sessionProviderSecretPools.sessionId, poolId)) : [];
        return { resource, grants, pool };
      };
      const before = await stored();
      if (remove) {
        expect(before.grants).toEqual(cell.role === 'none' ? [] : [{ user: userId, by: userId }]);
        expect(before.pool).toEqual({ ids: [secretId] });
      }
      const unchanged = async () => { expect(await stored()).toEqual(before); };
      const body = create ? { label, provider_id: BEDROCK_PROVIDER_ID, name: BEDROCK_REGION_NAME, value: region, consumer: 'llm_gateway', strategy: 'broker' }
        : rotate ? { value: rotated } : action === 'access.set' ? { mode: 'project', user_ids: [] } : undefined;
      const params = create ? {} : { secretId, ...(grant && memberId ? { userId: memberId } : {}) };
      const positiveStatus = create ? 201 : 200;
      const success = async (result: Response) => {
        expect(result.status).toBe(positiveStatus);
        const output = await result.json();
        const after = await stored();
        if (remove) {
          expect(output).toEqual({ ok: true });
          expect(after.resource).toBeUndefined();
          expect(after.grants).toEqual([]);
          expect(after.pool).toEqual({ ids: [] });
          return;
        }
        if (!after.resource) throw new Error('Missing persisted resource');
        const desiredMode = action === 'access.set' ? 'project' : 'members';
        const desiredUsers = action === 'grants.set' && memberId ? [userId, memberId].sort() : [userId];
        expect(output).toMatchObject({ secret_id: after.resource.id, label, access_mode: desiredMode, status: 'ok', verification: null });
        expect([...output.granted_user_ids].sort()).toEqual(desiredUsers);
        expect(after.grants).toEqual(desiredUsers.map(user => ({ user, by: userId })));
        expect(after.resource.mode).toBe(desiredMode);
        if (create || rotate) {
          const expected = create ? region : rotated;
          expect(output).not.toHaveProperty('value');
          expect(output).not.toHaveProperty('value_enc');
          expect(after.resource.value).not.toContain(expected);
          expect(decryptAccountSecret(accountId, after.resource.value)).toBe(expected);
          expect(after.resource).toMatchObject({ cooldown: null, reauth: null, verification: null });
          if (rotate) expect(after.resource.id).toBe(secretId);
        } else {
          expect(after.resource).toEqual({ ...before.resource, mode: desiredMode });
        }
      };
      const creatorCanWriteShared = ['named-agent', 'child', 'cron'].includes(cell.caller) || cell.role === 'owner' || cell.role === 'manager';
      const missing = cell.role === 'none' && cell.caller !== 'service-account';
      const allowed = !missing && cell.caller !== 'service-account' && (!(widen || revoke) || creatorCanWriteShared);
      const denial = missing && (cell.caller === 'person' || cell.caller === 'my-kortix')
          ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
          : missing && !create ? { error: true, status: 403, message: 'You do not have access to this workspace' }
            : { error: widen && cell.caller !== 'service-account' ? 'Workspace secret write access required' : 'Forbidden' };
      const result = await cell.request(operation, { params, ...(body ? { body } : {}) });
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(result.status).toBe(403);
        expect(await result.json()).toMatchObject({ code: 'policy_block', operation });
      } else if (cell.sessionCaller && (cell.policy.startsWith('ask') || rotate || remove || revoke || widen)) {
        const id = await cell.approvalId(result, operation);
        await unchanged();
        expect((await cell.resolve(id, cell.decision)).status).toBe(missing ? 403 : 200);
        if (missing) expect(await cell.held(id)).toMatchObject({ state: 'held' });
        else if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
        else {
          replay = null;
          await cell.runHeldCall(id);
          if (allowed) {
            expect(await cell.held(id)).toMatchObject({ state: 'ok' });
            await success(replayed());
            return;
          }
          expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        }
      } else if (allowed) {
        await success(result);
        return;
      } else {
        expect(result.status, operation).toBe(403);
        expect(await result.json(), operation).toMatchObject(denial);
      }
      await unchanged();
    } finally {
      if (memberId) {
        // Removing the last live member would reclaim this workspace before the next operation.
        await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, accountId), eq(accountMembers.userId, memberId)));
        await db.execute(sql`delete from auth.users where id = ${memberId}::uuid`);
      }
    }
  };
}
registerAuthorizationMatrix('connections-resource-lifecycle', contracts, { repoUrl: 'file:///nonexistent/account-resource-lifecycle.git' });
