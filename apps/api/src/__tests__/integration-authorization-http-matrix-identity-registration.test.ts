import { afterAll, expect } from 'bun:test';
import { oauthClients } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { verifySecretKey } from '../shared/crypto';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const created: string[] = [];
afterAll(async () => {
  for (const id of created) await db.delete(oauthClients).where(eq(oauthClients.clientId, id));
});
const callers = ['person', 'my-kortix', 'named-agent', 'child', 'cron', 'service-account'];
const roles = ['owner', 'manager', 'member', 'none'];
const policies = ['allow', 'ask-approve', 'ask-deny', 'deny'];

registerAuthorizationMatrix('identity-registration', {
  'oauth.clients.register': async (cell: AuthorizationMatrixCell) => {
    // Each synthetic client has its own test proxy address. This is an
    // unauthenticated protocol, not an agent workspace operation.
    const index = callers.indexOf(cell.caller) * 16 + roles.indexOf(cell.role) * 4 + policies.indexOf(cell.policy) + 1;
    for (const method of ['none', 'client_secret_post']) {
      const response = await cell.request('oauth.clients.register', { headers: { 'x-real-ip': `192.0.2.${index}` }, body: {
        client_name: 'Synthetic registered client', redirect_uris: ['http://localhost:4321/callback'],
        scope: 'profile email', token_endpoint_auth_method: method,
      } });
      expect(response.status).toBe(201);
      const body = await response.json();
      const clientId = body.client_id;
      expect(typeof clientId === 'string').toBe(true);
      expect(body).toMatchObject({ client_name: 'Synthetic registered client',
        redirect_uris: ['http://localhost:4321/callback'], scope: 'profile email', token_endpoint_auth_method: method,
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
      created.push(clientId);
      const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId));
      expect(row).toMatchObject({ accountId: null, createdBy: null, clientType: method === 'none' ? 'public' : 'confidential',
        active: true, redirectUris: ['http://localhost:4321/callback'], scopes: ['profile', 'email'] });
      if (method === 'none') expect(body).not.toHaveProperty('client_secret');
      else {
        expect(typeof body.client_secret === 'string').toBe(true);
        expect(verifySecretKey(body.client_secret, row?.clientSecretHash ?? '')).toBe(true);
      }
      expect(body).not.toHaveProperty('client_secret_hash');
    }
  },
});
