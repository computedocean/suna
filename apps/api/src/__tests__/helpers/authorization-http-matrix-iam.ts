import { expect } from 'bun:test';
import { iamRoleActions, iamRoles, roleAssignments, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../../shared/db';
import { invalidateIamCacheForUser } from '../../iam/cache-invalidation';
import { operationById } from '../../shared/operation-registry';
import type { AuthorizationMatrixCell } from './authorization-http-matrix';

export const inherited = (cell: AuthorizationMatrixCell) => cell.caller === 'person' || cell.caller === 'my-kortix';
export const accountRead = (cell: AuthorizationMatrixCell) => cell.caller !== 'service-account' && (!inherited(cell) || cell.role !== 'none');
export const accountAdmin = (cell: AuthorizationMatrixCell) => cell.caller !== 'service-account' && (!inherited(cell) || cell.role === 'owner');
export const projectManager = (cell: AuthorizationMatrixCell) => cell.caller !== 'service-account' && (!inherited(cell) || cell.role === 'owner' || cell.role === 'manager');

/** Callback assertions only: the coordinator's registrar owns app, DB and cells. */
export async function assertIamOperation(
  cell: AuthorizationMatrixCell,
  operation: string,
  input: Parameters<AuthorizationMatrixCell['request']>[1],
  expected: { allowed: boolean; output: object; preview?: object; status?: number; denial?: string; denialAction?: string; denialBody?: object; botOutput?: object },
): Promise<boolean> {
  const response = await cell.request(operation, input);
  const action = operationById(operation)?.operation.action;
  expect(action).toBeString();
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    return false;
  }
  // Every mutation in these IAM shards administers roles or membership:
  // with no per-agent Allow rule, even the workspace Allow cell must ask.
  const administrativeWrite = operationById(operation)?.method !== 'GET';
  if (cell.sessionCaller && (cell.policy.startsWith('ask') || administrativeWrite)) {
    const execution = await cell.approvalId(response, operation);
    expect(await cell.held(execution)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(execution, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') {
      expect(await cell.held(execution)).toMatchObject({ state: 'held' });
      return false;
    }
    await cell.runHeldCall(execution);
    const result = await cell.held(execution);
    if (cell.decision === 'deny') {
      expect(result).toMatchObject({ state: 'cancelled' });
      return false;
    }
    if (expected.allowed) {
      expect(result).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      // Held outcomes deliberately redact nested arrays/objects. Their exact
      // envelope is checked here; allow cells check the complete route data.
      expect(JSON.parse(String(result?.outcome?.output_preview))).toMatchObject({
        status: expected.status ?? 200, data: expected.preview ?? expected.output,
      });
      return true;
    }
    const message = result?.outcome?.message;
    expect(message).toEqual(expect.stringContaining('answered HTTP 403'));
    expect(message).toEqual(expect.stringContaining(expected.denial ?? 'account_role_insufficient'));
    expect(result?.state).toBe('error');
    return false;
  }
  if (expected.allowed) {
    expect(response.status).toBe(expected.status ?? 200);
    expect(await response.json()).toMatchObject(expected.output);
    return true;
  }
  expect(response.status).toBe(403);
  const noMembership = inherited(cell) && cell.role === 'none';
  expect(await response.json()).toMatchObject(expected.denialBody ?? (noMembership
    ? { error: 'You do not have access to this workspace', code: 'workspace_access_denied' }
    : { error: true, status: 403, action: expected.denialAction ?? action, code: expected.denial ?? 'account_role_insufficient' }));
  // A standalone bot's reads need their own delegated leaf at its actual
  // scope. Its creator's role and every agent-policy setting are inert.
  if (cell.caller === 'service-account' && operationById(operation)?.method === 'GET') {
    const [service] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
      .where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
    expect(service).toBeDefined();
    if (!service || !action) throw new Error('Missing local service-account fixture');
    const roleId = crypto.randomUUID();
    const scopeType = action.startsWith('project.') ? 'project' : 'account';
    await db.insert(iamRoles).values({ roleId, accountId: cell.accountId, key: 'bot_read_control', name: 'Bot read control', scopeType });
    await db.insert(iamRoleActions).values({ roleId, action });
    await db.insert(roleAssignments).values({ accountId: cell.accountId, principalType: 'service_account',
      principalId: service.id, roleId, scopeType, scopeId: scopeType === 'project' ? cell.projectId : null, source: 'manual' });
    invalidateIamCacheForUser(service.id);
    try {
      const granted = await cell.request(operation, input);
      expect(granted.status).toBe(expected.status ?? 200);
      expect(await granted.json()).toMatchObject(expected.botOutput ?? expected.output);
    } finally {
      await db.delete(iamRoles).where(eq(iamRoles.roleId, roleId));
      invalidateIamCacheForUser(service.id);
    }
  }
  return false;
}
