import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { accountMembers, connectorCalls, connectorHeldCalls, connectorProjectPolicies, projectSecrets, projectSessions, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { createServiceAccount, ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { allOperations, operationById } from '../shared/operation-registry';
import { deleteFromView, insertIntoView } from './helpers/compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

// Only the remote Git read is replaced. Authentication, rules, approvals,
// dispatch and both route handlers run against the isolated migrated DB.
// eslint-disable-next-line kortix-api/projects-surface -- Import the exact module replaced by the local Git fixture.
const grants = await import('../projects/lib/session-token-grant');
mock.module('../projects/lib/session-token-grant', () => ({
  ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application over HTTP.
const { app } = await import('../app');
const { runHeldCall } = await import('../connectors/held-call-run');
const { ensurePlatformConnectors } = await import('../connectors/kortix-agent/ensure');

const CREDENTIAL = 'secrets.service_account.create';
const callers = ['person', 'my-kortix', 'named-agent', 'child', 'cron', 'service-account'] as const;
const roles = ['owner', 'manager', 'member', 'none'] as const;
const policies = ['allow', 'ask-approve', 'ask-deny', 'deny'] as const;
type Caller = typeof callers[number];
type Role = typeof roles[number];

// The registry supplies method, route and family, not the expected result.
// This table names valid synthetic workspace reads and their positive controls.
const reads: Record<string, (caller: Caller, role: Role) => object> = {
  'workspaces.get': (caller, role) => ({ role: caller === 'person' || caller === 'my-kortix' ? role : 'member' }),
  'model_access.get': () => ({ disabledProviders: ['anthropic'], disabledModels: [], enforced: true }),
  'sandbox_provider.transition.get': () => ({ active_provider: null, latest: null, history: [] }),
  'settings.region.get': () => ({ region: 'eu', regions: expect.arrayContaining([expect.objectContaining({ id: 'eu' })]) }),
  'triggers.scheduling_state.get': () => ({ paused: true, account_paused: false, project_paused: true }),
};
const operations = [...Object.keys(reads).sort(), CREDENTIAL];
const familyOf = (id: string) => id.split('.')[0];
const projects: SeededProject[] = [];
const people: string[] = [];
const cases: Array<{
  caller: Caller;
  personRole: Role;
  policy: typeof policies[number];
  operation: string;
  agentPolicyApplies: boolean;
  result: 'pass' | 'fail' | 'not-run';
}> = [];

beforeAll(() => {
  localTestDatabaseUrl();
  for (const id of operations) {
    const entry = operationById(id);
    expect(entry?.operation.exposure, id).toBe('agent');
    expect(entry?.method, id).toBe(id === CREDENTIAL ? 'POST' : 'GET');
  }
});
afterAll(async () => {
  try {
    await removeSeeded(projects);
    for (const id of people) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  } finally {
    const output = resolve(import.meta.dir, '../../../../tests/test-results');
    const inventory = allOperations().map(({ operation: { id, exposure } }) => ({ id, exposure, family: familyOf(id) }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const uncovered = inventory.filter(({ id }) => !operations.includes(id)).map(({ id }) => id);
    const families = new Map<string, { registered: number; passed: number; failed: number; notRun: number }>();
    const expected = callers.length * roles.length * policies.length;
    for (const { id, family } of inventory) {
      const tally = families.get(family) ?? { registered: 0, passed: 0, failed: 0, notRun: 0 };
      const rows = cases.filter(row => row.operation === id);
      tally.registered++;
      if (rows.some(row => row.result === 'fail')) tally.failed++;
      else if (rows.length === expected && rows.every(row => row.result === 'pass')) tally.passed++;
      else tally.notRun++;
      families.set(family, tally);
    }
    await mkdir(output, { recursive: true });
    // Identifiers and verdicts only: no responses, credentials or fixture IDs.
    await writeFile(resolve(output, 'authorization-http-matrix.json'), JSON.stringify({ cases, inventory, families: Object.fromEntries(families), uncovered }, null, 2));
  }
});

async function grantWorkspaceRole(workspace: SeededProject, principal: 'user' | 'service_account', id: string, role: 'member' | 'manager') {
  const rows = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
    select ${workspace.account_id}, ${principal}, ${id}, role_id, 'project', ${workspace.project_id}::uuid, 'system'
    from kortix.roles where account_id is null and key = ${role} and scope_type = 'project'
    returning assignment_id`);
  expect(rows).toHaveLength(1);
}

async function fixture(caller: Caller, role: Role, policy: typeof policies[number]) {
  const workspace = await seedProject(`http-auth-${caller}-${role}-${policy}`, {
    metadata: { region: 'eu', model_access: { disabledProviders: ['anthropic'], disabledModels: [] }, triggers_paused: true },
  });
  projects.push(workspace);
  const { account_id: accountId, project_id: projectId } = workspace;
  const userId = crypto.randomUUID();
  people.push(userId);
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${`${userId}@example.test`})`);
  if (role !== 'none') {
    await insertIntoView(db, accountMembers, { accountId, userId, accountRole: role === 'owner' ? 'owner' : 'member' });
    if (role === 'manager') await grantWorkspaceRole(workspace, 'user', userId, 'manager');
  }
  const person = (await createAccountToken({ accountId, userId, name: 'fixture-person' })).secretKey;
  await ensurePlatformConnectors(projectId, ['kortix']);
  if (policy !== 'allow') {
    const action: 'block' | 'require_approval' = policy === 'deny' ? 'block' : 'require_approval';
    await db.insert(connectorProjectPolicies).values(operations.map(id => ({
      projectId, match: `kortix.${id}`, action, position: 0,
    })));
  }
  const revoke = async () => {
    await deleteFromView(db, accountMembers, and(eq(accountMembers.accountId, accountId), eq(accountMembers.userId, userId)));
    await db.execute(sql`delete from kortix.role_assignments where account_id = ${accountId} and principal_type = 'user' and principal_id = ${userId}`);
  };
  if (caller === 'person') return { projectId, person, token: person, revoke };
  if (caller === 'service-account') {
    const sa = await createServiceAccount({ accountId, name: 'fixture-service', createdBy: userId });
    // A standalone service account has its own role, not its creator's.
    await grantWorkspaceRole(workspace, 'service_account', sa.serviceAccountId, 'member');
    return { projectId, person, token: sa.secret, revoke };
  }
  const agent = caller === 'my-kortix' ? 'mykortix' : 'fixture-agent';
  const serviceAccountId = caller === 'my-kortix' ? null : await ensureAgentServiceAccount({ accountId, projectId, agentName: agent });
  const addSession = async (parentSessionId?: string) => {
    const sessionId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: sessionId, createdBy: userId,
      status: 'running', origin: caller === 'cron' ? 'schedule' : 'user', initiatorType: caller === 'cron' ? 'trigger' : 'member', initiatorId: userId,
      ...(parentSessionId ? { parentSessionId, metadata: { spawned_by_session: parentSessionId } } : {}),
    });
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, accountId, projectId, status: 'active' });
    return sessionId;
  };
  const sessionId = await addSession(caller === 'child' ? await addSession() : undefined);
  const { secretKey: token } = await createAccountToken({ accountId, projectId, userId, sessionId, serviceAccountId,
    onBehalfOfUserId: caller === 'cron' ? null : userId, name: 'fixture-agent', agentGrant: { agent, permissions: 'all', connectors: 'all' },
  });
  return { projectId, person, token, revoke };
}

function route(id: string, projectId: string) {
  const entry = operationById(id);
  if (!entry || !entry.path.includes(':workspaceId')) throw new Error(`Missing workspace operation ${id}`);
  return [entry.method, entry.path.replace(':workspaceId', projectId)] as const;
}

async function approvalId(response: Response, operation: string): Promise<string> {
  expect(response.status).toBe(202);
  const pending = await response.json();
  expect(pending).toMatchObject({ status: 'pending_approval', operation, runs_on_approval: true });
  if (typeof pending.execution_id !== 'string') throw new Error('No approval id');
  return pending.execution_id;
}

const held = async (id: string) => (await db.select({ state: connectorHeldCalls.state, outcome: connectorHeldCalls.outcome })
  .from(connectorHeldCalls).where(eq(connectorHeldCalls.executionId, id)))[0];

const request = (method: string, path: string, token: string, body?: unknown) => app.request(path, {
  method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

for (const caller of callers) for (const role of roles) for (const policy of policies) {
  const sessionCaller = caller !== 'person' && caller !== 'service-account';
  const cell = { caller, personRole: role, policy, agentPolicyApplies: sessionCaller };
  const results: typeof cases = operations.map(operation => ({ ...cell, operation, result: 'not-run' }));
  cases.push(...results);
  test(`${caller}/${role}/${policy}`, async () => {
    const { projectId, person, token, revoke } = await fixture(caller, role, policy);
    const resolve = (executionId: string, decision: 'approve' | 'deny', credential = person) =>
      request('POST', `/v1/workspaces/${projectId}/approvals/${executionId}`, credential, { decision });
    const decision = policy === 'ask-deny' ? 'deny' : 'approve';
    // A revocation sub-case changes membership, so the credential is last.
    for (const result of results) {
      result.result = 'fail';
      if (result.operation === CREDENTIAL) await assertCredential();
      else await assertRead(result.operation);
      result.result = 'pass';
    }

    async function assertRead(operation: string) {
      const output = reads[operation];
      if (!output) throw new Error(`Missing positive control for ${operation}`);
      const read = await request(...route(operation, projectId), token);
      // Person bearer and standalone service account do not run agent policy.
      if (sessionCaller && policy === 'deny') {
        expect(read.status, operation).toBe(403);
        expect(await read.json()).toMatchObject({ code: 'policy_block', operation });
      } else if (sessionCaller && policy.startsWith('ask')) {
        const id = await approvalId(read, operation);
        expect(await held(id)).toMatchObject({ state: 'held' });
        expect((await resolve(id, decision)).status, operation).toBe(role === 'none' ? 403 : 200);
        if (role !== 'none') {
          await runHeldCall(id);
          expect(await held(id), operation).toMatchObject(decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
        }
      } else {
        // A standalone service account uses its own explicit member grant.
        expect(read.status, operation).toBe(role === 'none' && caller !== 'service-account' ? 403 : 200);
        const body = await read.json();
        if (read.status === 200) expect(body, operation).toMatchObject(output(caller, role));
        else expect(body.message ?? body.error, operation).toBe('You do not have access to this workspace');
      }
    }

    async function assertCredential() {
      const attempts = await request(...route(CREDENTIAL, projectId), token, { secret_name: 'MATRIX_PRIMARY', name: 'matrix-primary', role: 'member' });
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
      await runHeldCall(id);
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
      if (role === 'owner') {
        const second = await request(...route(CREDENTIAL, projectId), token, { secret_name: 'MATRIX_REVOKED', name: 'matrix-revoked', role: 'member' });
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
  }, 30_000);
}
