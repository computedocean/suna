import assert from 'node:assert/strict';
import { afterAll, expect } from 'bun:test';
import { projectSessions, projectTriggerExecutions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
// eslint-disable-next-line kortix-api/projects-surface -- Seed local domain fixtures; exercise authorization only through HTTP.
import { grantBotToWorkspace } from '../projects/lib/agent-bots/grants';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
// eslint-disable-next-line kortix-api/projects-surface -- Seed local domain fixtures; exercise authorization only through HTTP.
import { insertRuntimeAgentTrigger, newRuntimeTriggerId, parseRuntimeTriggerBody, runtimeTriggerSpec } from '../projects/lib/runtime-triggers';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
// eslint-disable-next-line kortix-api/projects-surface -- Replace only external event provider catalogue calls.
import { setEventSourceForTest } from '../projects/trigger-events/registry';
import { handBackClaims } from '../projects/surface';

// Approvals persist their resume commands, but this test never delivers a turn.
await handBackClaims(0);

const upstream = createLocalGitUpstream('matrix-automation-reads', {
  'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
project:
  name: matrix-automations
agents:
  fixture-agent:
    primary: true
    prompt: Maintain the synthetic ledger.
    tools: "*"
triggers:
  - slug: synthetic-nightly
    type: cron
    agent: fixture-agent
    cron: "0 0 1 1 *"
    prompt: Check the synthetic ledger.
    enabled: false
`,
});
afterAll(() => upstream.remove());
// No configured production adapter is consulted by these catalog reads.
for (const id of ['composio', 'channel']) setEventSourceForTest(id, null);
setEventSourceForTest('mcp', {
  id: 'mcp', configured: () => true, ingressConfigured: () => true,
  listApps: async () => [{ app: 'synthetic-ledger', name: 'Synthetic Ledger', logo: null, eventCount: 1 }],
  listEventTypes: async () => [{ type: 'ledger.updated', name: 'Ledger updated', description: 'Synthetic event', app: 'synthetic-ledger', delivery: 'poll', configSchema: {}, payloadSchema: {} }],
  subscribe: async () => { throw new Error('Catalog reads must not subscribe'); },
  unsubscribe: async () => { throw new Error('Catalog reads must not unsubscribe'); },
  receive: async () => { throw new Error('Catalog reads must not receive events'); },
});
afterAll(() => { for (const id of ['composio', 'channel', 'mcp']) setEventSourceForTest(id, undefined); });

type Input = NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>;

async function readContract(cell: AuthorizationMatrixCell, operation: string, input: Input, output: object, sessionRefusal: string | null = null) {
  if (cell.sessionCaller && cell.caller !== 'my-kortix') {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await assignRole(SYSTEM_ACTOR, cell.accountId, { principal: { type: 'service_account', id }, roleKey: 'member', scope: { type: 'project', id: cell.projectId }, source: 'seed' });
  }
  await grantBotToWorkspace({ accountId: cell.accountId, projectId: cell.projectId, slug: 'fixture-agent', grantedBy: cell.userId });
  const response = await cell.request(operation, input);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status, operation).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
        ? { state: 'cancelled' }
        : sessionRefusal ? { state: 'error', outcome: { message: expect.stringContaining(sessionRefusal) } }
          : { state: 'ok', outcome: { upstream_status: 200, output_preview: expect.stringContaining('"status":200') } });
    }
  } else {
    if (cell.sessionCaller && sessionRefusal && (cell.role !== 'none' || cell.caller !== 'my-kortix')) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: sessionRefusal });
      return;
    }
    expect(response.status, operation).toBe(cell.role === 'none' && cell.caller !== 'service-account' ? 403 : 200);
    if (response.status === 200) expect(await response.json(), operation).toMatchObject(output);
    else { const body = await response.json(); expect(body.message ?? body.error).toBe('You do not have access to this workspace'); }
  }
}

async function runtime(cell: AuthorizationMatrixCell) {
  const now = new Date('2035-01-01T00:00:00Z');
  const parsed = parseRuntimeTriggerBody({ prompt: 'Synthetic runtime read', source: { type: 'schedule', every: '1h' }, target: { agent: 'fixture-agent' } }, now);
  if ('error' in parsed) throw new Error(parsed.error);
  const spec = runtimeTriggerSpec({ id: newRuntimeTriggerId(), body: parsed, agent: 'fixture-agent', now });
  if ('error' in spec) throw new Error(spec.error);
  const row = await insertRuntimeAgentTrigger({ projectId: cell.projectId, spec, createdBy: cell.userId, firstFireAt: now, now });
  return row;
}

registerAuthorizationMatrix('automations-reads', {
  'automations.get': async cell => {
    const canChange = !cell.sessionCaller && cell.caller === 'person' && cell.role === 'owner';
    // Account reads require account membership: a project-scoped standalone
    // service account does not inherit the creator's account role.
    if (cell.caller === 'service-account') {
      const response = await cell.request('automations.get');
      expect(response.status).toBe(403);
    } else await readContract(cell, 'automations.get', {}, { paused: false, paused_at: null, paused_by: null, can_change: canChange }, cell.sessionCaller && cell.caller !== 'my-kortix' ? 'agent_ceiling_insufficient' : null);
  },
  'triggers.event_apps.list': async cell => readContract(cell, 'triggers.event_apps.list', {}, { apps: expect.arrayContaining([expect.objectContaining({ source: 'mcp', app: 'synthetic-ledger', name: 'Synthetic Ledger', event_count: 1, connected: false })]) }),
  'triggers.event_types.list': async cell => readContract(cell, 'triggers.event_types.list', { query: { source: 'mcp', app: 'synthetic-ledger' } }, { source: 'mcp', app: 'synthetic-ledger', event_types: [{ type: 'ledger.updated', name: 'Ledger updated', description: 'Synthetic event', app: 'synthetic-ledger', delivery: 'poll', config_schema: {}, payload_schema: {} }] }),
  'triggers.fire': async cell => {
    const before = await db.select().from(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, cell.projectId));
    await readContract(cell, 'triggers.fire', { params: { slug: 'synthetic-nightly' }, body: { dry_run: true } }, { dry_run: true, rendered_prompt: expect.stringContaining('Check the synthetic ledger.'), filter_matches: true });
    expect(await db.select().from(projectTriggerExecutions).where(eq(projectTriggerExecutions.projectId, cell.projectId))).toEqual(before);
  },
  'triggers.list': async cell => readContract(cell, 'triggers.list', {}, {
    triggers: expect.arrayContaining([expect.objectContaining({ slug: 'synthetic-nightly', enabled: false })]),
  }),
  'triggers.list_all': async cell => {
    const row = await runtime(cell);
    await readContract(cell, 'triggers.list_all', {}, { triggers: expect.arrayContaining([expect.objectContaining({ id: row.slug, origin: 'runtime', prompt: 'Synthetic runtime read' })]) });
  },
  'triggers.runtime.get': async cell => {
    const row = await runtime(cell);
    await readContract(cell, 'triggers.runtime.get', { params: { id: row.slug } }, { id: row.slug, origin: 'runtime', prompt: 'Synthetic runtime read', target: { kind: 'agent', agent: 'fixture-agent' } });
  },
  'triggers.runs.list': async cell => {
    const row = await runtime(cell);
    const [run] = await db.insert(projectTriggerExecutions).values({ projectId: cell.projectId, slug: row.slug, scheduleRevision: 'synthetic', scheduledFor: new Date(), status: 'failed', source: 'manual', spec: {}, payload: {}, lastError: 'Synthetic failure' }).returning();
    assert(run, 'Synthetic run was inserted');
    await readContract(cell, 'triggers.runs.list', { params: { slug: row.slug } }, { runs: expect.arrayContaining([expect.objectContaining({ run_id: run.executionId, slug: row.slug })]) });
  },
  'trigger_runs.list': async cell => {
    const [run] = await db.insert(projectTriggerExecutions).values({ projectId: cell.projectId, slug: 'synthetic-history', scheduleRevision: 'synthetic', scheduledFor: new Date(), status: 'failed', source: 'manual', spec: {}, payload: {}, lastError: 'Synthetic failure' }).returning();
    assert(run, 'Synthetic run was inserted');
    await readContract(cell, 'trigger_runs.list', {}, { runs: expect.arrayContaining([expect.objectContaining({ run_id: run.executionId, slug: 'synthetic-history' })]) });
  },
  'agent_directory.list': async cell => readContract(cell, 'agent_directory.list', {}, { agents: expect.arrayContaining([expect.objectContaining({ name: 'fixture-agent', status: 'active', is_default: true })]) }),
  'agent_identities.list': async cell => {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await readContract(cell, 'agent_identities.list', {}, { agents: expect.arrayContaining([expect.objectContaining({ service_account_id: id, project_id: cell.projectId, agent_name: 'fixture-agent' })]) });
  },
  'agents.feedback.get': async cell => readContract(cell, 'agents.feedback.get', { params: { agentName: 'fixture-agent' } }, { agent: 'fixture-agent', up: 0, down: 0, days: 30 }, 'REACTION_REQUIRES_HUMAN'),
  'agents.config.get': async cell => readContract(cell, 'agents.config.get', { params: { agentName: 'fixture-agent' } }, { agent: 'fixture-agent', schema_version: 3, default_agent: 'fixture-agent', block: { behavior: { prompt: 'Maintain the synthetic ledger.' } } }),
  'capabilities.list': async cell => readContract(cell, 'capabilities.list', {}, { schema_version: 3, tools: expect.arrayContaining([expect.objectContaining({ id: 'bash' })]) }),
  'agents.capabilities.list': async cell => readContract(cell, 'agents.capabilities.list', { params: { agentName: 'fixture-agent' } }, { agent: 'fixture-agent', schema_version: 3, tools: expect.arrayContaining([expect.objectContaining({ id: 'bash' })]) }),
  'reminders.list': async cell => {
    // Existing synthetic sessions only: list never starts a job or model.
    const before = await db.select({ id: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.projectId, cell.projectId));
    await readContract(cell, 'reminders.list', {}, { reminders: [] });
    expect(await db.select({ id: projectSessions.sessionId }).from(projectSessions).where(eq(projectSessions.projectId, cell.projectId))).toEqual(before);
  },
}, { repoUrl: upstream.repoUrl, metadata: { experimental: { channels: true, reminders: true, event_triggers: true } } });
