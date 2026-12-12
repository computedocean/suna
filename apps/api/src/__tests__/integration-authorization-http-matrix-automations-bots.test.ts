import assert from 'node:assert/strict';
import { afterAll, expect } from 'bun:test';
import { agentChats, agentChatRuns, agentChatTasks, agentChatMessages, agentProfiles, projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Seed local domain fixtures; exercise authorization only through HTTP.
import { grantBotToWorkspace } from '../projects/lib/agent-bots/grants';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { handBackClaims } from '../projects/surface';

// Approvals persist their resume commands, but this test never delivers a turn.
await handBackClaims(0);

const upstream = createLocalGitUpstream('matrix-bots', { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
project:
  name: matrix-bots
agents:
  fixture-agent:
    title: Synthetic Ledger
    primary: true
    prompt: Maintain the synthetic ledger.
    tools: "*"
` });
afterAll(() => upstream.remove());
type Input = NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>;

// replica-local: the matrix gives each serial cell its own project. Its fixture
// grants never change across these contracts, so seed them once before its first request.
const preparedProjects = new Set<string>();

async function prepare(cell: AuthorizationMatrixCell) {
  if (preparedProjects.has(cell.projectId)) return;
  if (cell.sessionCaller && cell.caller !== 'my-kortix') {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await assignRole(SYSTEM_ACTOR, cell.accountId, { principal: { type: 'service_account', id }, roleKey: 'member', scope: { type: 'project', id: cell.projectId }, source: 'seed' });
  }
  await grantBotToWorkspace({ accountId: cell.accountId, projectId: cell.projectId, slug: 'fixture-agent', grantedBy: cell.userId });
  preparedProjects.add(cell.projectId);
}

async function contract(cell: AuthorizationMatrixCell, operation: string, input: Input, output: object, status = 200, human = false, sessionRefusal = false) {
  await prepare(cell);
  const response = await cell.request(operation, input);
  if (cell.sessionCaller && (human || cell.policy === 'deny')) {
    expect(response.status, operation).toBe(403);
    expect(await response.json()).toMatchObject({ code: human ? (operation.startsWith('bots.imessage.') ? 'bot_forbidden' : 'operation_not_for_agents') : 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : sessionRefusal ? { state: 'error', outcome: { message: expect.stringContaining('bot_forbidden') } }
          : { state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${status}`) } });
    }
  } else {
    const accessible = (cell.role !== 'none' || cell.caller === 'service-account') && !(cell.sessionCaller && sessionRefusal);
    expect(response.status, operation).toBe(accessible ? status : 403);
    if (accessible && status !== 204) expect(await response.json()).toMatchObject(output);
    if (cell.sessionCaller && sessionRefusal && cell.role !== 'none') expect(await response.json()).toMatchObject({ code: 'bot_forbidden' });
  }
}

async function ownChat(cell: AuthorizationMatrixCell) {
  let userId: string = cell.userId;
  if (cell.caller === 'service-account') {
    const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
    assert(service, 'Synthetic service account exists');
    userId = service.serviceAccountId;
  }
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: cell.userId, agentName: 'fixture-agent', status: 'running' });
  const [chat] = await db.insert(agentChats).values({ projectId: cell.projectId, agentName: 'fixture-agent', userId, currentSessionId: sessionId, generation: 1 }).onConflictDoUpdate({ target: [agentChats.projectId, agentChats.agentName, agentChats.userId], set: { currentSessionId: sessionId } }).returning();
  assert(chat, 'Synthetic chat was inserted');
  return chat;
}

