import { afterAll, expect } from 'bun:test';
import { accountMembers, projectSpaces, projectSpaceLinks, projectSpaceMembers, projectSessions, serviceAccounts } from '@kortix/db';
import { eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { insertIntoView } from './helpers/compat-views';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const users: string[] = [];
afterAll(async () => { for (const id of users) await db.execute(sql`delete from auth.users where id = ${id}::uuid`); });
const operations = ['spaces.create', 'spaces.links.create', 'spaces.members.add', 'spaces.members.remove'];

registerAuthorizationMatrix('channels-space-writes', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const [sa] = await db.select().from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
  const principalId = cell.caller === 'service-account' ? sa?.serviceAccountId : cell.userId;
  if (!principalId) throw new Error('Missing fixture principal');
  const targetId = crypto.randomUUID();
  users.push(targetId);
  await db.execute(sql`insert into auth.users (id, email) values (${targetId}::uuid, ${`${targetId}@example.test`})`);
  await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId: targetId, accountRole: 'member' });
  const spaceId = crypto.randomUUID();
  await db.insert(projectSpaces).values({ spaceId, accountId: cell.accountId, projectId: cell.projectId, kind: 'channel', slug: `fixture-${spaceId.slice(0, 8)}`, name: 'Fixture channel', createdBy: principalId });
  await db.insert(projectSpaceMembers).values([{ spaceId, userId: principalId }, ...(operation === 'spaces.members.remove' ? [{ spaceId, userId: targetId }] : [])]);
  if (cell.sessionId) await db.update(projectSessions).set({ spaceId }).where(eq(projectSessions.sessionId, cell.sessionId));
  const input: Parameters<AuthorizationMatrixCell['request']>[1] = operation === 'spaces.create' ? { body: { name: 'Synthetic new channel', description: 'Fixture only' } }
    : operation === 'spaces.links.create' ? { params: { spaceId }, body: { url: 'https://example.test/fixture', title: 'Synthetic link' } }
    : operation === 'spaces.members.add' ? { params: { spaceId }, body: { user_ids: [targetId] } }
    : { params: { spaceId, userId: targetId } };
  const response = await cell.request(operation, input);
  const success = operation === 'spaces.create' || operation === 'spaces.links.create' ? 201 : 200;
  let ran = false;
  const check = (output: unknown) => {
    if (operation === 'spaces.create') expect(output).toMatchObject({ name: 'Synthetic new channel', description: 'Fixture only', visibility: 'public' });
    if (operation === 'spaces.links.create') expect(output).toMatchObject({ space_id: spaceId, title: 'Synthetic link', created_by: principalId, pinned: false, url: 'https://example.test/fixture' });
    if (operation === 'spaces.members.add') expect(output).toMatchObject({ members: expect.arrayContaining([expect.objectContaining({ user_id: targetId })]) });
    if (operation === 'spaces.members.remove') expect(output).toMatchObject({ members: expect.not.arrayContaining([expect.objectContaining({ user_id: targetId })]) });
  };
  if (cell.sessionCaller && operation === 'spaces.create') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'session_bound_caller', operation });
  } else if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else { expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${success}`) } }); ran = true; }
    }
  } else {
    const authorized = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(authorized ? success : 403);
    const output = await response.json();
    if (authorized) { check(output); ran = true; }
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  const spaces = await db.select().from(projectSpaces).where(eq(projectSpaces.projectId, cell.projectId));
  const created = spaces.filter(row => row.name === 'Synthetic new channel');
  // Operations share a cell: the earlier successful create remains while
  // later link/member operations verify their own isolated resources.
  if (operation === 'spaces.create') expect(created).toHaveLength(ran ? 1 : 0);
  const links = await db.select().from(projectSpaceLinks).where(eq(projectSpaceLinks.spaceId, spaceId));
  expect(links).toHaveLength(ran && operation === 'spaces.links.create' ? 1 : 0);
  if (links.length) expect(links[0]).toMatchObject({ createdBy: principalId, pinned: false, title: 'Synthetic link' });
  const members = await db.select().from(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, spaceId));
  expect(members.some(row => row.userId === targetId)).toBe(operation === 'spaces.members.add' ? ran : operation === 'spaces.members.remove' && !ran);
}])), { metadata: { experimental: { channels: true } } });
