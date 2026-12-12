import assert from 'node:assert/strict';
import { afterAll, expect, spyOn } from 'bun:test';
import { apps, projectTriggerExecutions, projectTriggerRuntime, projectSessions } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import * as appCall from '../apps/app-call';
import { db } from '../shared/db';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
// eslint-disable-next-line kortix-api/projects-surface -- Seed existing agent grants; test authorization only through HTTP.
import { grantBotToWorkspace } from '../projects/lib/agent-bots/grants';
// eslint-disable-next-line kortix-api/projects-surface -- Seed local runtime handler state, never start a scheduler.
import { insertRuntimeAgentTrigger, newRuntimeTriggerId, parseRuntimeTriggerBody, runtimeTriggerSpec } from '../projects/lib/runtime-triggers';
// eslint-disable-next-line kortix-api/projects-surface -- Seed the completed run to replay; the HTTP replay drives the real event and execution pipeline.
import { recordTriggerRun } from '../projects/trigger-execution-store';
// eslint-disable-next-line kortix-api/projects-surface -- Parse the synthetic replay fixture through the real manifest reader.
import { parseManifestString, extractTriggers } from '../projects/triggers';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { handBackClaims } from '../projects/surface';

await handBackClaims(0);
// Only the external App call is replaced. Routes, authentication, operation
// policy, approvals, event emission, run claims and persisted outcomes are real.
const deliver = spyOn(appCall, 'callAppTarget').mockImplementation(async () => ({ ok: true, status: 200, error: null, retryable: false }));
const manifest = `kortix_version: 3
default_agent: fixture-agent
project:
  name: synthetic-trigger-runs
agents:
  fixture-agent:
    primary: true
    prompt: Maintain the synthetic ledger.
    tools: "*"
triggers:
  - slug: synthetic-replay
    type: cron
    agent: fixture-agent
    cron: "0 0 1 1 *"
    enabled: false
    target:
      app: synthetic-sink
      method: POST
      path: /synthetic
`;
const upstream = createLocalGitUpstream('matrix-automation-run', { 'kortix.yaml': manifest });
afterAll(() => { deliver.mockRestore(); upstream.remove(); });

async function prepare(cell: AuthorizationMatrixCell) {
  if (cell.sessionCaller && cell.caller !== 'my-kortix') {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await assignRole(SYSTEM_ACTOR, cell.accountId, { principal: { type: 'service_account', id }, roleKey: 'member', scope: { type: 'project', id: cell.projectId }, source: 'seed' });
  }
  await grantBotToWorkspace({ accountId: cell.accountId, projectId: cell.projectId, slug: 'fixture-agent', grantedBy: cell.userId });
  await db.insert(apps).values({ accountId: cell.accountId, projectId: cell.projectId, slug: 'synthetic-sink', name: 'Synthetic Sink', routeKey: crypto.randomUUID().replaceAll('-', '').slice(0, 16), accessMode: 'project', createdBy: cell.userId }).onConflictDoNothing();
}

type Input = NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>;
async function execute(cell: AuthorizationMatrixCell, operation: string, slug: string, input: Input, replayOf: string | null, payload: object) {
  const runs = () => db.select().from(projectTriggerExecutions).where(and(eq(projectTriggerExecutions.projectId, cell.projectId), eq(projectTriggerExecutions.slug, slug)));
  const before = await runs();
  const sessionsBefore = await db.select().from(projectSessions).where(eq(projectSessions.projectId, cell.projectId));
  const delivered = deliver.mock.calls.length;
  const response = await cell.request(operation, input);
  const permitted = cell.role !== 'none' || cell.caller === 'service-account';
  let ran = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ operation, code: 'policy_block' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await runs()).toHaveLength(before.length);
    expect(deliver.mock.calls).toHaveLength(delivered);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      ran = cell.decision === 'approve' && permitted;
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":202') } });
      await cell.runHeldCall(id);
    }
  } else {
    expect(response.status, operation).toBe(permitted ? 202 : 403);
    ran = permitted;
    if (ran) expect(await response.json()).toMatchObject(operation === 'triggers.runs.replay' ? { status: 'fired', run_id: expect.any(String), event_id: expect.any(String) } : { id: slug, event_id: expect.any(String) });
  }
  const after = await runs();
  expect(after).toHaveLength(before.length + (ran ? 1 : 0));
  expect(deliver.mock.calls).toHaveLength(delivered + (ran ? 1 : 0));
  if (ran) {
    const row = after.find(candidate => !before.some(old => old.executionId === candidate.executionId));
    assert(row);
    expect(row).toMatchObject({ status: 'succeeded', replayOf, sessionId: null, commandId: null, payloadVerified: true });
    expect(row.eventId).toBeString();
    expect(row.completedAt).toBeInstanceOf(Date);
    const sent = deliver.mock.calls[delivered]?.[0];
    expect(sent).toMatchObject({ projectId: cell.projectId, app: 'synthetic-sink', method: 'POST', path: '/synthetic', payload, headers: { 'x-kortix-trigger': slug } });
    const [runtime] = await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.slug, slug)));
    expect(runtime?.lastStatus).toBe('fired');
  }
  expect(await db.select().from(projectSessions).where(eq(projectSessions.projectId, cell.projectId))).toHaveLength(sessionsBefore.length);
}

registerAuthorizationMatrix('automations-run', {
  'triggers.runs.replay': async cell => {
    await prepare(cell);
    const parsed = parseManifestString(manifest);
    const spec = extractTriggers(parsed).specs[0];
    assert(spec);
    const payload = { message: 'Synthetic replay payload', value: 7 };
    const runId = await recordTriggerRun({ projectId: cell.projectId, slug: spec.slug, source: 'manual', spec, payload, verified: true, status: 'succeeded', now: new Date('2035-01-01T00:00:00Z') });
    assert(runId);
    await execute(cell, 'triggers.runs.replay', spec.slug, { params: { slug: spec.slug, run_id: runId } }, runId, payload);
  },
  'triggers.runtime.run': async cell => {
    await prepare(cell);
    const now = new Date('2035-01-01T00:00:00Z');
    const parsed = parseRuntimeTriggerBody({ source: { type: 'schedule', at: '2035-01-02T00:00:00Z' }, target: { app: 'synthetic-sink', method: 'POST', path: '/synthetic', payload: { message: 'Synthetic runtime payload' } } }, now);
    if ('error' in parsed) throw new Error(parsed.error);
    const spec = runtimeTriggerSpec({ id: newRuntimeTriggerId(), body: parsed, agent: 'fixture-agent', now });
    if ('error' in spec) throw new Error(spec.error);
    await insertRuntimeAgentTrigger({ projectId: cell.projectId, spec, createdBy: cell.userId, firstFireAt: now, now });
    await execute(cell, 'triggers.runtime.run', spec.slug, { params: { id: spec.slug } }, null, { message: 'Synthetic runtime payload' });
  },
}, { repoUrl: upstream.repoUrl });
