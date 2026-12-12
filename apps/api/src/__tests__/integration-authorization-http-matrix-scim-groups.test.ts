import { expect } from 'bun:test';
import { accountGroups } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { assertScimRefusals, enableLocalScim, scimCore, scimMessages } from './helpers/scim-directory-contract';

enableLocalScim();
const schema = `${scimCore}Group`;
const methods = {
  'scim.groups.list': 'GET', 'scim.groups.get': 'GET', 'scim.groups.create': 'POST',
  'scim.groups.update': 'PATCH', 'scim.groups.replace': 'PUT', 'scim.groups.delete': 'DELETE',
};

registerAuthorizationMatrix('scim-groups', Object.fromEntries(Object.entries(methods).map(([id, method]) => [
  id, async (cell: AuthorizationMatrixCell) => {
    const groupId = crypto.randomUUID();
    const displayName = `Local group ${groupId}`;
    const updatedName = `Updated group ${groupId}`;
    const creating = method === 'POST';
    const stored = () => db.select({ id: accountGroups.groupId, name: accountGroups.name, source: accountGroups.source })
      .from(accountGroups).where(and(eq(accountGroups.accountId, cell.accountId), creating
        ? eq(accountGroups.name, displayName) : eq(accountGroups.groupId, groupId)));
    if (!creating) await db.insert(accountGroups).values({ groupId, accountId: cell.accountId, name: displayName, source: 'scim' });
    const initial: Awaited<ReturnType<typeof stored>> = creating ? [] : [{ id: groupId, name: displayName, source: 'scim' }];
    expect(await stored()).toEqual(initial);
    const input = id === 'scim.groups.list' ? { query: { filter: `displayName eq "${displayName}"` } }
      : creating ? { body: { schemas: [schema], displayName, members: [] } }
      : method === 'PATCH' ? { params: { groupId }, body: { schemas: [`${scimMessages}PatchOp`], Operations: [{ op: 'replace', path: 'displayName', value: updatedName }] } }
      : method === 'PUT' ? { params: { groupId }, body: { schemas: [schema], displayName: updatedName, members: [] } }
      : { params: { groupId } };
    const credential = await assertScimRefusals(cell, id, method, input, async () => { expect(await stored()).toEqual(initial); });
    const response = await cell.request(id, { ...input, credential });
    const resource = { schemas: [schema], id: groupId, displayName, members: [] };
    if (method === 'DELETE') {
      expect(response.status).toBe(204);
      expect(await stored()).toEqual([]);
    } else if (creating) {
      expect(response.status).toBe(201);
      const [created] = await stored();
      expect(created).toMatchObject({ name: displayName, source: 'scim' });
      expect(await response.json()).toMatchObject({ ...resource, id: created?.id });
    } else {
      expect(response.status).toBe(200);
      if (id === 'scim.groups.list') expect(await response.json()).toMatchObject({ schemas: [`${scimMessages}ListResponse`], totalResults: 1, Resources: [expect.objectContaining(resource)] });
      else if (method === 'GET') expect(await response.json()).toMatchObject(resource);
      else expect(await response.json()).toMatchObject({ ...resource, displayName: updatedName });
      expect(await stored()).toEqual(method === 'GET' ? initial : [{ id: groupId, name: updatedName, source: 'scim' }]);
    }
  },
])));
