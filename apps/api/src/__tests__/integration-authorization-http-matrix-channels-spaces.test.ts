import { expect } from 'bun:test';
import { projectSpaces, projectSpaceLinks, projectSpaceMembers, projectSessions, serviceAccounts, type ProjectSpaceTabRecord } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const operations = ['spaces.list', 'spaces.apps.list', 'spaces.links.list', 'spaces.activity.list', 'spaces.members.list', 'spaces.update', 'spaces.tabs.set', 'spaces.links.update', 'spaces.links.delete', 'spaces.join', 'spaces.private.list'];
const tabs: ProjectSpaceTabRecord[] = [{ id: 'fixture-folder', title: 'Fixture folder', kind: 'folder', ref: '/Company/Fixture' }];
const peopleOnly = new Set(['spaces.join', 'spaces.private.list']);

registerAuthorizationMatrix('channels-spaces', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const [sa] = await db.select().from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
  const principalId = cell.caller === 'service-account' ? sa?.serviceAccountId : cell.userId;
  if (!principalId) throw new Error('Missing fixture principal');
  const spaceId = crypto.randomUUID();
  const linkId = crypto.randomUUID();
  await db.insert(projectSpaces).values({ spaceId, accountId: cell.accountId, projectId: cell.projectId, kind: 'channel', slug: `fixture-${spaceId.slice(0, 8)}`, name: 'Fixture channel', createdBy: principalId });
  if (operation !== 'spaces.join') await db.insert(projectSpaceMembers).values({ spaceId, userId: principalId });
  await db.insert(projectSpaceLinks).values({ linkId, spaceId, projectId: cell.projectId, url: 'https://example.test/fixture', title: 'Fixture', createdBy: principalId, pinned: false });
  if (cell.sessionId) await db.update(projectSessions).set({ spaceId }).where(eq(projectSessions.sessionId, cell.sessionId));
  const params = operation === 'spaces.list' || operation === 'spaces.private.list' ? undefined : { spaceId, ...(operation.startsWith('spaces.links.') && operation !== 'spaces.links.list' ? { linkId } : {}) };
  const body = operation === 'spaces.update' ? { description: 'Updated fixture' } : operation === 'spaces.tabs.set' ? { tabs } : operation === 'spaces.links.update' ? { pinned: true } : undefined;
  const expectedStatus = peopleOnly.has(operation) && cell.sessionCaller ? 403
    : cell.role === 'none' && cell.caller !== 'service-account' ? 403
    : operation === 'spaces.private.list' && (cell.caller === 'service-account' || cell.role === 'member') ? 403
    : 200;
  const response = await cell.request(operation, { params, body });
  let ran = false;
  const check = (output: unknown) => {
    if (operation === 'spaces.list') expect(output).toMatchObject({ spaces: expect.arrayContaining([expect.objectContaining({ space_id: spaceId, name: 'Fixture channel' })]) });
    if (operation === 'spaces.apps.list') expect(output).toEqual({ apps: [] });
    if (operation === 'spaces.links.list') expect(output).toMatchObject({ links: [expect.objectContaining({ link_id: linkId, title: 'Fixture', pinned: false })] });
    if (operation === 'spaces.activity.list') expect(output).toEqual({ activity: [] });
    if (operation === 'spaces.members.list' || operation === 'spaces.join') expect(output).toHaveProperty('members');
    if (operation === 'spaces.update') expect(output).toMatchObject({ space_id: spaceId, description: 'Updated fixture' });
    if (operation === 'spaces.tabs.set') expect(output).toMatchObject({ space_id: spaceId, tabs });
    if (operation === 'spaces.links.update') expect(output).toMatchObject({ link: { link_id: linkId, pinned: true } });
    if (operation === 'spaces.links.delete') expect(output).toEqual({ ok: true });
    if (operation === 'spaces.private.list') expect(output).toEqual({ channels: [] });
  };
  if (cell.sessionCaller && !peopleOnly.has(operation) && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && !peopleOnly.has(operation) && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      const result = await cell.held(id);
      if (cell.decision === 'deny') expect(result).toMatchObject({ state: 'cancelled' });
      else if (expectedStatus === 403) expect(result).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      else {
        expect(result).toMatchObject({ state: 'ok' });
        const outcome = result?.outcome;
        if (!outcome || typeof outcome !== 'object' || !('output_preview' in outcome) || typeof outcome.output_preview !== 'string') throw new Error('Missing replay output');
        const replay = JSON.parse(outcome.output_preview);
        expect(replay.status).toBe(200);
        // Held outcomes redact arrays. Persisted mutations below and the
        // direct controls assert their contents.
        if (operation === 'spaces.update' || operation === 'spaces.links.delete') check(replay.data);
        ran = true;
      }
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(expectedStatus);
    const output = await response.json();
    if (expectedStatus === 200) { check(output); ran = true; }
    else if (cell.sessionCaller && peopleOnly.has(operation)) expect(output).toHaveProperty('code', operation === 'spaces.join' ? 'session_bound_caller' : 'operation_not_for_agents');
    else expect(output.error ?? output.message).toBeTruthy();
  }
  if (operation === 'spaces.join') {
    const members = await db.select({ userId: projectSpaceMembers.userId }).from(projectSpaceMembers).where(eq(projectSpaceMembers.spaceId, spaceId));
    expect(members).toEqual(ran ? [{ userId: principalId }] : []);
  }
  const [space] = await db.select().from(projectSpaces).where(eq(projectSpaces.spaceId, spaceId));
  expect(space?.description).toBe(operation === 'spaces.update' && ran ? 'Updated fixture' : null);
  expect(space?.tabs).toEqual(operation === 'spaces.tabs.set' && ran ? tabs : []);
  const links = await db.select().from(projectSpaceLinks).where(eq(projectSpaceLinks.linkId, linkId));
  expect(links).toHaveLength(operation === 'spaces.links.delete' && ran ? 0 : 1);
  if (links.length) expect(links[0]?.pinned).toBe(operation === 'spaces.links.update' && ran);
}])), { metadata: { experimental: { channels: true } } });
