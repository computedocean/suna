import { expect, mock } from 'bun:test';
import { projectSessionGroups, projectSessions } from '@kortix/db';
import type { SpaceTab } from '@kortix/api-contract';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep held-call execution and storage real; no cloud resume is delivered.
// eslint-disable-next-line kortix-api/projects-surface -- Only the cloud runtime delivery collaborator is replaced.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function group(cell: AuthorizationMatrixCell, name = 'Synthetic group') {
  const groupId = crypto.randomUUID();
  await db.insert(projectSessionGroups).values({ groupId, accountId: cell.accountId, projectId: cell.projectId,
    name, createdBy: cell.userId, visibility: 'project', position: (await rows(cell.projectId)).length });
  return groupId;
}
const rows = (projectId: string) => db.select().from(projectSessionGroups).where(eq(projectSessionGroups.projectId, projectId)).orderBy(projectSessionGroups.groupId);

async function execute(cell: AuthorizationMatrixCell, operation: string, input: { params?: Record<string, string>; body?: object }, expected: object, status = 200) {
  const before = await rows(cell.projectId);
  const response = await cell.request(operation, input);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await rows(cell.projectId)).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'approve') {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(id);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status });
        return true;
      }
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status, operation).toBe(allowed ? status : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toMatchObject(expected);
      return true;
    }
    expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  expect(await rows(cell.projectId)).toEqual(before);
  return false;
}

async function human(cell: AuthorizationMatrixCell, operation: string, groupId: string, body?: object) {
  const before = await rows(cell.projectId);
  const response = await cell.request(operation, { params: { groupId }, body });
  const allowed = cell.caller === 'person' && cell.role !== 'none';
  expect(response.status).toBe(allowed ? 200 : 403);
  const output = await response.json();
  if (!allowed) {
    if (cell.sessionCaller) expect(output).toMatchObject({ code: 'session_bound_caller', operation });
    else if (cell.caller === 'service-account') expect(output).toMatchObject({ code: 'group_manage_forbidden' });
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    expect(await rows(cell.projectId)).toEqual(before);
  }
  return { allowed, output };
}

registerAuthorizationMatrix('sessions-groups', {
  'session_groups.list': async cell => {
    const groupId = await group(cell);
    await execute(cell, 'session_groups.list', {}, { groups: [expect.objectContaining({ group_id: groupId, name: 'Synthetic group', visibility: 'project', session_count: 0 })] });
  },
  'session_groups.create': async cell => {
    const allowed = await execute(cell, 'session_groups.create', { body: { name: 'Synthetic new group', description: 'Local only' } },
      { name: 'Synthetic new group', description: 'Local only', visibility: 'private', member_ids: [] }, 201);
    const stored = (await rows(cell.projectId)).filter(row => row.name === 'Synthetic new group');
    expect(stored).toHaveLength(allowed ? 1 : 0);
    if (allowed) expect(stored[0]).toMatchObject({ name: 'Synthetic new group', description: 'Local only', visibility: 'private' });
  },
  'session_groups.update': async cell => {
    const groupId = await group(cell, 'Update group');
    const allowed = await execute(cell, 'session_groups.update', { params: { groupId }, body: { name: 'Renamed local group' } },
      { group_id: groupId, name: 'Renamed local group' });
    const stored = (await rows(cell.projectId)).find(row => row.groupId === groupId);
    expect(stored?.name).toBe(allowed ? 'Renamed local group' : 'Update group');
  },
  'session_groups.order.set': async cell => {
    const before = await rows(cell.projectId);
    const first = await group(cell, 'Order first');
    const second = await group(cell, 'Order second');
    const ids = [...before.map(row => row.groupId), first, second].reverse();
    const allowed = await execute(cell, 'session_groups.order.set', { body: { group_ids: ids } },
      { groups: ids.map(group_id => expect.objectContaining({ group_id })) });
    if (allowed) expect((await rows(cell.projectId)).sort((a, b) => a.position - b.position).map(row => row.groupId)).toEqual(ids);
  },
  'session_groups.tabs.set': async cell => {
    const groupId = await group(cell, 'Tabs group');
    const tabs: SpaceTab[] = [{ id: 'notes', title: 'Local notes', kind: 'file', ref: '/Company/notes.md' }];
    const allowed = await execute(cell, 'session_groups.tabs.set', { params: { groupId }, body: { tabs } }, { group_id: groupId, tabs });
    expect((await rows(cell.projectId)).find(row => row.groupId === groupId)?.tabs).toEqual(allowed ? tabs : []);
  },
  'session_groups.sharing.set': async cell => {
    const groupId = await group(cell, 'Sharing group');
    const { allowed, output } = await human(cell, 'session_groups.sharing.set', groupId, { visibility: 'private', member_ids: [] });
    if (allowed) expect(output).toMatchObject({ group_id: groupId, visibility: 'private', member_ids: [] });
    expect((await rows(cell.projectId)).find(row => row.groupId === groupId)?.visibility).toBe(allowed ? 'private' : 'project');
  },
  'session_groups.delete': async cell => {
    const groupId = await group(cell, 'Delete group');
    const { allowed, output } = await human(cell, 'session_groups.delete', groupId);
    if (allowed) expect(output).toEqual({ ok: true });
    expect((await rows(cell.projectId)).some(row => row.groupId === groupId)).toBe(!allowed);
  },
  'sessions.group.set': async cell => {
    const groupId = await group(cell, 'Session folder');
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, projectId: cell.projectId, accountId: cell.accountId,
      branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
    const allowed = await execute(cell, 'sessions.group.set', { params: { sessionId }, body: { group_id: groupId } }, { session_id: sessionId, group_id: groupId });
    const [stored] = await db.select({ groupId: projectSessions.groupId }).from(projectSessions).where(eq(projectSessions.sessionId, sessionId));
    expect(stored?.groupId).toBe(allowed ? groupId : null);
  },
}, { metadata: { experimental: { session_groups: true } } });