const bot = { bot_id: 'fixture-agent', agent_name: 'fixture-agent', name: 'Synthetic Ledger', instructions: 'Maintain the synthetic ledger.', status: 'idle' };
const params: Record<string, string> = { botId: 'fixture-agent', itemId: 'synthetic-item', spaceId: 'synthetic-space', principalType: 'member', principalId: 'synthetic-member', handle: 'synthetic-handle' };
const retired = (operation: string) => async (cell: AuthorizationMatrixCell) => {
  // Use only parameters the exact registry entry declares.
  const keys: Record<string, string[]> = {
    'bots.archive': ['botId'], 'bots.unarchive': ['botId'],
    'bots.inbox.list': ['botId'], 'bots.inbox.create': ['botId'], 'bots.inbox.resolve': ['botId', 'itemId'],
    'bots.channels.list': ['botId'], 'bots.channels.set': ['botId', 'spaceId'], 'bots.channels.remove': ['botId', 'spaceId'],
    'bots.members.list': ['botId'], 'bots.members.set': ['botId', 'principalType', 'principalId'], 'bots.members.remove': ['botId', 'principalType', 'principalId'],
    'bots.imessage.pairing.create': ['botId'], 'bots.imessage.handles.list': ['botId'], 'bots.imessage.handles.remove': ['botId', 'handle'],
  };
  const declared = keys[operation];
  assert(declared, 'Retired route has exact path parameters');
  const input = Object.fromEntries(declared.map(key => [key, params[key]]));
  await contract(cell, operation, { params: input }, { code: 'bot_route_retired', error: 'This Bot route is retired: a Bot is an agent now.' }, 410, true);
};

