import { expect } from 'bun:test';
import { connectorCalls, projectSecrets, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { observeWorkerTicks } from '../shared/audit-scope';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const CREDENTIAL = 'secrets.service_account.create';

async function assertCredential(cell: AuthorizationMatrixCell) {
  const { projectId, role, policy, sessionCaller, token, revoke, decision, resolve, held, runHeldCall, approvalId, request } = cell;
  const attempts = await request(CREDENTIAL, { body: { secret_name: 'MATRIX_PRIMARY', name: 'matrix-primary', role: 'member' } });
  const stored = () => db.select({ id: projectSecrets.secretId, name: projectSecrets.identifier }).from(projectSecrets).where(eq(projectSecrets.projectId, projectId));
  expect(await stored()).toEqual([]);
  if (!sessionCaller) {
    expect(attempts.status).toBe(403);
    return;
  }
  if (policy === 'deny') {
    expect(attempts.status).toBe(403);
    expect(await attempts.json()).toMatchObject({ code: 'policy_block', operation: CREDENTIAL });
    return;
  }
  const id = await approvalId(attempts, CREDENTIAL); // Critical writes ask even with Allow.
  expect((await resolve(id, decision, token)).status).toBe(403);
  expect(await held(id)).toMatchObject({ state: 'held' });
  const response = await resolve(id, decision);
  if (role === 'none') {
    expect(response.status).toBe(403);
    expect(await held(id)).toMatchObject({ state: 'held' });
    expect(await stored()).toEqual([]);
    return;
  }
  expect(response.status).toBe(200);
  if (decision === 'deny') {
    expect(await held(id)).toMatchObject({ state: 'cancelled' });
    expect(await stored()).toEqual([]);
    return;
  }
  expect(await held(id)).toMatchObject({ state: 'queued' });
  const workers: string[] = [];
  observeWorkerTicks((worker) => { workers.push(worker); return undefined; });
  try {
    await runHeldCall(id);
  } finally {
    observeWorkerTicks(null);
  }
  expect(workers).not.toContain('session-lifecycle');
  const final = await stored();
  // The local connector transport answers 200; its envelope records the
  // real route response. Assert the route result, not the transport status.
  expect(await held(id)).toMatchObject(role === 'owner'
    ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":201') } }
    : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
  expect(final.map(row => row.name)).toEqual(role === 'owner' ? ['MATRIX_PRIMARY'] : []);
  await runHeldCall(id);
  expect(await stored()).toEqual(final);
  expect((await resolve(id, 'approve')).status).toBe(409);
  const resumes = await db.select({ commandType: sessionLifecycleCommands.commandType, sessionId: sessionLifecycleCommands.sessionId,
    status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts })
    .from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`));
  expect(resumes).toMatchObject([{ commandType: 'continue_session', sessionId: cell.sessionId, status: 'queued', attempts: 0 }]);
  if (role === 'owner') {
    const second = await request(CREDENTIAL, { body: { secret_name: 'MATRIX_REVOKED', name: 'matrix-revoked', role: 'member' } });
    const nextId = await approvalId(second, CREDENTIAL);
    expect((await resolve(nextId, 'approve')).status).toBe(200);
    expect(await held(nextId)).toMatchObject({ state: 'queued' });
    await revoke();
    await runHeldCall(nextId);
    const revoked = await held(nextId);
    if (revoked?.state === 'refused') {
      expect(revoked.outcome).toMatchObject({ reason: 'caller_revoked' });
    } else {
      expect(revoked).toMatchObject({ state: 'error', outcome: { message: expect.stringMatching(/answered HTTP (403|404)/) } });
    }
    expect(await stored()).toEqual(final);
    expect((await db.select({ status: connectorCalls.status }).from(connectorCalls).where(eq(connectorCalls.executionId, nextId)))[0]?.status).toBe('approved');
  }
}

registerAuthorizationMatrix('app-credential', { [CREDENTIAL]: assertCredential });
