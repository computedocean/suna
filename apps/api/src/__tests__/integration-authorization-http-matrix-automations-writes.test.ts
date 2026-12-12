import { afterAll, expect } from 'bun:test';
import { projectTriggerRuntime } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { readAccountAutomationPause } from '../accounts/automation-pause';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
// eslint-disable-next-line kortix-api/projects-surface -- Seed local domain fixtures; exercise authorization only through HTTP.
import { grantBotToWorkspace } from '../projects/lib/agent-bots/grants';
import { projectsView } from '../workspaces/rows';
// eslint-disable-next-line kortix-api/projects-surface -- Seed local domain fixtures; exercise authorization only through HTTP.
import { insertRuntimeAgentTrigger, newRuntimeTriggerId, parseRuntimeTriggerBody, runtimeTriggerSpec } from '../projects/lib/runtime-triggers';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { handBackClaims } from '../projects/surface';

// Approvals persist their resume commands, but this test never delivers a turn.
await handBackClaims(0);

const upstream = createLocalGitUpstream('matrix-automation-writes', { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
project:
  name: matrix-writes
agents:
  fixture-agent:
    primary: true
    prompt: Maintain the synthetic ledger.
    tools: "*"
` });
afterAll(() => upstream.remove());

type Input = NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>;

// Expected authority is independent of route output. Standalone service accounts
// and governed agents have their own explicit member grant. My Kortix
// borrows the person's workspace role instead of that standing identity.
function manager(cell: AuthorizationMatrixCell) {
  return (cell.caller === 'person' || cell.caller === 'my-kortix') && (cell.role === 'owner' || cell.role === 'manager');
}

async function writeContract(cell: AuthorizationMatrixCell, operation: string, input: Input, permitted: boolean, changed: () => Promise<boolean>, output: object = { ok: true }, status = 200) {
  if (cell.sessionCaller && cell.caller !== 'my-kortix') {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await assignRole(SYSTEM_ACTOR, cell.accountId, { principal: { type: 'service_account', id }, roleKey: 'member', scope: { type: 'project', id: cell.projectId }, source: 'seed' });
  }
  await grantBotToWorkspace({ accountId: cell.accountId, projectId: cell.projectId, slug: 'fixture-agent', grantedBy: cell.userId });
  expect(await changed()).toBe(false);
  const response = await cell.request(operation, input);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status, operation).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    expect(await changed()).toBe(false);
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await changed()).toBe(false);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : permitted ? { state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${status}`) } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      expect(await changed()).toBe(cell.decision === 'approve' && permitted);
      await cell.runHeldCall(id);
      expect(await changed()).toBe(cell.decision === 'approve' && permitted);
    }
  } else {
    expect(response.status, operation).toBe(permitted ? status : 403);
    if (permitted) expect(await response.json()).toMatchObject(output);
    expect(await changed()).toBe(permitted);
  }
}

async function runtime(cell: AuthorizationMatrixCell) {
  const now = new Date('2035-01-01T00:00:00Z');
  const parsed = parseRuntimeTriggerBody({ prompt: 'Synthetic runtime mutation', source: { type: 'schedule', every: '1h' }, target: { agent: 'fixture-agent' } }, now);
  if ('error' in parsed) throw new Error(parsed.error);
  const spec = runtimeTriggerSpec({ id: newRuntimeTriggerId(), body: parsed, agent: 'fixture-agent', now });
  if ('error' in spec) throw new Error(spec.error);
  return insertRuntimeAgentTrigger({ projectId: cell.projectId, spec, createdBy: cell.userId, firstFireAt: now, now });
}

registerAuthorizationMatrix('automations-writes', {
  'triggers.runtime.create': async cell => {
    const name = `Synthetic create ${crypto.randomUUID()}`;
    await writeContract(cell, 'triggers.runtime.create', { body: { name, prompt: 'Maintain the synthetic ledger.', source: { type: 'schedule', at: '2035-01-01T00:00:00Z' }, target: { agent: 'fixture-agent' } } }, manager(cell), async () => (await db.select().from(projectTriggerRuntime).where(eq(projectTriggerRuntime.projectId, cell.projectId))).some(row => row.scheduleSpec?.name === name), { name, prompt: 'Maintain the synthetic ledger.', origin: 'runtime' }, 201);
  },
  'triggers.runtime.update': async cell => {
    const row = await runtime(cell);
    const changed = async () => !(await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.slug, row.slug))))[0]?.enabled;
    await writeContract(cell, 'triggers.runtime.update', { params: { id: row.slug }, body: { enabled: false } }, manager(cell), changed, { id: row.slug, enabled: false, state: 'paused', next_fire_at: null });
  },
  'triggers.runtime.delete': async cell => {
    const row = await runtime(cell);
    await writeContract(cell, 'triggers.runtime.delete', { params: { id: row.slug } }, manager(cell), async () => (await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.slug, row.slug)))).length === 0);
  },
  'triggers.activation.set': async cell => {
    await writeContract(cell, 'triggers.activation.set', { body: { paused: true } }, manager(cell), async () => {
      const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId));
      return row?.metadata?.triggers_paused === true;
    }, { triggers_paused: true });
    // Even an owner session cannot lift a kill switch. Approval does not turn
    // the replay into a person's credential.
    if (manager(cell) && (!cell.sessionCaller || cell.policy === 'allow')) {
      const resumed = await cell.request('triggers.activation.set', { body: { paused: false } });
      expect(resumed.status).toBe(cell.sessionCaller ? 403 : 200);
      if (cell.sessionCaller) expect(await resumed.json()).toMatchObject({ code: 'resume_person_only' });
    }
  },
  'agent_directory.pause.set': async cell => {
    await writeContract(cell, 'agent_directory.pause.set', { params: { name: 'fixture-agent' }, body: { paused: true } }, manager(cell), async () => {
      const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId));
      return Array.isArray(row?.metadata?.paused_agents) && row.metadata.paused_agents.includes('fixture-agent');
    }, { agent: { name: 'fixture-agent', status: 'paused' }, stopped_sessions: 0 });
  },
  'automations.update': async cell => {
    const permitted = (cell.caller === 'person' || cell.caller === 'my-kortix') && cell.role === 'owner';
    await writeContract(cell, 'automations.update', { body: { paused: true } }, permitted, async () => (await readAccountAutomationPause(cell.accountId)) !== null, { paused: true, paused_by: cell.userId, can_change: !cell.sessionCaller });
    if (permitted && (!cell.sessionCaller || cell.policy === 'allow')) {
      const resumed = await cell.request('automations.update', { body: { paused: false } });
      expect(resumed.status).toBe(cell.sessionCaller ? 403 : 200);
      if (cell.sessionCaller) {
        expect(await resumed.json()).toMatchObject({ code: 'resume_person_only' });
        expect(await readAccountAutomationPause(cell.accountId)).not.toBeNull();
      } else expect(await readAccountAutomationPause(cell.accountId)).toBeNull();
    }
  },
}, { repoUrl: upstream.repoUrl, metadata: { experimental: { channels: true, reminders: true } } });