registerAuthorizationMatrix('automations-bots', {
  'bots.chat.open': async cell => {
    const chat = await ownChat(cell);
    await contract(cell, 'bots.chat.open', { params: { botId: 'fixture-agent' } }, { bot_id: 'fixture-agent', session_id: chat.currentSessionId, generation: 1 }, 200, false, true);
    expect((await db.select().from(agentChats).where(eq(agentChats.chatId, chat.chatId)))[0]?.currentSessionId).toBe(chat.currentSessionId);
  },
  'bots.messages.list': async cell => {
    const chat = await ownChat(cell);
    const [message] = await db.insert(agentChatMessages).values({ chatId: chat.chatId, seq: 1, author: 'person', source: 'person', text: 'Synthetic ledger message.', userId: cell.userId }).returning();
    assert(message, 'Synthetic message was inserted');
    await contract(cell, 'bots.messages.list', { params: { botId: 'fixture-agent' } }, { messages: [expect.objectContaining({ message_id: message.messageId, text: 'Synthetic ledger message.' })], has_more: false }, 200, false, true);
  },
  'bots.chat.read': async cell => {
    const chat = await ownChat(cell);
    await contract(cell, 'bots.chat.read', { params: { botId: 'fixture-agent' } }, {}, 204, true);
    expect((await db.select().from(agentChats).where(eq(agentChats.chatId, chat.chatId)))[0]?.lastReadAt !== null).toBe(!cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account'));
  },
  'bots.update': async cell => {
    // Profile-only capability change: no Drive attach/detach or live session work.
    const permitted = !cell.sessionCaller && cell.caller === 'person' && ['owner', 'manager'].includes(cell.role);
    await prepare(cell);
    const response = await cell.request('bots.update', { params: { botId: 'fixture-agent' }, body: { capabilities: [] } });
    expect(response.status).toBe(permitted ? 200 : 403);
    if (permitted) expect(await response.json()).toMatchObject({ bot_id: 'fixture-agent', capabilities: [], capabilities_limited: true });
    const [profile] = await db.select().from(agentProfiles).where(and(eq(agentProfiles.projectId, cell.projectId), eq(agentProfiles.agentName, 'fixture-agent')));
    expect(profile?.capabilities ?? null).toEqual(permitted ? ['vault', 'payments', 'browser'] : null);
  },
  'bots.tasks.list': async cell => {
    const chat = await ownChat(cell);
    const [task] = await db.insert(agentChatTasks).values({ taskId: crypto.randomUUID(), chatId: chat.chatId, title: 'Synthetic pending task', state: 'started', origin: 'suggestion' }).returning();
    assert(task, 'Synthetic task was inserted');
    await contract(cell, 'bots.tasks.list', {}, { tasks: expect.arrayContaining([expect.objectContaining({ task_id: task.taskId, title: 'Synthetic pending task' })]) });
  },
  'bots.tasks.get': async cell => {
    const chat = await ownChat(cell);
    const [task] = await db.insert(agentChatTasks).values({ taskId: crypto.randomUUID(), chatId: chat.chatId, title: 'Synthetic detailed task', state: 'suggested', origin: 'suggestion' }).returning();
    assert(task, 'Synthetic task was inserted');
    await contract(cell, 'bots.tasks.get', { params: { taskId: task.taskId } }, { task_id: task.taskId, title: 'Synthetic detailed task', report: null, outputs: [], reminders: [], open_ask_ids: [] });
  },
  'bots.tasks.update': async cell => {
    const chat = await ownChat(cell);
    const [task] = await db.insert(agentChatTasks).values({ taskId: crypto.randomUUID(), chatId: chat.chatId, title: 'Original synthetic task', state: 'suggested', origin: 'suggestion' }).returning();
    assert(task, 'Synthetic task was inserted');
    await contract(cell, 'bots.tasks.update', { params: { taskId: task.taskId }, body: { title: 'Renamed synthetic task' } }, { task_id: task.taskId, title: 'Renamed synthetic task' }, 200, true);
    expect((await db.select().from(agentChatTasks).where(eq(agentChatTasks.taskId, task.taskId)))[0]?.title).toBe(!cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account') ? 'Renamed synthetic task' : 'Original synthetic task');
  },
  'bots.list': async cell => contract(cell, 'bots.list', {}, { bots: expect.arrayContaining([expect.objectContaining(bot)]) }),
  'bots.get': async cell => contract(cell, 'bots.get', { params: { botId: 'fixture-agent' } }, bot),
  'bots.runs.all': async cell => contract(cell, 'bots.runs.all', {}, { runs: [] }),
  'bots.runs.list': async cell => contract(cell, 'bots.runs.list', { params: { botId: 'fixture-agent' } }, { runs: [] }),
  'bots.runs.plan.set': async cell => {
    await prepare(cell);
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId, branchName: sessionId, createdBy: cell.userId, agentName: 'fixture-agent' });
    const chat = await ownChat(cell);
    const [run] = await db.insert(agentChatRuns).values({ chatId: chat.chatId, sessionId, trigger: 'child', title: 'Synthetic task' }).returning();
    assert(run, 'Synthetic run was inserted');
    const steps: Array<{ title: string; status: 'completed' }> = [{ title: 'Check the synthetic ledger', status: 'completed' }];
    const response = await cell.request('bots.runs.plan.set', { params: { sessionId }, body: { steps } });
    let ran = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'bots.runs.plan.set' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'bots.runs.plan.set');
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        ran = cell.decision === 'approve';
        expect(await cell.held(id)).toMatchObject(ran ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } } : { state: 'cancelled' });
      }
    } else {
      ran = cell.sessionCaller && cell.role !== 'none';
      expect(response.status).toBe(ran ? 200 : 403);
      if (ran) expect(await response.json()).toMatchObject({ session_id: sessionId, steps });
    }
    expect((await db.select().from(agentChatRuns).where(eq(agentChatRuns.runId, run.runId)))[0]?.steps).toEqual(ran ? steps : []);
  },
  'bots.archive': retired('bots.archive'),
  'bots.unarchive': retired('bots.unarchive'),
  'bots.inbox.list': retired('bots.inbox.list'),
  'bots.inbox.create': retired('bots.inbox.create'),
  'bots.inbox.resolve': retired('bots.inbox.resolve'),
  'bots.channels.list': retired('bots.channels.list'),
  'bots.channels.set': retired('bots.channels.set'),
  'bots.channels.remove': retired('bots.channels.remove'),
  'bots.members.list': retired('bots.members.list'),
  'bots.members.set': retired('bots.members.set'),
  'bots.members.remove': retired('bots.members.remove'),
  'bots.imessage.pairing.create': retired('bots.imessage.pairing.create'),
  'bots.imessage.handles.list': retired('bots.imessage.handles.list'),
  'bots.imessage.handles.remove': retired('bots.imessage.handles.remove'),
  'agent_marks.get': async cell => {
    const response = await cell.request('agent_marks.get', { params: { file: 'fixture-agent.png' } });
    // Public, deterministic image: no IAM principal or agent policy applies.
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const png = new Uint8Array(await response.arrayBuffer());
    expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(new DataView(png.buffer).getUint32(16)).toBe(128);
    expect(new DataView(png.buffer).getUint32(20)).toBe(128);
  },
}, { repoUrl: upstream.repoUrl, metadata: { experimental: { kortix_bot: true, channels: true } } });
