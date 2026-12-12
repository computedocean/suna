import { expect } from 'bun:test';
import { accountInvitations, accountScimUsers } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertScimRefusals, enableLocalScim, scimCore, scimMessages } from './helpers/scim-directory-contract';

enableLocalScim();
const schema = `${scimCore}User`;
const updatedName = 'Updated directory user';
const methods = {
  'scim.users.list': 'GET', 'scim.users.get': 'GET', 'scim.users.create': 'POST',
  'scim.users.update': 'PATCH', 'scim.users.replace': 'PUT', 'scim.users.delete': 'DELETE',
};

registerAuthorizationMatrix('scim-users', Object.fromEntries(Object.entries(methods).map(([id, method]) => [
  id, async (cell: AuthorizationMatrixCell) => {
    const userId = crypto.randomUUID();
    const userName = `${userId}@example.test`;
    const displayName = 'Original directory user';
    const creating = method === 'POST';
    const stored = () => db.select({ id: accountScimUsers.scimId, active: accountScimUsers.active, profile: accountScimUsers.profile, deletedAt: accountScimUsers.deletedAt })
      .from(accountScimUsers).where(and(eq(accountScimUsers.accountId, cell.accountId), eq(accountScimUsers.userName, userName)));
    const invitations = () => db.select({ id: accountInvitations.inviteId }).from(accountInvitations)
      .where(and(eq(accountInvitations.accountId, cell.accountId), eq(accountInvitations.email, userName)));
    // These are synthetic pending directory users without real members or boxes.
    if (!creating) await db.insert(accountScimUsers).values({ accountId: cell.accountId, scimId: userId, userName, profile: { displayName } });
    const initial = creating ? [] : [{ id: userId, active: true, profile: { displayName }, deletedAt: null }];
    const assertUnchanged = async () => { expect(await stored()).toEqual(initial); expect(await invitations()).toEqual([]); };
    await assertUnchanged();
    const input = id === 'scim.users.list' ? { query: { filter: `userName eq "${userName}"` } }
      : creating ? { body: { schemas: [schema], userName, displayName, active: true } }
      : method === 'PATCH' ? { params: { userId }, body: { schemas: [`${scimMessages}PatchOp`], Operations: [{ op: 'replace', path: 'displayName', value: updatedName }] } }
      : method === 'PUT' ? { params: { userId }, body: { schemas: [schema], userName, displayName: updatedName, active: true } }
      : { params: { userId } };
    const credential = await assertScimRefusals(cell, id, method, input, assertUnchanged);
    const response = await cell.request(id, { ...input, credential });
    const resource = { schemas: [schema], id: userId, userName, displayName, active: true };
    if (method === 'DELETE') {
      expect(response.status).toBe(204);
      expect(await stored()).toMatchObject([{ id: userId, active: false, deletedAt: expect.any(Date) }]);
      expect(await invitations()).toEqual([]);
    } else if (creating) {
      expect(response.status).toBe(201);
      const [created] = await stored();
      expect(created).toMatchObject({ active: true, profile: { displayName }, deletedAt: null });
      expect(await response.json()).toMatchObject({ ...resource, id: created?.id });
      expect(await invitations()).toEqual([{ id: created?.id }]);
    } else {
      expect(response.status).toBe(200);
      if (id === 'scim.users.list') expect(await response.json()).toMatchObject({ schemas: [`${scimMessages}ListResponse`], totalResults: 1, Resources: [expect.objectContaining(resource)] });
      else if (method === 'GET') expect(await response.json()).toMatchObject(resource);
      else expect(await response.json()).toMatchObject({ ...resource, displayName: updatedName });
      if (method === 'GET') await assertUnchanged();
      else expect(await stored()).toMatchObject([{ id: userId, active: true, profile: { displayName: updatedName }, deletedAt: null }]);
    }
  },
])));
