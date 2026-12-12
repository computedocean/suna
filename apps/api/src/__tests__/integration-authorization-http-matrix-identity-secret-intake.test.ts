import { expect, mock } from 'bun:test';
import { projectSecrets } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { mintSetupLink } from '../setup-links/token';
import { decryptProjectSecret, encryptProjectSecret } from '../projects/surface';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep sandbox delivery offline; link validation and encrypted storage remain real.
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the delivery adapter from the assembled app.
const sync = await import('../projects/lib/sandbox-env-sync');
mock.module('../projects/lib/sandbox-env-sync', () => ({ ...sync, propagateProjectSecretsToActiveSandboxes: async () => ({ ok: true }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const read = 'setup_links.secret.get';
const submit = 'setup_links.secret.submit';
const field = { name: 'SYNTHETIC_MATRIX_SECRET', label: 'Synthetic fixture' };
const beforeValue = 'preexisting-synthetic-value';
const submittedValue = 'submitted-synthetic-value';
const link = (cell: AuthorizationMatrixCell, expiresAt?: number) => mintSetupLink(cell.projectId, {
  kind: 'secret', fields: [field], scope: 'connector', uid: null, sid: null,
}, { expiresAt });
// Older than the published one-minute clock-skew allowance.
const expiredLink = (cell: AuthorizationMatrixCell) => link(cell, Date.now() - 120_000).token;
const rows = (projectId: string) => db.select().from(projectSecrets).where(eq(projectSecrets.projectId, projectId));
let clientNumber = 0;
const headers = () => ({ 'x-real-ip': `192.0.2.${++clientNumber}` });

registerAuthorizationMatrix('identity-secret-intake', {
  [read]: async cell => {
    const issued = link(cell);
    const client = headers();
    await db.insert(projectSecrets).values({
      projectId: cell.projectId, identifier: field.name, name: field.name,
      scope: 'connector', valueEnc: encryptProjectSecret(cell.projectId, beforeValue),
    });
    const before = await rows(cell.projectId);
    const response = await cell.request(read, { params: { token: issued.token }, headers: client });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      kind: 'secret', scope: 'connector', fields: [{ ...field, description: null }],
      expires_at: new Date(issued.expiresAt).toISOString(), requester: null,
      project_name: `http-auth-${cell.caller}-${cell.role}-${cell.policy}`,
    });
    const expired = await cell.request(read, { params: { token: expiredLink(cell) }, headers: client });
    expect(expired.status).toBe(410);
    expect(await rows(cell.projectId)).toEqual(before);
    await db.delete(projectSecrets).where(eq(projectSecrets.projectId, cell.projectId));
  },
  [submit]: async cell => {
    const body = { values: { [field.name]: submittedValue, NOT_REQUESTED: 'ignored' } };
    const client = headers();
    const expired = await cell.request(submit, { params: { token: expiredLink(cell) }, body, headers: client });
    expect(expired.status).toBe(410);
    expect(await rows(cell.projectId)).toEqual([]);

    const live = link(cell);
    // The local DB stores millisecond timestamps; separate issue and write times.
    await Bun.sleep(5);
    const params = { token: live.token };
    const response = await cell.request(submit, { params, body, headers: client });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, saved: [field.name] });
    const stored = await rows(cell.projectId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ identifier: field.name, name: field.name, ownerUserId: null, scope: 'connector' });
    const [row] = stored;
    if (!row) throw new Error('Expected the persisted synthetic value');
    expect(row.valueEnc !== submittedValue).toBe(true);
    expect(decryptProjectSecret(cell.projectId, row.valueEnc)).toBe(submittedValue);
    const repeated = await cell.request(submit, { params, body, headers: client });
    expect(repeated.status).toBe(409);
    expect(await rows(cell.projectId)).toEqual(stored);
  },
});
