import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { accountMembers, connectorHeldCalls, connectorProjectPolicies, projectSessions, sessionSandboxes, type AgentGrant } from '@kortix/db';
import { createClient } from '@supabase/supabase-js';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../../config';
import { createAccountToken } from '../../repositories/account-tokens';
import { createServiceAccount, ensureAgentServiceAccount } from '../../repositories/service-accounts';
import { db } from '../../shared/db';
import { decodeSupabaseJwtPayload } from '../../shared/jwt-verify';
import { allOperations, operationById } from '../../shared/operation-registry';
import { projectsView, updateProjectRows } from '../../workspaces/rows';
import { deleteFromView, insertIntoView } from './compat-views';
import { localTestDatabaseUrl, removeSeeded, seedProject, type SeededProject } from './integration-fixtures';

// Keep remote Git and sandbox delivery inert. Authentication, held operation
// dispatch and durable resume enqueue still run against the isolated DB.
// eslint-disable-next-line kortix-api/projects-surface -- Import the exact module replaced by the local Git fixture.
const grants = await import('../../projects/lib/session-token-grant');
mock.module('../../projects/lib/session-token-grant', () => ({
  ...grants,
  reconcileStoredSessionAgentGrant: async (input: { storedGrant?: AgentGrant | null }) => input.storedGrant ?? null,
}));
// eslint-disable-next-line kortix-api/projects-surface -- Replace only the delivery worker, not the queue store or approval runner.
const lifecycle = await import('../../projects/session-lifecycle/drain');
mock.module('../../projects/session-lifecycle/drain', () => ({
  ...lifecycle,
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
// eslint-disable-next-line kortix-api/layers -- Integration test drives the assembled application over HTTP.
const { app } = await import('../../app');
const { runHeldCall } = await import('../../connectors/held-call-run');
const { operationRequest } = await import('../../connectors/kortix-agent/kortix');
const { ensurePlatformConnectors } = await import('../../connectors/kortix-agent/ensure');

const callers = ['person', 'my-kortix', 'named-agent', 'child', 'cron', 'service-account'] as const;
const roles = ['owner', 'manager', 'member', 'none'] as const;
const policies = ['allow', 'ask-approve', 'ask-deny', 'deny'] as const;
export type Caller = typeof callers[number];
export type Role = typeof roles[number];
type Policy = typeof policies[number];

async function grantWorkspaceRole(workspace: SeededProject, principal: 'user' | 'service_account', id: string, role: 'member' | 'manager') {
  const rows = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
    select ${workspace.account_id}, ${principal}, ${id}, role_id, 'project', ${workspace.project_id}::uuid, 'system'
    from kortix.roles where account_id is null and key = ${role} and scope_type = 'project'
    returning assignment_id`);
  expect(rows).toHaveLength(1);
}

type MatrixOptions = { metadata?: Record<string, unknown>; repoUrl?: string; browserAuth?: boolean };

function localBrowserSignIns() {
  const url = new URL(config.SUPABASE_URL);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !config.SUPABASE_ANON_KEY) {
    throw new Error('Browser authorization fixtures require the DB runner’s local Supabase Auth');
  }
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const admin = createClient(url.origin, config.SUPABASE_SERVICE_ROLE_KEY, options);
  const browser = createClient(url.origin, config.SUPABASE_ANON_KEY, options);
  const users: string[] = [];
  return {
    async create() {
      const email = `auth-matrix-${crypto.randomUUID()}@example.com`;
      const password = crypto.randomUUID();
      const { data: created, error: createError } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (createError || !created.user) throw new Error(`Local browser fixture could not create a user: ${createError?.message}`);
      const userId = created.user.id;
      users.push(userId);
      const { data, error } = await browser.auth.signInWithPassword({ email, password });
      if (error || !data.session || data.user.id !== userId) throw new Error(`Local browser fixture could not sign in: ${error?.message}`);
      const token = data.session.access_token;
      const sessionId = decodeSupabaseJwtPayload(token)?.session_id;
      if (!sessionId) throw new Error('Local browser fixture returned no sign-in session');
      return { userId, email, token, sessionId };
    },
    async cleanup() {
      const results = await Promise.all(users.map(id => admin.auth.admin.deleteUser(id)));
      const failure = results.find(result => result.error);
      if (failure) throw new Error(`Local browser fixture could not delete a user: ${failure.error?.message}`);
    },
  };
}

async function fixture(caller: Caller, role: Role, policy: Policy, operations: string[], projects: SeededProject[], people: string[], options: MatrixOptions, browser?: ReturnType<typeof localBrowserSignIns>) {
  const workspace = await seedProject(`http-auth-${caller}-${role}-${policy}`, options);
  projects.push(workspace);
  if (options.repoUrl) await updateProjectRows(eq(projectsView.projectId, workspace.project_id), { repoUrl: options.repoUrl });
  const { account_id: accountId, project_id: projectId } = workspace;
  const browserSession = caller === 'person' ? await browser?.create() : undefined;
  const userId = browserSession?.userId ?? crypto.randomUUID();
  people.push(userId);
  await db.execute(sql`insert into auth.users (id, email) values (${userId}::uuid, ${browserSession?.email ?? `${userId}@example.test`})`);
  if (browserSession) {
    // GoTrue issues the JWT on its own DB; copy its identity into the suite DB.
    await db.execute(sql`insert into auth.sessions (id, user_id, created_at, updated_at) values (${browserSession.sessionId}::uuid, ${userId}::uuid, now(), now())`);
  }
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
  if (caller === 'person') return { accountId, projectId, userId, sessionId: null, person, token: person, revoke, browserSession };
  if (caller === 'service-account') {
    const sa = await createServiceAccount({ accountId, name: 'fixture-service', createdBy: userId });
    // A standalone service account has its own role, not its creator's.
    await grantWorkspaceRole(workspace, 'service_account', sa.serviceAccountId, 'member');
    return { accountId, projectId, userId, sessionId: null, person, token: sa.secret, revoke };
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
  return { accountId, projectId, userId, sessionId, person, token, revoke };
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

interface RequestOptions {
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
  /** Explicit non-JSON input for a route whose registry declares no JSON body. */
  rawBody?: BodyInit;
  headers?: HeadersInit;
  credential?: string;
}

function cellFor(caller: Caller, role: Role, policy: Policy, seeded: Awaited<ReturnType<typeof fixture>>) {
  const { projectId, person, token } = seeded;
  const sessionCaller = caller !== 'person' && caller !== 'service-account';
  const decision = policy === 'ask-deny' ? 'deny' as const : 'approve' as const;
  return {
    ...seeded, caller, role, policy, decision, sessionCaller, held, runHeldCall, approvalId,
    resolve: (id: string, choice: 'approve' | 'deny', credential = person) =>
      request('POST', `/v1/workspaces/${projectId}/approvals/${id}`, credential, { decision: choice }),
    request: (id: string, input: RequestOptions = {}) => {
      const op = operationById(id);
      if (!op) throw new Error(`Unknown authorization operation ${id}`);
      const workspace = op.parameters.some(p => p.in === 'path' && p.name === 'workspaceId') ? { workspaceId: projectId } : {};
      const req = operationRequest(op, { ...workspace, ...input.params, ...input.query, ...(input.body === undefined ? {} : { body: input.body }) });
      if (input.rawBody !== undefined && (op.body !== null || input.body !== undefined)) {
        throw new Error(`${id} must use its declared JSON body`);
      }
      new Headers(input.headers).forEach((value, name) => req.headers.set(name, value));
      req.headers.set('authorization', `Bearer ${input.credential ?? token}`);
      return app.request(input.rawBody === undefined ? req : new Request(req, { body: input.rawBody }));
    },
  };
}

export type AuthorizationMatrixCell = ReturnType<typeof cellFor>;

export async function requireRegisteredRequest(
  cell: AuthorizationMatrixCell,
  operation: string,
  contract: (cell: AuthorizationMatrixCell) => Promise<void>,
) {
  let requested = false;
  await contract({ ...cell, request: async (id, input) => {
    const response = await cell.request(id, input);
    if (id === operation) requested = true;
    return response;
  } });
  expect(requested, `${operation} must execute its registered HTTP operation`).toBe(true);
}

/** One suite file, one migrated DB and one independent verdict artifact. */
export function registerAuthorizationMatrix(
  shard: string,
  contracts: Record<string, (cell: AuthorizationMatrixCell) => Promise<void>>,
  options: MatrixOptions = {},
) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(shard)) throw new Error(`Invalid authorization shard name: ${shard}`);
  const operations = Object.keys(contracts);
  if (!operations.length) throw new Error(`Empty authorization shard: ${shard}`);
  const projects: SeededProject[] = [];
  const people: string[] = [];
  let browser: ReturnType<typeof localBrowserSignIns> | undefined;
  const cases: Array<{
    caller: Caller; personRole: Role; policy: Policy; operation: string;
    agentPolicyApplies: boolean; result: 'pass' | 'fail' | 'not-run';
  }> = [];
  beforeAll(() => {
    localTestDatabaseUrl();
    if (options.browserAuth) browser = localBrowserSignIns();
    for (const id of operations) expect(operationById(id)?.operation.id, id).toBe(id);
  });
  afterAll(async () => {
    try {
      await removeSeeded(projects);
      for (const id of people) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
    } finally {
      await browser?.cleanup();
      // eslint-disable-next-line no-restricted-properties -- The test runner supplies a per-process evidence path, not product configuration.
      const output = process.env.KORTIX_AUTHORIZATION_MATRIX_REPORT;
      if (output) {
        // Exclusive create: two suites may not silently overwrite the same shard.
        await writeFile(output, JSON.stringify({
          cases,
          inventory: allOperations().map(({ operation: { id, exposure } }) => ({ id, exposure, family: id.split('.')[0] })),
        }), { flag: 'wx' });
      }
    }
  });
  for (const caller of callers) for (const role of roles) for (const policy of policies) {
    const results: typeof cases = operations.map(operation => ({
      caller, personRole: role, policy, operation,
      agentPolicyApplies: caller !== 'person' && caller !== 'service-account' && operationById(operation)?.operation.exposure === 'agent',
      result: 'not-run',
    }));
    cases.push(...results);
    test(`${shard}/${caller}/${role}/${policy}`, async () => {
      const cell = cellFor(caller, role, policy, await fixture(caller, role, policy, operations, projects, people, options, browser));
      for (const result of results) {
        result.result = 'fail';
        const contract = contracts[result.operation];
        if (!contract) throw new Error(`Missing authorization contract: ${result.operation}`);
        await requireRegisteredRequest(cell, result.operation, contract);
        result.result = 'pass';
      }
    });
  }
}
