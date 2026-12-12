import { expect } from 'bun:test';
import { chatInstalls } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { readChannelAccess } from '../channels/core/channel-access';
import { db } from '../shared/db';
import { metadataMergeSubtree, projectsView, updateProjectRows } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const actions = ['users.list', 'allowed_users.set', 'allowed_users.add', 'allowed_users.remove', 'access_requests.dismiss'];
const operations = ['telegram', 'discord'].flatMap(platform => actions.map(action => `channels.${platform}.${action}`));

registerAuthorizationMatrix('channels-access', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const platform = operation.includes('.telegram.') ? 'telegram' : 'discord';
  const action = operation.slice(`channels.${platform}.`.length);
  const allowed = '123456789012345678';
  const requested = '234567890123456789';
  await db.insert(chatInstalls).values({ projectId: cell.projectId, platform, platformTeamId: `fixture-${platform}` }).onConflictDoNothing();
  const original = { allowedUserIds: [allowed], accessRequests: [{ id: requested, username: 'fixture', first_name: 'Synthetic', last_name: null, last_seen: new Date().toISOString() }] };
  await updateProjectRows(eq(projectsView.projectId, cell.projectId), { metadata: metadataMergeSubtree(platform, original) });
  // No provider credential is seeded: list returns stored request names and
  // never calls the provider's profile or photo APIs.
  const input = action === 'allowed_users.set' ? { body: { user_ids: [requested] } }
    : action === 'allowed_users.add' ? { body: { user_id: requested } }
    : action === 'allowed_users.remove' ? { params: { user_id: allowed } }
    : action === 'access_requests.dismiss' ? { params: { user_id: requested } } : {};
  const response = await cell.request(operation, input);
  // Governed named agents use grant ∩ their own default ceiling, never
  // the launcher's role. My Kortix retains its person's current role.
  const authorized = (cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager'))
    || (cell.role !== 'none' && ['named-agent', 'child', 'cron'].includes(cell.caller));
  let ran = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else if (!authorized) expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      else { expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }); ran = true; }
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(authorized ? 200 : 403);
    const output = await response.json();
    if (authorized) {
      ran = true;
      if (action === 'users.list') expect(output).toMatchObject({ allowed: [{ user_id: allowed, known: false }], requests: [{ user_id: requested, username: 'fixture', first_name: 'Synthetic', known: true }] });
      else expect(output).toMatchObject({ allowed_user_ids: action === 'allowed_users.set' ? [requested] : action === 'allowed_users.add' ? [allowed, requested] : action === 'allowed_users.remove' ? [] : [allowed], access_request_count: action === 'allowed_users.remove' ? 1 : 0 });
    } else expect(output.error ?? output.message).toBeTruthy();
  }
  const [saved] = await db.select().from(projectsView).where(eq(projectsView.projectId, cell.projectId));
  const lists = readChannelAccess(saved?.metadata, platform);
  expect(lists.allowedUserIds).toEqual(!ran || action === 'users.list' || action === 'access_requests.dismiss' ? [allowed] : action === 'allowed_users.set' ? [requested] : action === 'allowed_users.add' ? [allowed, requested] : []);
  expect(lists.accessRequests.map(row => row.id)).toEqual(ran && ['allowed_users.set', 'allowed_users.add', 'access_requests.dismiss'].includes(action) ? [] : [requested]);
}])));
