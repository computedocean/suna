import { expect } from 'bun:test';
import { accountTokens } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const mintOperations = ['accounts.tokens.create', 'tokens.create', 'keys.create', 'cli_tokens.create'];
registerAuthorizationMatrix('identity-mint', Object.fromEntries(mintOperations.map(operation => [operation,
  async (cell: AuthorizationMatrixCell) => {
    const name = `synthetic-${operation}`;
    const rows = () => db.select({ id: accountTokens.tokenId, name: accountTokens.name, user: accountTokens.userId,
      workspace: accountTokens.projectId, session: accountTokens.sessionId, scopes: accountTokens.scopes })
      .from(accountTokens).where(eq(accountTokens.accountId, cell.accountId)).orderBy(accountTokens.tokenId);
    const before = await rows();
    const response = await cell.request(operation, { body: { name, ...(operation === 'accounts.tokens.create' ? { account_id: cell.accountId } : {}) } });
    // The global personal surface refuses a session key before the mint IAM
    // check. Workspace mint surfaces reach the person-only credential leaf.
    const allowed = cell.caller === 'person' && cell.role !== 'none'
      && (operation !== 'cli_tokens.create' || cell.role === 'owner' || cell.role === 'manager');
    expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(allowed ? 201 : 403);
    if (allowed) {
      const body = await response.json();
      const id = operation === 'keys.create' ? body.key_id : body.token_id;
      expect(id).toEqual(expect.any(String));
      expect(body).toMatchObject({ name, status: 'active' });
      expect(typeof body.secret_key === 'string').toBe(true);
      expect(await rows()).toEqual(expect.arrayContaining([{ id, name, user: cell.userId,
        workspace: operation === 'accounts.tokens.create' ? null : cell.projectId, session: null, scopes: null }]));
    } else {
      const body = await response.json();
      if (cell.sessionCaller && operation === 'accounts.tokens.create') expect(body).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
      else expect(body).toMatchObject({ error: expect.anything() });
      expect(await rows()).toEqual(before);
    }
  },
])));
