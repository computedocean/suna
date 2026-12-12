import { expect } from 'bun:test';
import { accountTokens, oauthClients, oauthConsents } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// A personal key is independent of workspace membership. Session keys meet
// the person-route fence before agent rules; standalone bots meet the handler.
async function personResult(cell: AuthorizationMatrixCell, response: Response, assertPerson: () => Promise<void>) {
  expect(response.status).toBe(cell.caller === 'person' ? 200 : 403);
  if (cell.caller === 'person') await assertPerson();
  else if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
  else expect(await response.json()).toMatchObject({ error: expect.any(String) });
}

registerAuthorizationMatrix('identity-personal', {
  'me.tokens.list': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('me.tokens.list');
    await personResult(cell, response, async () => {
      const rows = await db.select({ id: accountTokens.tokenId }).from(accountTokens)
        .where(and(eq(accountTokens.accountId, cell.accountId), eq(accountTokens.userId, cell.userId)));
      expect(await response.json()).toEqual([expect.objectContaining({ token_id: rows[0]?.id, name: 'fixture-person', project_id: null })]);
    });
  },
  'me.tokens.delete': async (cell: AuthorizationMatrixCell) => {
    const target = await createAccountToken({ accountId: cell.accountId, userId: cell.userId, name: 'personal-revoke-target' });
    const response = await cell.request('me.tokens.delete', { params: { tokenId: target.tokenId } });
    await personResult(cell, response, async () => expect(await response.json()).toEqual({ ok: true }));
    const [row] = await db.select({ status: accountTokens.status }).from(accountTokens).where(eq(accountTokens.tokenId, target.tokenId));
    expect(row).toEqual({ status: cell.caller === 'person' ? 'revoked' : 'active' });
  },
  'oauth.grants.list': async (cell: AuthorizationMatrixCell) => {
    const [client] = await db.insert(oauthClients).values({ accountId: cell.accountId, name: 'Synthetic consent app', clientType: 'public', clientSecretHash: '',
      redirectUris: ['http://localhost:4321/callback'], scopes: ['profile'] }).returning({ id: oauthClients.clientId });
    if (!client) throw new Error('Missing synthetic OAuth client');
    await db.insert(oauthConsents).values({ userId: cell.userId, clientId: client.id, scopes: ['profile'] });
    const response = await cell.request('oauth.grants.list');
    await personResult(cell, response, async () => expect(await response.json()).toMatchObject({ grants: [{
      client_id: client.id, name: 'Synthetic consent app', client_type: 'public', scopes: ['profile'], active: false, last_active_at: null,
    }] }));
  },
  'oauth.grants.delete': async (cell: AuthorizationMatrixCell) => {
    const [client] = await db.insert(oauthClients).values({ accountId: cell.accountId, name: 'Synthetic revoke app', clientType: 'public', clientSecretHash: '',
      redirectUris: ['http://localhost:4321/callback'], scopes: ['profile'] }).returning({ id: oauthClients.clientId });
    if (!client) throw new Error('Missing synthetic OAuth client');
    await db.insert(oauthConsents).values({ userId: cell.userId, clientId: client.id, scopes: ['profile'] });
    const response = await cell.request('oauth.grants.delete', { params: { clientId: client.id } });
    await personResult(cell, response, async () => expect(await response.json()).toEqual({ ok: true, revoked_tokens: 0 }));
    expect(await db.select({ id: oauthConsents.id }).from(oauthConsents).where(eq(oauthConsents.clientId, client.id)))
      .toHaveLength(cell.caller === 'person' ? 0 : 1);
  },
});
