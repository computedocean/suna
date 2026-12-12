import { expect } from 'bun:test';
import { accountMembers, accountTokens } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('workspaces-leave', {
  'workspaces.leave': async cell => {
    const response = await cell.request('workspaces.leave');
    const leaves = cell.caller === 'person' && ['manager', 'member'].includes(cell.role);
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'workspaces.leave' });
    } else if (leaves) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    } else if (cell.caller === 'person' && cell.role === 'owner') {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'Cannot leave as the last owner — transfer ownership first' });
    } else if (cell.caller === 'person') {
      expect(response.status).toBe(403);
      const denied = await response.json();
      expect(denied.message ?? denied.error).toBe('You do not have access to this workspace');
    } else {
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'Not a member' });
    }
    const membership = await db.select({ role: accountMembers.accountRole }).from(accountMembers).where(and(eq(accountMembers.accountId, cell.accountId), eq(accountMembers.userId, cell.userId)));
    expect(membership).toEqual(leaves || cell.role === 'none' ? [] : [{ role: cell.role === 'owner' ? 'owner' : 'member' }]);
    const [credential] = await db.select({ status: accountTokens.status }).from(accountTokens).where(and(eq(accountTokens.accountId, cell.accountId), eq(accountTokens.userId, cell.userId), eq(accountTokens.name, 'fixture-person')));
    expect(credential?.status).toBe(leaves ? 'revoked' : 'active');
  },
});
