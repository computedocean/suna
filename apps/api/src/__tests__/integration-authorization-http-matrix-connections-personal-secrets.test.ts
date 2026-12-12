import { afterAll, expect, mock } from 'bun:test';
import { accountMembers, connectorHeldCalls, projectSecrets, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { insertIntoView } from './helpers/compat-views';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Synthetic envelopes and SQL read-back prove at-rest storage, not runtime delivery.
import { decryptProjectSecret, encryptProjectSecret } from '../projects/secrets/envelope';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep the existing delivery seam inert before importing the assembled app.
// Authentication, authorization, encryption and SQL all remain real.
// eslint-disable-next-line kortix-api/projects-surface -- Replace only sandbox delivery, never the secret route or persistence.
const sync = await import('../projects/lib/sandbox-env-sync');
const propagate = mock(async (_projectId: string, _options?: { refreshModels?: boolean }) => ({ ok: true }));
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...sync, propagateProjectSecretsToActiveSandboxes: propagate }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const people: string[] = [];
const contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>> = {};
for (const operation of ['secrets.personal.set', 'secrets.personal.delete']) contracts[operation] = async cell => {
  const name = operation.endsWith('.set') ? 'MATRIX_PERSONAL_SET' : 'MATRIX_PERSONAL_DELETE';
  const value = crypto.randomUUID();
  const replacement = crypto.randomUUID();
  // Standalone service accounts use their own synthetic principal, not their creator.
  const [service] = cell.caller === 'service-account'
    ? await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId))
    : [];
  if (cell.caller === 'service-account' && !service) throw new Error('Missing standalone service account');
  const principal = service?.id ?? cell.userId;
  // A distinct human proves the principal comes from the credential, not input.
  const otherOwner = crypto.randomUUID();
  people.push(otherOwner);
  await db.execute(sql`insert into auth.users (id, email) values (${otherOwner}::uuid, ${`${otherOwner}@example.test`})`);
  try {
    await db.insert(projectSecrets).values([
      { projectId: cell.projectId, identifier: name, name, valueEnc: encryptProjectSecret(cell.projectId, crypto.randomUUID()) },
      { projectId: cell.projectId, identifier: name, name, ownerUserId: otherOwner, valueEnc: encryptProjectSecret(cell.projectId, crypto.randomUUID()), active: false },
      ...(service ? [{ projectId: cell.projectId, identifier: name, name, ownerUserId: cell.userId,
        valueEnc: encryptProjectSecret(cell.projectId, crypto.randomUUID()) }] : []),
      ...(operation.endsWith('.delete') ? [{ projectId: cell.projectId, identifier: name, name, ownerUserId: principal,
        valueEnc: encryptProjectSecret(cell.projectId, value) }] : []),
    ]);
    const stored = () => db.select().from(projectSecrets).where(eq(projectSecrets.projectId, cell.projectId)).orderBy(projectSecrets.secretId);
    const before = await stored();
    const others = before.filter(row => row.ownerUserId !== principal);
    const unchanged = async () => {
      expect(await stored()).toEqual(before);
      expect(propagate).not.toHaveBeenCalled();
      expect(await db.select({ id: connectorHeldCalls.executionId }).from(connectorHeldCalls).where(eq(connectorHeldCalls.projectId, cell.projectId))).toEqual([]);
    };
    propagate.mockClear();
    const request = (body?: Record<string, unknown>, credential?: string) => cell.request(operation, {
      params: { name: name.toLowerCase() }, ...(body ? { body } : {}), ...(credential ? { credential } : {}),
    });
    const response = await request(operation.endsWith('.set') ? { value, active: false, owner_user_id: otherOwner } : undefined);
    if (cell.sessionCaller) {
      // These human-exposed operations are refused before agent policies can
      // ask or run them. In particular, Ask must not enqueue a secret write.
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation });
      await unchanged();
      return;
    }
    if (cell.caller === 'person' && cell.role === 'none') {
      expect(response.status).toBe(403);
      await unchanged();
      return;
    }
    const metadata = async (result: Response, active: boolean) => {
      expect(result.status).toBe(200);
      const body = await result.json();
      expect(body).toMatchObject({ identifier: name, name, configured: true, mine: { active, status: 'ok' },
        effective_source: active ? 'mine' : 'shared', can_manage_shared: cell.caller === 'person' && cell.role !== 'member' });
      for (const field of ['value', 'value_enc', 'valueEnc', 'owner_user_id', 'ownerUserId']) expect(body).not.toHaveProperty(field);
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain(value);
      expect(serialized).not.toContain(replacement);
      for (const row of await stored()) {
        expect(serialized).not.toContain(row.valueEnc);
        expect(serialized).not.toContain(decryptProjectSecret(cell.projectId, row.valueEnc));
      }
    };
    const own = async (plaintext: string, active: boolean) => {
      const rows = await stored();
      expect(rows.filter(row => row.ownerUserId !== principal)).toEqual(others);
      const mine = rows.filter(row => row.ownerUserId === principal);
      expect(mine).toHaveLength(1);
      const row = mine[0];
      if (!row) throw new Error('Missing personal secret after successful write');
      expect(row).toMatchObject({ name, identifier: name, active, createdBy: principal });
      expect(row.valueEnc).toStartWith('v1:');
      expect(row.valueEnc).not.toContain(plaintext);
      expect(decryptProjectSecret(cell.projectId, row.valueEnc)).toBe(plaintext);
      return row;
    };
    expect(response.status, `${operation}/${cell.caller}/${cell.role}: initial mutation`).toBe(200);
    expect(propagate.mock.calls).toEqual([[cell.projectId, { refreshModels: false }]]);
    if (operation.endsWith('.delete')) {
      expect(await response.json()).toEqual({ ok: true });
      expect(await stored()).toEqual(others);
      // A repeated delete is idempotent and still cannot delete the other owner.
      expect((await request()).status).toBe(200);
      expect(await stored()).toEqual(others);
    } else {
      await metadata(response, false);
      const created = await own(value, false);
      await metadata(await request({ value: replacement, active: true, owner_user_id: otherOwner }), true);
      const updated = await own(replacement, true);
      expect(updated.secretId).toBe(created.secretId);
      expect(updated.valueEnc).not.toBe(created.valueEnc);
      // Active-only updates preserve the encrypted value; empty input is inert.
      await metadata(await request({ active: false }), false);
      expect((await own(replacement, false)).valueEnc).toBe(updated.valueEnc);
      const stable = await stored();
      const calls = propagate.mock.calls.length;
      expect((await request({})).status).toBe(400);
      expect(await stored()).toEqual(stable);
      expect(propagate.mock.calls).toHaveLength(calls);
      // An active-only request cannot create an empty override.
      const missing = await cell.request(operation, { params: { name: `${name}_ABSENT` }, body: { active: true } });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({ error: 'value is required to create an override' });
      expect(await stored()).toEqual(stable);
      expect(propagate.mock.calls).toHaveLength(calls);
    }
    const callerRows = (await stored()).filter(row => row.ownerUserId !== otherOwner);
    await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId: otherOwner, accountRole: 'member' });
    const otherCredential = (await createAccountToken({ accountId: cell.accountId, userId: otherOwner, name: 'fixture-other-owner' })).secretKey;
    const otherResponse = await request(operation.endsWith('.set') ? { value: replacement, active: true, owner_user_id: principal } : undefined, otherCredential);
    expect(otherResponse.status, `${operation}/${cell.caller}/${cell.role}: different principal`).toBe(200);
    const remaining = await stored();
    expect(remaining.filter(row => row.ownerUserId !== otherOwner)).toEqual(callerRows);
    if (operation.endsWith('.delete')) {
      expect(await otherResponse.json()).toEqual({ ok: true });
      expect(remaining.filter(row => row.ownerUserId === otherOwner)).toEqual([]);
    } else {
      const theirs = remaining.filter(row => row.ownerUserId === otherOwner);
      expect(theirs).toHaveLength(1);
      const row = theirs[0];
      if (!row) throw new Error('Missing different-principal secret');
      const original = others.find(row => row.ownerUserId === otherOwner);
      if (!original) throw new Error('Missing original different-principal secret');
      expect(row.secretId).toBe(original.secretId);
      expect(decryptProjectSecret(cell.projectId, row.valueEnc)).toBe(replacement);
      const serialized = JSON.stringify(await otherResponse.json());
      for (const row of remaining) {
        expect(serialized).not.toContain(row.valueEnc);
        expect(serialized).not.toContain(decryptProjectSecret(cell.projectId, row.valueEnc));
      }
    }
  } finally {
    await db.delete(projectSecrets).where(eq(projectSecrets.projectId, cell.projectId));
  }
};

registerAuthorizationMatrix('connections-personal-secrets', contracts);
// Keep extra members until both operations finish: deleting a workspace's
// last human member reclaims the account and would invalidate the next contract.
afterAll(async () => {
  for (const id of people) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
});
