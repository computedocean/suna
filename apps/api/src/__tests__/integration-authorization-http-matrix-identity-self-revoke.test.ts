import { expect } from 'bun:test';
import { accountTokens } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('identity-self-revoke', {
  'me.tokens.revoke_self': async (cell: AuthorizationMatrixCell) => {
    const [before] = await db.select({ id: accountTokens.tokenId, status: accountTokens.status }).from(accountTokens)
      .where(and(eq(accountTokens.accountId, cell.accountId), eq(accountTokens.name, 'fixture-person')));
    expect(before).toMatchObject({ status: 'active' });
    const response = await cell.request('me.tokens.revoke_self');
    expect(response.status).toBe(cell.caller === 'person' ? 200 : 403);
    if (cell.caller === 'person') {
      expect(await response.json()).toEqual({ ok: true });
      expect((await cell.request('me.get')).status).toBe(401);
    } else if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    else expect(await response.json()).toMatchObject({ code: 'person_route' });
    const [after] = await db.select({ status: accountTokens.status }).from(accountTokens).where(eq(accountTokens.tokenId, before?.id ?? ''));
    expect(after).toEqual({ status: cell.caller === 'person' ? 'revoked' : 'active' });
  },
});
