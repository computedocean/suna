import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Neither an edited waiting message nor an approval resume starts a runtime.
// eslint-disable-next-line kortix-api/projects-surface -- Only runtime delivery is disabled; the real queue and handler are exercised.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function queued(cell: AuthorizationMatrixCell) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
  const promptId = crypto.randomUUID();
  const actor = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : cell.userId;
  if (!actor) throw new Error('Missing queued prompt author');
  await db.update(projectSessions).set({ createdBy: actor, agentName: cell.caller === 'my-kortix' ? 'mykortix' : cell.sessionCaller ? 'fixture-agent' : 'mykortix' })
    .where(eq(projectSessions.sessionId, sessionId));
  await db.insert(sessionLifecycleCommands).values({ commandId: promptId, commandType: 'continue_session', source: 'test',
    sessionId, projectId: cell.projectId, accountId: cell.accountId, actorUserId: actor,
    payload: { clientMessageId: promptId, wireMessageId: `msg_${promptId.replaceAll('-', '')}`, text: 'Original synthetic message' }, result: { held: true } });
  return { sessionId, promptId };
}
const stored = (id: string) => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, id));

async function execute(cell: AuthorizationMatrixCell, operation: string, sessionId: string, promptId: string, body?: object) {
  const before = await stored(promptId);
  const response = await cell.request(operation, { params: { sessionId, promptId }, body });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await stored(promptId)).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'approve') {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const result = await cell.held(id);
        expect(JSON.parse(String(result?.outcome?.output_preview))).toMatchObject({ status: 200 });
        return true;
      }
      expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toMatchObject(operation === 'sessions.prompts.delete'
        ? { removed: { prompt_id: promptId, parts: [{ type: 'text', text: 'Original synthetic message' }] } }
        : { prompt_id: promptId, full_text: 'Edited synthetic message', state: 'waiting', reason: 'held' });
      return true;
    }
    expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  expect(await stored(promptId)).toEqual(before);
  return false;
}

registerAuthorizationMatrix('sessions-queue', {
  'sessions.prompts.update': async cell => {
    const { sessionId, promptId } = await queued(cell);
    const allowed = await execute(cell, 'sessions.prompts.update', sessionId, promptId, { text: 'Edited synthetic message' });
    const [row] = await stored(promptId);
    expect(row?.payload.text).toBe(allowed ? 'Edited synthetic message' : 'Original synthetic message');
    expect(row?.result.held).toBe(true);
    expect(row?.status).toBe('queued');
  },
  'sessions.prompts.delete': async cell => {
    const { sessionId, promptId } = await queued(cell);
    const allowed = await execute(cell, 'sessions.prompts.delete', sessionId, promptId);
    expect(await stored(promptId)).toHaveLength(allowed ? 0 : 1);
  },
});
