import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { oauthClients } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

registerAuthorizationMatrix('iam-oauth-revoke', { 'iam.oauth_clients.delete': async (cell) => {
  const clientId = crypto.randomUUID();
  await db.insert(oauthClients).values({ clientId, accountId: cell.accountId, name: 'Revocation target',
    clientSecretHash: createHash('sha256').update(clientId).digest('hex'), clientType: 'public',
    redirectUris: ['http://127.0.0.1/callback'], scopes: ['profile'] });
  try {
    const applied = await assertIamOperation(cell, 'iam.oauth_clients.delete', { params: { clientId } }, {
      allowed: accountAdmin(cell), output: { deleted: true },
    });
    const rows = await db.select({ name: oauthClients.name, active: oauthClients.active }).from(oauthClients)
      .where(eq(oauthClients.clientId, clientId));
    expect(rows).toEqual(applied ? [] : [{ name: 'Revocation target', active: true }]);
  } finally {
    await db.delete(oauthClients).where(eq(oauthClients.clientId, clientId));
  }
} });
