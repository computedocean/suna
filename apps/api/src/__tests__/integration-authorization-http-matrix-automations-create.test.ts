import assert from 'node:assert/strict';
import { afterAll, expect, spyOn } from 'bun:test';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import * as archiveStore from '../config-releases/store';
import { execFileSync } from 'node:child_process';
import { agentChats, agentChatTasks, agentProfiles, projectGoals, projectSessions, projectTriggerRuntime, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { parse } from 'yaml';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { listResourceGrants } from '../iam/resource-grants';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
// eslint-disable-next-line kortix-api/projects-surface -- Only external session and prompt effects are synthetic; authorization and goal writes are real.
import { setGoalEffectsForTests } from '../projects/goals/effects';
// eslint-disable-next-line kortix-api/projects-surface -- Seed the fixture agent's existing workspace grant.
import { grantBotToWorkspace } from '../projects/lib/agent-bots/grants';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { FakeVolume } from './helpers/memory-fake-volume';
import { config } from '../config';
import { ensureProjectDrive } from '../drives/service';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { handBackClaims } from '../projects/surface';

await handBackClaims(0);
const storage = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
afterAll(() => storage.mockRestore());
const previousKey = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-not-a-provider-key';
const volume = new FakeVolume();
setVolumeOpsForTests(volume);
// replica-local: records only this suite's synthetic prompt effect.
const prompts: string[] = [];
setGoalEffectsForTests({
  createSession: async input => {
    await db.insert(projectSessions).values({ sessionId: input.sessionId, accountId: input.project.accountId, projectId: input.project.projectId, branchName: input.sessionId, createdBy: input.userId, agentName: input.agent, metadata: input.metadata });
    return { sessionId: input.sessionId };
  },
  queuePrompt: async input => { prompts.push(input.key); return true; },
  abortTurn: async () => {},
});
// replica-local: synthetic Git repositories stay available until all requests in this process finish.
const upstreams = new Map<string, ReturnType<typeof createLocalGitUpstream>>();
afterAll(() => {
  setGoalEffectsForTests(null);
  setVolumeOpsForTests(null);
  config.PLATINUM_API_KEY = previousKey;
  for (const upstream of [...upstreams.values()].reverse()) upstream.remove();
});

async function prepare(cell: AuthorizationMatrixCell) {
  let upstream = upstreams.get(cell.projectId);
  if (!upstream) {
    upstream = createLocalGitUpstream(`matrix-create-${cell.projectId}`, { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
project:
  name: synthetic-creates
agents:
  fixture-agent:
    primary: true
    prompt: Maintain the synthetic ledger.
    tools: "*"
` });
    upstreams.set(cell.projectId, upstream);
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl });
  }
  if (cell.sessionCaller && cell.caller !== 'my-kortix') {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await assignRole(SYSTEM_ACTOR, cell.accountId, { principal: { type: 'service_account', id }, roleKey: 'member', scope: { type: 'project', id: cell.projectId }, source: 'seed' });
  }
  await grantBotToWorkspace({ accountId: cell.accountId, projectId: cell.projectId, slug: 'fixture-agent', grantedBy: cell.userId });
  return upstream;
}

type Input = NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>;
async function create(cell: AuthorizationMatrixCell, operation: string, input: Input, output: object, check: (ran: boolean) => Promise<void>, human = false) {
  const response = await cell.request(operation, input);
  const permitted = cell.role !== 'none' || cell.caller === 'service-account';
  let ran = false;
  if (cell.sessionCaller && (human || cell.policy === 'deny')) {
    expect(response.status, operation).toBe(403);
    expect(await response.json()).toMatchObject({ operation, code: human ? 'operation_not_for_agents' : 'policy_block' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    await check(false);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      ran = cell.decision === 'approve' && permitted;
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":201') } });
      await cell.runHeldCall(id);
    }
  } else {
    const allowed = permitted && !(human && cell.caller === 'service-account');
    expect(response.status, operation).toBe(allowed ? 201 : 403);
    if (allowed) expect(await response.json()).toMatchObject(output);
    ran = allowed;
  }
  await check(ran);
}

registerAuthorizationMatrix('automations-create', {
  'bots.create': async cell => {
    const upstream = await prepare(cell);
    const before = upstream.tip();
    await create(cell, 'bots.create', { body: { name: 'Synthetic New', instructions: 'Maintain the synthetic ledger.', visibility: cell.caller === 'service-account' ? 'workspace' : 'private' } }, { bot_id: 'synthetic-new', name: 'Synthetic New', instructions: 'Maintain the synthetic ledger.', visibility: 'private' }, async ran => {
      expect(upstream.tip() !== before).toBe(ran);
      const text = execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:kortix.yaml'], { encoding: 'utf8' });
      if (ran) expect(parse(text).agents['synthetic-new']).toMatchObject({ primary: true, prompt: 'Maintain the synthetic ledger.' });
      else expect(parse(text).agents['synthetic-new']).toBeUndefined();
      const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, cell.projectId), eq(agentProfiles.agentName, 'synthetic-new')));
      expect(!!profile).toBe(ran);
      if (ran) expect(profile).toMatchObject({ capabilities: [], ownerUserId: cell.userId, driveEnabled: true });
      const grants = (await listResourceGrants(cell.projectId)).filter(grant => grant.resourceType === 'agent' && grant.resourceId === 'synthetic-new');
      expect(grants).toHaveLength(ran ? 1 : 0);
      if (ran) expect(grants[0]).toMatchObject({ principalType: 'member', principalId: cell.userId });
    }, true);
  },
  'bots.tasks.create': async cell => {
    await prepare(cell);
    let userId: string = cell.userId;
    if (cell.caller === 'service-account') {
      const [sa] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      assert(sa);
      userId = sa.serviceAccountId;
    }
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: cell.userId, agentName: 'fixture-agent', status: 'running' });
    const [chat] = await db.insert(agentChats).values({ projectId: cell.projectId, agentName: 'fixture-agent', userId, currentSessionId: sessionId, generation: 1 }).returning();
    assert(chat);
    const taskId = crypto.randomUUID();
    await db.insert(agentChatTasks).values({ taskId, chatId: chat.chatId, title: 'Synthetic existing task', state: 'started', origin: 'person', sessionId });
    // Valid create retry: returns the existing task, never creates a live child session.
    await create(cell, 'bots.tasks.create', { params: { botId: 'fixture-agent' }, body: { task_id: taskId, title: 'Synthetic existing task' } }, { task_id: taskId, title: 'Synthetic existing task', session_id: sessionId }, async () => {
      const rows = await db.select().from(agentChatTasks).where(eq(agentChatTasks.chatId, chat.chatId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ taskId, sessionId, title: 'Synthetic existing task' });
      expect(await db.select().from(projectSessions).where(eq(projectSessions.projectId, cell.projectId))).toHaveLength(cell.caller === 'child' ? 2 : 1);
    }, true);
  },
  'goals.create': async cell => {
    await prepare(cell);
    const goalId = crypto.randomUUID();
    if (cell.caller === 'service-account') {
      // A standalone identity has no person's Files folder. Exercise the documented
      // idempotent retry of its existing goal, not a fresh personal-folder create.
      const [sa] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
      assert(sa);
      const [owner] = await db.select().from(projectSessions).where(eq(projectSessions.projectId, cell.projectId));
      assert(owner);
      const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
      await db.insert(projectGoals).values({ goalId, projectId: cell.projectId, accountId: cell.accountId, title: 'Synthetic goal', createdByUserId: sa.serviceAccountId, driveId: drive.driveId, folder: `/Goals/${goalId}`, boxFolder: `/drives/project/Goals/${goalId}`, slug: goalId, ownerSessionId: owner.sessionId, sessions: [{ id: owner.sessionId, role: 'owner', since: '2035-01-01T00:00:00Z' }], state: 'draft', blockedReason: null, setup: { session: true, files: true, heartbeat: true, prompt: true } });
      const response = await cell.request('goals.create', { body: { goal_id: goalId, brief: 'Synthetic goal', agent: 'fixture-agent' } });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ goal: { goal_id: goalId, owner_session_id: owner.sessionId, title: 'Synthetic goal', state: 'draft' } });
      expect(await db.select().from(projectGoals).where(eq(projectGoals.goalId, goalId))).toHaveLength(1);
      expect(prompts.filter(key => key === `goal-start:${goalId}`)).toHaveLength(0);
      return;
    }
    await create(cell, 'goals.create', { body: { goal_id: goalId, brief: 'Synthetic goal\nPublish the synthetic ledger.', agent: 'fixture-agent', criteria: ['Publish the synthetic ledger.'] } }, { goal: { goal_id: goalId, title: 'Synthetic goal', state: 'draft', blocked_reason: null } }, async ran => {
      const [row] = await db.select().from(projectGoals).where(eq(projectGoals.goalId, goalId));
      expect(!!row).toBe(ran);
      expect(prompts.filter(key => key === `goal-start:${goalId}`)).toHaveLength(ran ? 1 : 0);
      if (ran) {
        assert(row);
        expect(row.setup).toMatchObject({ session: true, files: true, heartbeat: true, prompt: true });
        expect(volume.files.get(`${row.folder}/GOAL.md`)?.text).toContain(goalId);
        expect(volume.files.get(`${row.folder}/log.md`)?.text).toContain('Goal created: Synthetic goal');
        assert(row.heartbeatReminderId);
        const [heartbeat] = await db.select().from(projectTriggerRuntime).where(and(eq(projectTriggerRuntime.projectId, cell.projectId), eq(projectTriggerRuntime.slug, row.heartbeatReminderId)));
        expect(heartbeat).toMatchObject({ enabled: false });
      }
    });
  },
}, { metadata: { experimental: { kortix_bot: true, goals: true, reminders: true } } });
