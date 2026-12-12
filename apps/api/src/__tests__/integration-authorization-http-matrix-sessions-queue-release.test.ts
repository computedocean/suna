import { expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts, sessionLifecycleCommands } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { upsertResourceGrant } from '../iam/resource-grants';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only runtime delivery is disabled: releasing/retrying durable synthetic
// inbox rows must never start a box or send a model request.
// eslint-disable-next-line kortix-api/projects-surface -- The handler, authorization and durable queue remain real.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

async function fixture(cell: AuthorizationMatrixCell, failed: boolean) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  const actor = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service'))))[0]?.id
    : cell.userId;
  if (!actor) throw new Error('Missing local prompt author');
  const agentName = cell.sessionCaller && cell.caller !== 'my-kortix' ? 'fixture-agent' : 'mykortix';
  if (cell.role !== 'none') await upsertResourceGrant({ accountId: cell.accountId, projectId: cell.projectId,
    resourceType: 'agent', resourceId: agentName, principalType: 'member', principalId: cell.userId, grantedBy: cell.userId });
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: actor, agentName, status: 'stopped', visibility: 'project' });
  else await db.update(projectSessions).set({ createdBy: actor, agentName }).where(eq(projectSessions.sessionId, sessionId));
  const promptId = crypto.randomUUID();
  await db.insert(sessionLifecycleCommands).values({ commandId: promptId, commandType: 'continue_session', source: 'test',
    sessionId, projectId: cell.projectId, accountId: cell.accountId, actorUserId: actor,
    status: failed ? 'failed' : 'queued', attempts: failed ? 3 : 0, lastError: failed ? 'Synthetic prior delivery failure' : null,
    availableAt: new Date(Date.now() + 86_400_000), payload: { clientMessageId: promptId,
      wireMessageId: `msg_${promptId.replaceAll('-', '')}`, text: 'Synthetic waiting prompt' }, result: failed ? { status: 'failed' } : { held: true } });
  return { sessionId, promptId };
}

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const retry = operation === 'sessions.prompts.retry';
  const { sessionId, promptId } = await fixture(cell, retry);
  const rows = () => db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.commandId, promptId));
  const before = await rows();
  const params: Record<string, string> = retry ? { sessionId, promptId } : { sessionId };
  const input = { params, ...(retry ? {} : { body: { held: false } }) };
  const response = await cell.request(operation, input);
  let allowed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await rows()).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'approve') {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        const held = await cell.held(id);
        expect(JSON.parse(String(held?.outcome?.output_preview))).toMatchObject({ status: 200 });
        allowed = true;
      } else expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    }
  } else {
    allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) expect(output).toMatchObject(retry
      ? { prompt_id: promptId, full_text: 'Synthetic waiting prompt', state: 'queued', reason: null }
      : { prompts: [expect.objectContaining({ prompt_id: promptId, full_text: 'Synthetic waiting prompt' })], observed_at: expect.any(String) });
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
  if (!allowed) expect(await rows()).toEqual(before);
  else {
    const row = (await rows())[0];
    expect(row).toMatchObject({ commandId: promptId, status: 'queued', attempts: 0, lastError: null });
    expect(row?.availableAt.getTime()).toBeLessThan(Date.now() + 1000);
    expect(row?.result.held).toBeUndefined();
    if (retry) expect(row?.payload.remintOnDelivery).toBe(true);
    else expect(row?.payload.releasedBatchId).toEqual(expect.any(String));
  }
}

registerAuthorizationMatrix('sessions-queue-release', {
  'sessions.prompts.hold': cell => contract(cell, 'sessions.prompts.hold'),
  'sessions.prompts.retry': cell => contract(cell, 'sessions.prompts.retry'),
});
