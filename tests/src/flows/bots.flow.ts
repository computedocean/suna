/**
 * Bots v1 — a Bot is a primary agent of kortix.yaml (`primary: true`), behind
 * `kortix_bot`. Spec: tests/spec/end-to-end.md § 7a4. Source of truth:
 * apps/api/src/projects/routes/bots.ts + projects/lib/agent-bots/; wire
 * contract @kortix/api-contract bots.ts.
 *
 * The local profile has no sandbox and no model, so a Bot chat's session
 * cannot be created here: `POST /bots/:id/chat` passes the create's own error
 * through, and the chat row exists with no session. The runs and the task plan
 * are proven on a chat seeded with minted sessions (`agent_chats`,
 * `agent_chat_runs`), and so is the chat's DM (`agent_chat_messages`): a
 * session posts and reads it with its own token, the person reads it at
 * `GET /bots/:botId/messages`. A person's prompt joining the DM and the
 * turn-end post need a delivered turn: proven against real Postgres in
 * `apps/api/src/__tests__/integration-bot-messages.test.ts`. The concurrent-open rule (one session for two opens)
 * is proven against real Postgres in
 * `apps/api/src/__tests__/integration-agent-bots.test.ts`.
 */
import { createHmac } from 'node:crypto';
import {
  BotListResponseSchema,
  BotMessagesResponseSchema,
  BotRunListResponseSchema,
  BotRunSchema,
  BotSchema,
  BotTaskDetailSchema,
  BotTaskListResponseSchema,
  BotTaskSchema,
  PostChatMessageResponseSchema,
  NeedsYouResponseSchema,
  type Bot,
  type BotListResponse,
  type BotMessagesResponse,
  type BotRunListResponse,
  type BotTaskListResponse,
  type NeedsYouResponse,
} from '@kortix/api-contract';
import { flow, flowMeta } from '../core/flow';
import { LOCAL_IMESSAGE_LINE_HANDLE, LOCAL_IMESSAGE_WEBHOOK_SECRET } from '../core/local-profile';
import { waitFor } from '../core/poll';
import { openWorld, type AgentPrincipalsWorld } from '../fixtures/agent-principals';

const ROUTES = [
  'GET /v1/projects/:projectId/bots',
  'POST /v1/projects/:projectId/bots',
  'GET /v1/projects/:projectId/bots/:botId',
  'PATCH /v1/projects/:projectId/bots/:botId',
  'POST /v1/projects/:projectId/bots/:botId/chat',
  'POST /v1/projects/:projectId/bots/:botId/read',
  'GET /v1/projects/:projectId/bots/:botId/runs',
  'GET /v1/projects/:projectId/bot-runs',
  'PUT /v1/projects/:projectId/sessions/:sessionId/plan',
  'POST /v1/projects/:projectId/bots/:botId/tasks',
  'GET /v1/projects/:projectId/bot-tasks',
  'GET /v1/projects/:projectId/bot-tasks/:taskId',
  'PATCH /v1/projects/:projectId/bot-tasks/:taskId',
  'GET /v1/projects/:projectId/bots/:botId/messages',
  'POST /v1/projects/:projectId/sessions/:sessionId/chat-messages',
  'GET /v1/projects/:projectId/sessions/:sessionId/chat-messages',
  'POST /v1/projects/:projectId/resource-grants',
  'PATCH /v1/projects/:projectId/features',
];
const RETIRED_ROUTES = [
  'POST /v1/projects/:projectId/bots/:botId/archive',
  'POST /v1/projects/:projectId/bots/:botId/unarchive',
  'GET /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox',
  'POST /v1/projects/:projectId/bots/:botId/inbox/:itemId/resolve',
  'GET /v1/projects/:projectId/bots/:botId/channels',
  'PUT /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'DELETE /v1/projects/:projectId/bots/:botId/channels/:spaceId',
  'GET /v1/projects/:projectId/bots/:botId/members',
  'PUT /v1/projects/:projectId/bots/:botId/members/:principalType/:principalId',
  'DELETE /v1/projects/:projectId/bots/:botId/members/:principalType/:principalId',
  'POST /v1/projects/:projectId/bots/:botId/imessage/pairing',
  'GET /v1/projects/:projectId/bots/:botId/imessage/handles',
  'DELETE /v1/projects/:projectId/bots/:botId/imessage/handles/:handle',
  'PATCH /v1/projects/:projectId/features',
];
const BOTS = '/v1/workspaces/:projectId/bots';
const BOT = `${BOTS}/:botId`;
const ALL_RUNS = '/v1/workspaces/:projectId/bot-runs';
const PLAN = '/v1/workspaces/:projectId/sessions/:sessionId/plan';
const TASKS = '/v1/workspaces/:projectId/bot-tasks';
const TASK = `${TASKS}/:taskId`;
const BOT_TASKS = `${BOT}/tasks`;
const BOT_MESSAGES = `${BOT}/messages`;
const CHAT_MESSAGES = '/v1/workspaces/:projectId/sessions/:sessionId/chat-messages';

const MANIFEST = [
  'project:',
  '  name: ke2e-bots',
  'default_agent: helper',
  'agents:',
  '  ledger:',
  '    title: Ledger',
  '    description: Keeps the books.',
  '    primary: true',
  '    prompt: You keep the books.',
  '    tools: "*"',
  // Its task sessions call the plan route with their own token: the agent rules must let them.
  '    kortix_permissions: all',
  '  helper:',
  '    prompt: You help.',
  '    kortix_permissions: all',
  '',
].join('\n');

flow('BOT-1', flowMeta('spaces', ROUTES, { timeoutMs: 180_000 }), async (ctx) => {
  const { team, project, world } = await openWorld(ctx);
  await world.writeManifest(MANIFEST, 'ke2e: bots v1 agents');
  const params = { projectId: project.id };
  const ledger = { ...params, botId: 'ledger' };
  const chatIds: string[] = [];
  try {
    await ctx.step('with kortix_bot off (the default), GET /bots and POST /bots → 403 feature_disabled', async () => {
      (await world.owner.get(BOTS, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
      (await world.owner.post(BOTS, { name: 'Off' }, { params })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.get(TASKS, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
      (await world.owner.get(TASK, { params: { ...params, taskId: crypto.randomUUID() } })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.post(BOT_TASKS, { task_id: crypto.randomUUID(), title: 'Off' }, { params: ledger })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.patch(TASK, { state: 'done' }, { params: { ...params, taskId: crypto.randomUUID() } })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.get(BOT_MESSAGES, { params: ledger })).status(403).body().has('$.code', 'feature_disabled');
      const anySession = { ...params, sessionId: crypto.randomUUID() };
      (await world.owner.get(CHAT_MESSAGES, { params: anySession })).status(403).body().has('$.code', 'feature_disabled');
      (await world.owner.post(CHAT_MESSAGES, { text: 'Off' }, { params: anySession })).status(403).body().has('$.code', 'feature_disabled');
    });

    await ctx.step('an anonymous caller → 401', async () => {
      (await ctx.client.as(ctx.P.ANON).get(BOTS, { params })).status(401);
    });

    await world.setFeature('kortix_bot', true);
    const member = await team.addMember('member');
    await team.grantProjectRole(project.id, member.userId!, 'member');
    const asMember = ctx.client.as(member);

    await ctx.step('the owner lists the primary agent only (the non-primary default agent is no Bot), with configure', async () => {
      const res = await waitFor(() => world.owner.get(BOTS, { params }), {
        until: (r) => r.statusCode === 200 && r.json<BotListResponse>().bots.some((bot) => bot.bot_id === 'ledger'),
        timeoutMs: 30_000,
        intervalMs: 1_000,
        description: 'the roster lists ledger',
      });
      res.body().schema(BotListResponseSchema);
      const ids = res.json<BotListResponse>().bots.map((bot) => bot.bot_id);
      if (ids.includes('helper')) throw new Error(`a non-primary agent listed: ${ids.join(',')}`);
      (await world.owner.get(BOT, { params: ledger }))
        .status(200).body().schema(BotSchema)
        .has('$.agent_name', 'ledger').has('$.name', 'Ledger').has('$.instructions', 'You keep the books.')
        .has('$.access.configure', true).has('$.drive_path', '/Agents/ledger').has('$.blocked_connectors', []);
      (await world.owner.get(BOT, { params: { ...params, botId: 'helper' } })).status(404).body().has('$.code', 'bot_not_found');
    });

    await ctx.step('a member with no grant on the agent: GET and chat → 404 bot_not_found; with a grant: use, no configure', async () => {
      (await asMember.get(BOT, { params: ledger })).status(404).body().has('$.code', 'bot_not_found');
      (await asMember.post(`${BOT}/chat`, {}, { params: ledger })).status(404).body().has('$.code', 'bot_not_found');
      await world.grantRun('ledger', member);
      await waitFor(() => asMember.get(BOT, { params: ledger }), { until: (r) => r.statusCode === 200, timeoutMs: 30_000, intervalMs: 1_000 });
      (await asMember.get(BOT, { params: ledger }))
        .status(200).body().has('$.access.use', true).has('$.access.configure', false).has('$.access.share', false);
      (await asMember.patch(BOT, { description: 'x' }, { params: ledger })).status(403).body().has('$.code', 'bot_forbidden');
    });

    let personal = {} as Bot;
    await ctx.step('the member creates a Personal Bot → 201, owner = the member; a Team Bot → 403 bot_forbidden', async () => {
      const res = await asMember.post(BOTS, { name: ' Notes Keeper ', description: 'Takes notes.' }, { params });
      res.status(201).body().schema(BotSchema)
        .has('$.bot_id', 'notes-keeper').has('$.name', 'Notes Keeper').has('$.owner_user_id', member.userId!)
        .has('$.personal', true).has('$.visibility', 'private').has('$.access.configure', true);
      personal = res.json<Bot>();
      (await asMember.post(BOTS, { name: 'Team desk', visibility: 'workspace' }, { params })).status(403).body().has('$.code', 'bot_forbidden');
      (await asMember.post(BOTS, { name: '   ' }, { params })).status(400).body().has('$.code', 'bot_invalid');
    });

    await ctx.step('the owner creates a Team Bot → 201 workspace, no owner; the member sees it with use', async () => {
      const res = await world.owner.post(BOTS, { name: 'Team desk', visibility: 'workspace' }, { params });
      res.status(201).body().schema(BotSchema).has('$.bot_id', 'team-desk').has('$.visibility', 'workspace').has('$.owner_user_id', '');
      await waitFor(() => asMember.get(BOT, { params: { ...params, botId: 'team-desk' } }), { until: (r) => r.statusCode === 200, timeoutMs: 30_000, intervalMs: 1_000 });
    });

    await ctx.step('PATCH by the Personal owner: the profile switches → 200; the owner (agent writer) may too', async () => {
      const p = { ...params, botId: personal.bot_id };
      await waitFor(() => asMember.get(BOT, { params: p }), { until: (r) => r.statusCode === 200, timeoutMs: 30_000, intervalMs: 1_000 });
      (await asMember.patch(BOT, { drive_enabled: false, capabilities: [] }, { params: p }))
        .status(200).body().schema(BotSchema).has('$.drive_enabled', false).has('$.capabilities_limited', true);
      (await world.owner.patch(BOT, { drive_enabled: true }, { params: p })).status(200).body().has('$.drive_enabled', true);
    });

    await ctx.step('POST /chat: the local profile cannot create the session, so the create error passes through; the chat row exists with no session', async () => {
      const res = await asMember.post(`${BOT}/chat`, {}, { params: ledger });
      if (res.statusCode < 400) throw new Error(`chat create answered ${res.statusCode} with no sandbox`);
      const { rows } = await world.db.query<{ chat_id: string; current_session_id: string | null; generation: number }>(
        'SELECT chat_id, current_session_id, generation FROM kortix.agent_chats WHERE project_id = $1 AND agent_name = $2 AND user_id = $3',
        [project.id, 'ledger', member.userId],
      );
      if (rows.length !== 1 || rows[0]!.current_session_id !== null || rows[0]!.generation !== 0) throw new Error(`chat row ${JSON.stringify(rows)}`);
      chatIds.push(rows[0]!.chat_id);
    });

    await ctx.step('POST /read → 204 and the chat is read', async () => {
      (await asMember.post(`${BOT}/read`, {}, { params: ledger })).status(204);
      const { rows } = await world.db.query<{ last_read_at: Date | null }>('SELECT last_read_at FROM kortix.agent_chats WHERE chat_id = $1', [chatIds[0]]);
      if (!rows[0]?.last_read_at) throw new Error('last_read_at not set');
    });

    // A seeded chat: the local profile cannot create its sessions. The Bot creates above wrote
    // their agent blocks into kortix.yaml, so the grant resolves at the branch's new head.
    await world.adoptManifestHead();
    const chatSession = await world.mintAgentSession({ agent: 'ledger', launcher: member });
    const task = await world.mintAgentSession({ agent: 'ledger', launcher: member });
    await world.db.query('UPDATE kortix.agent_chats SET current_session_id = $2, generation = 1 WHERE chat_id = $1', [chatIds[0], chatSession.sessionId]);
    await world.db.query(
      "INSERT INTO kortix.agent_chat_runs (chat_id, session_id, trigger, requested_by_user_id, title) VALUES ($1, $2, 'chat', $3, 'Chat with Ledger')",
      [chatIds[0], chatSession.sessionId, member.userId],
    );
    await world.db.query(
      "INSERT INTO kortix.agent_chat_runs (chat_id, session_id, parent_session_id, trigger, requested_by_user_id, title) VALUES ($1, $2, $3, 'child', $4, 'Total the invoices.')",
      [chatIds[0], task.sessionId, chatSession.sessionId, member.userId],
    );

    await ctx.step('runs: the child run lists for the Bot and in /bot-runs; the Bot reads working', async () => {
      const runs = (await asMember.get(`${BOT}/runs`, { params: ledger })).status(200);
      runs.body().schema(BotRunListResponseSchema);
      const list = runs.json<BotRunListResponse>().runs;
      if (list.length !== 1 || list[0]!.session_id !== task.sessionId || list[0]!.bot_id !== 'ledger' || list[0]!.trigger !== 'child') {
        throw new Error(`runs ${JSON.stringify(list)}`);
      }
      const all = (await asMember.get(ALL_RUNS, { params })).status(200).json<BotRunListResponse>().runs;
      if (all.map((run) => run.session_id).join(',') !== task.sessionId) throw new Error(`all runs ${JSON.stringify(all)}`);
      (await world.owner.get(ALL_RUNS, { params })).status(200).body().has('$.runs', []);
      (await asMember.get(BOT, { params: ledger })).status(200).body().has('$.working_count', 1).has('$.sessions_count', 1).has('$.status', 'working');
    });

    const steps = [
      { title: 'Read the invoices', status: 'completed' },
      { title: 'Total them', status: 'in_progress' },
    ];
    await ctx.step("task plan: a person's token → 403 bot_forbidden; another session's token → 403; the task's own token → 200 with the steps", async () => {
      const tp = { ...params, sessionId: task.sessionId };
      (await asMember.put(PLAN, { steps }, { params: tp })).status(403).body().has('$.code', 'bot_forbidden');
      (await chatSession.client.put(PLAN, { steps }, { params: tp })).status(403).body().has('$.code', 'bot_forbidden');
      (await task.client.put(PLAN, { steps: 'x' }, { params: tp })).status(400);
      (await task.client.put(PLAN, { steps }, { params: tp }))
        .status(200).body().schema(BotRunSchema).has('$.session_id', task.sessionId).has('$.bot_id', 'ledger').has('$.steps', steps);
    });

    await ctx.step("task plan: the chat session's own token on its own path → 404 bot_not_found (a chat is no task)", async () => {
      (await chatSession.client.put(PLAN, { steps }, { params: { ...params, sessionId: chatSession.sessionId } })).status(404).body().has('$.code', 'bot_not_found');
    });

    // The chat's DM (`kortix board post`, `kortix board history`).
    const chatPath = { ...params, sessionId: chatSession.sessionId };
    const taskPath = { ...params, sessionId: task.sessionId };
    const postId = crypto.randomUUID();
    await ctx.step("DM post: a person's token → 403 bot_forbidden; another session's token → 403; the chat session's own token → 201 the message, a retry with its message_id → the same seq", async () => {
      (await asMember.post(CHAT_MESSAGES, { text: 'Which currency?' }, { params: chatPath })).status(403).body().has('$.code', 'bot_forbidden');
      (await task.client.post(CHAT_MESSAGES, { text: 'Which currency?' }, { params: chatPath })).status(403).body().has('$.code', 'bot_forbidden');
      (await chatSession.client.post(CHAT_MESSAGES, { text: '' }, { params: chatPath })).status(400).body().has('$.code', 'bot_invalid');
      for (let i = 0; i < 2; i++) {
        (await chatSession.client.post(CHAT_MESSAGES, { text: ' Which currency? ', files: [{ path: '/workspace/q.md' }], message_id: postId }, { params: chatPath }))
          .status(201).body().schema(PostChatMessageResponseSchema)
          .has('$.message.message_id', postId).has('$.message.chat_id', chatIds[0]).has('$.message.seq', 1).has('$.message.author', 'agent')
          .has('$.message.source', 'cli').has('$.message.session_id', chatSession.sessionId).has('$.message.text', 'Which currency?')
          .has('$.message.files', [{ path: '/workspace/q.md', kind: 'md' }]);
      }
    });

    await ctx.step('DM post from a task session of the chat → 201 with its run; a session in no chat → 404 bot_not_found', async () => {
      const { rows: runs } = await world.db.query<{ run_id: string }>('SELECT run_id FROM kortix.agent_chat_runs WHERE session_id = $1', [task.sessionId]);
      (await task.client.post(CHAT_MESSAGES, { text: 'March total: 4,210 EUR.' }, { params: taskPath }))
        .status(201).body().schema(PostChatMessageResponseSchema)
        .has('$.message.seq', 2).has('$.message.session_id', task.sessionId).has('$.message.run_id', runs[0]!.run_id);
      const loose = await world.mintAgentSession({ agent: 'ledger', launcher: member });
      const loosePath = { ...params, sessionId: loose.sessionId };
      (await loose.client.post(CHAT_MESSAGES, { text: 'x' }, { params: loosePath })).status(404).body().has('$.code', 'bot_not_found');
      (await loose.client.get(CHAT_MESSAGES, { params: loosePath })).status(404).body().has('$.code', 'bot_not_found');
    });

    await ctx.step('DM history: oldest first, ?limit pages back with has_more and ?before, ?q filters; the person reads the same DM; no chat → 404; a session token on the person route → 403', async () => {
      const all = (await task.client.get(CHAT_MESSAGES, { params: taskPath })).status(200);
      all.body().schema(BotMessagesResponseSchema).has('$.has_more', false);
      const texts = all.json<BotMessagesResponse>().messages.map((m) => m.text);
      if (texts.join('|') !== 'Which currency?|March total: 4,210 EUR.') throw new Error(`history ${JSON.stringify(texts)}`);
      (await chatSession.client.get(`${CHAT_MESSAGES}?limit=1`, { params: chatPath }))
        .status(200).body().has('$.has_more', true).has('$.messages[0].seq', 2);
      (await chatSession.client.get(`${CHAT_MESSAGES}?limit=1&before=2`, { params: chatPath }))
        .status(200).body().has('$.has_more', false).has('$.messages[0].message_id', postId);
      const found = (await chatSession.client.get(`${CHAT_MESSAGES}?q=TOTAL`, { params: chatPath })).status(200).json<BotMessagesResponse>().messages;
      if (found.map((m) => m.text).join('|') !== 'March total: 4,210 EUR.') throw new Error(`q=TOTAL ${JSON.stringify(found)}`);
      (await chatSession.client.get(`${CHAT_MESSAGES}?limit=0`, { params: chatPath })).status(400).body().has('$.code', 'bot_invalid');
      const mine = (await asMember.get(BOT_MESSAGES, { params: ledger })).status(200);
      mine.body().schema(BotMessagesResponseSchema);
      if (JSON.stringify(mine.json<BotMessagesResponse>().messages) !== JSON.stringify(all.json<BotMessagesResponse>().messages)) {
        throw new Error('the person reads another DM than the session');
      }
      (await world.owner.get(BOT_MESSAGES, { params: ledger })).status(404).body().has('$.code', 'bot_not_found');
      (await chatSession.client.get(BOT_MESSAGES, { params: ledger })).status(403).body().has('$.code', 'bot_forbidden');
    });

    await ctx.step("the Bot row reads the DM: the last message is the task's post, unread", async () => {
      const list = (await asMember.get(BOTS, { params })).status(200).json<BotListResponse>().bots;
      const row = list.find((bot) => bot.bot_id === 'ledger');
      if (row?.last_message?.text !== 'March total: 4,210 EUR.' || row.last_message.from !== 'bot' || row.unread !== true) {
        throw new Error(`bot row ${JSON.stringify({ last_message: row?.last_message, unread: row?.unread })}`);
      }
    });

    // Bot tasks. The local profile cannot create a task's session, so a fresh create's error passes
    // through and keeps no row; the seeded row stands in for a create whose session came up.
    await ctx.step('POST /bots/ledger/tasks: a fresh task_id → the session create error passes through and no task row stays; bad input → 400', async () => {
      const fresh = crypto.randomUUID();
      const res = await asMember.post(BOT_TASKS, { task_id: fresh, title: 'Pay the rent' }, { params: ledger });
      if (res.statusCode < 400) throw new Error(`task create answered ${res.statusCode} with no sandbox`);
      const { rows } = await world.db.query('SELECT 1 FROM kortix.agent_chat_tasks WHERE task_id = $1', [fresh]);
      if (rows.length !== 0) throw new Error('a task row stayed after a failed session create');
      (await asMember.post(BOT_TASKS, { task_id: 'not-a-uuid', title: 'x' }, { params: ledger })).status(400);
      (await asMember.post(BOT_TASKS, { task_id: crypto.randomUUID(), title: '   ' }, { params: ledger })).status(400);
    });

    const taskId = crypto.randomUUID();
    const { rows: taskRuns } = await world.db.query<{ run_id: string }>('SELECT run_id FROM kortix.agent_chat_runs WHERE session_id = $1', [task.sessionId]);
    await world.db.query(
      "INSERT INTO kortix.agent_chat_tasks (task_id, chat_id, title, brief, state, origin, session_id, run_id, started_at) VALUES ($1, $2, 'Total the invoices', 'Total the invoices of March.', 'started', 'person', $3, $4, now())",
      [taskId, chatIds[0], task.sessionId, taskRuns[0]!.run_id],
    );
    const tp = { ...params, taskId };

    await ctx.step('POST /bots/ledger/tasks with the client task_id → 201 the task; a repeat → 201 the same row, one row in the table', async () => {
      for (let i = 0; i < 2; i++) {
        (await asMember.post(BOT_TASKS, { task_id: taskId, title: 'Total the invoices' }, { params: ledger }))
          .status(201).body().schema(BotTaskSchema)
          .has('$.kind', 'task').has('$.task_id', taskId).has('$.bot_id', 'ledger').has('$.origin', 'person')
          .has('$.state', 'started').has('$.status', 'working').has('$.session_id', task.sessionId).has('$.run_id', taskRuns[0]!.run_id);
      }
      const { rows } = await world.db.query('SELECT 1 FROM kortix.agent_chat_tasks WHERE task_id = $1', [taskId]);
      if (rows.length !== 1) throw new Error(`task rows ${rows.length}`);
    });

    await ctx.step('GET /bot-tasks: the task is working with its current step, counts {working: 1}; ?bot filters; another person lists none; ?view=bad → 400', async () => {
      const res = (await asMember.get(TASKS, { params })).status(200);
      res.body().schema(BotTaskListResponseSchema).has('$.counts', { needs_you: 0, ready: 0, working: 1, scheduled: 0 });
      const tasks = res.json<BotTaskListResponse>().tasks;
      if (tasks.length !== 1 || tasks[0]!.task_id !== taskId || tasks[0]!.status !== 'working' || tasks[0]!.current_step !== 'Total them') {
        throw new Error(`tasks ${JSON.stringify(tasks)}`);
      }
      (await asMember.get(`${TASKS}?bot=ledger`, { params })).status(200).body().has('$.tasks[0].task_id', taskId);
      (await asMember.get(`${TASKS}?bot=team-desk`, { params })).status(200).body().has('$.tasks', []);
      (await world.owner.get(TASKS, { params })).status(200).body().has('$.tasks', []).has('$.counts', { needs_you: 0, ready: 0, working: 0, scheduled: 0 });
      (await asMember.get(`${TASKS}?view=bad`, { params })).status(400).body().has('$.code', 'bot_invalid');
      (await asMember.get(`${TASKS}?limit=0`, { params })).status(400).body().has('$.code', 'bot_invalid');
    });

    await ctx.step("GET /bot-tasks/:taskId → 200 the detail with its steps; another person's read and an unknown id → 404 bot_task_not_found", async () => {
      (await asMember.get(TASK, { params: tp }))
        .status(200).body().schema(BotTaskDetailSchema)
        .has('$.task_id', taskId).has('$.brief', 'Total the invoices of March.').has('$.status', 'working').has('$.steps', steps)
        .has('$.report', null).has('$.outputs', []).has('$.reminders', []).has('$.open_ask_ids', []);
      (await world.owner.get(TASK, { params: tp })).status(404).body().has('$.code', 'bot_task_not_found');
      (await asMember.get(TASK, { params: { ...params, taskId: crypto.randomUUID() } })).status(404).body().has('$.code', 'bot_task_not_found');
      (await asMember.get(TASK, { params: { ...params, taskId: 'not-a-uuid' } })).status(404).body().has('$.code', 'bot_task_not_found');
    });

    await ctx.step("PATCH /bot-tasks/:taskId: another person → 404 bot_task_not_found; an empty body → 400 bot_invalid; title → 200 renamed", async () => {
      (await world.owner.patch(TASK, { state: 'done' }, { params: tp })).status(404).body().has('$.code', 'bot_task_not_found');
      (await asMember.patch(TASK, {}, { params: tp })).status(400).body().has('$.code', 'bot_invalid');
      (await asMember.patch(TASK, { title: ' Total the March invoices ' }, { params: tp }))
        .status(200).body().schema(BotTaskSchema).has('$.title', 'Total the March invoices').has('$.status', 'working');
    });

    await ctx.step('PATCH {state: done} → 200 status done with done_at; it leaves the open view and lists in view=done, counts back to 0', async () => {
      const res = (await asMember.patch(TASK, { state: 'done' }, { params: tp })).status(200);
      res.body().schema(BotTaskSchema).has('$.state', 'done').has('$.status', 'done').has('$.archived_at', null);
      if (!res.json<{ done_at: string | null }>().done_at) throw new Error('done_at not set');
      (await asMember.get(TASKS, { params })).status(200).body().has('$.tasks', []).has('$.counts', { needs_you: 0, ready: 0, working: 0, scheduled: 0 });
      (await asMember.get(`${TASKS}?view=done`, { params })).status(200).body().has('$.tasks[0].task_id', taskId).has('$.tasks[0].status', 'done');
    });

    await ctx.step('PATCH {state: started} re-opens it → 200 status working, done_at null; it lists in the open view again', async () => {
      (await asMember.patch(TASK, { state: 'started' }, { params: tp }))
        .status(200).body().schema(BotTaskSchema).has('$.state', 'started').has('$.status', 'working').has('$.done_at', null);
      (await asMember.get(TASKS, { params })).status(200).body().has('$.tasks[0].task_id', taskId).has('$.counts.working', 1);
    });

    await ctx.step('PATCH {state: archived} → 200 status archived with archived_at; it lists in no view', async () => {
      const res = (await asMember.patch(TASK, { state: 'archived' }, { params: tp })).status(200);
      res.body().schema(BotTaskSchema).has('$.state', 'archived').has('$.status', 'archived');
      if (!res.json<{ archived_at: string | null }>().archived_at) throw new Error('archived_at not set');
      (await asMember.get(TASKS, { params })).status(200).body().has('$.tasks', []);
      (await asMember.get(`${TASKS}?view=done`, { params })).status(200).body().has('$.tasks', []);
      (await asMember.get(TASK, { params: tp })).status(200).body().has('$.status', 'archived');
    });
  } finally {
    // Cascades to agent_chat_runs.
    if (chatIds.length > 0) await world.db.query('DELETE FROM kortix.agent_chats WHERE chat_id = ANY($1::uuid[])', [chatIds]).catch(() => {});
    await world.db.query('DELETE FROM kortix.agent_profiles WHERE project_id = $1', [project.id]).catch(() => {});
    await world.close();
  }
});

flow('BOT-2', flowMeta('spaces', RETIRED_ROUTES, { timeoutMs: 60_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  const p = { projectId: project.id, botId: 'ledger', itemId: crypto.randomUUID(), spaceId: crypto.randomUUID(), principalType: 'member', principalId: world.ownerUserId, handle: '%2B15550000000' };
  const retired: Array<['get' | 'post' | 'put' | 'del', string]> = [
    ['post', '/v1/workspaces/:projectId/bots/:botId/archive'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/unarchive'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/inbox'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/inbox'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/inbox/:itemId/resolve'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/channels'],
    ['put', '/v1/workspaces/:projectId/bots/:botId/channels/:spaceId'],
    ['del', '/v1/workspaces/:projectId/bots/:botId/channels/:spaceId'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/members'],
    ['put', '/v1/workspaces/:projectId/bots/:botId/members/:principalType/:principalId'],
    ['del', '/v1/workspaces/:projectId/bots/:botId/members/:principalType/:principalId'],
    ['post', '/v1/workspaces/:projectId/bots/:botId/imessage/pairing'],
    ['get', '/v1/workspaces/:projectId/bots/:botId/imessage/handles'],
    ['del', '/v1/workspaces/:projectId/bots/:botId/imessage/handles/:handle'],
  ];
  const call = (method: 'get' | 'post' | 'put' | 'del', path: string) => {
    if (method === 'get') return world.owner.get(path, { params: p });
    if (method === 'del') return world.owner.del(path, { params: p });
    if (method === 'put') return world.owner.put(path, {}, { params: p });
    return world.owner.post(path, {}, { params: p });
  };
  try {
    await ctx.step('with kortix_bot off, every retired route → 403 feature_disabled', async () => {
      for (const [method, path] of retired) (await call(method, path)).status(403).body().has('$.code', 'feature_disabled');
    });
    await world.setFeature('kortix_bot', true);
    await ctx.step('with kortix_bot on, every retired route → 410 bot_route_retired', async () => {
      for (const [method, path] of retired) (await call(method, path)).status(410).body().has('$.code', 'bot_route_retired');
    });
  } finally {
    await world.close();
  }
});

const NEEDS_YOU = '/v1/workspaces/:projectId/needs-you';

flow('BOT-3', flowMeta('spaces', ['GET /v1/workspaces/:workspaceId/needs-you', 'PATCH /v1/projects/:projectId/features'], { timeoutMs: 60_000 }), async (ctx) => {
  const { project, world } = await openWorld(ctx);
  const params = { projectId: project.id };
  try {
    await ctx.step('with kortix_bot off, GET /needs-you → 403 feature_disabled; an anonymous caller → 401', async () => {
      (await world.owner.get(NEEDS_YOU, { params })).status(403).body().has('$.code', 'feature_disabled').has('$.feature', 'kortix_bot');
      (await ctx.client.as(ctx.P.ANON).get(NEEDS_YOU, { params })).status(401);
    });

    await world.setFeature('kortix_bot', true);

    await ctx.step('with kortix_bot on, the owner reads what waits on them → 200, the contract shape, on both mounts', async () => {
      for (const path of [NEEDS_YOU, '/v1/projects/:projectId/needs-you'] as const) {
        const res = await world.owner.get(path, { params, query: { tz: 'Europe/Berlin' } });
        res.status(200).body().schema(NeedsYouResponseSchema);
        const body = res.json<NeedsYouResponse>();
        if (!Array.isArray(body.items) || !Array.isArray(body.resolved_today)) throw new Error(`needs-you lists: ${JSON.stringify(body)}`);
      }
    });

    await ctx.step('?bot=ledger narrows to one Bot → 200; an unknown tz or a bot longer than a slug → 400 needs_you_invalid', async () => {
      (await world.owner.get(NEEDS_YOU, { params, query: { bot: 'ledger' } })).status(200).body().schema(NeedsYouResponseSchema);
      (await world.owner.get(NEEDS_YOU, { params, query: { tz: 'Not/AZone' } })).status(400).body().has('$.code', 'needs_you_invalid');
      (await world.owner.get(NEEDS_YOU, { params, query: { bot: 'x'.repeat(65) } })).status(400).body().has('$.code', 'needs_you_invalid');
    });
  } finally {
    await world.close();
  }
});

const IMESSAGE_WEBHOOK = '/v1/webhooks/imessage';

/** A `message.received` event of the local provider, as the raw body it signs. `service: null` leaves the field out. */
function imessageEvent(input: { messageId: string; from: string; text: string; to?: string; service?: 'imessage' | 'sms' | null }): string {
  const service = input.service === undefined ? 'imessage' : input.service;
  return JSON.stringify({
    type: 'message.received',
    message_id: input.messageId,
    from: input.from,
    to: input.to ?? LOCAL_IMESSAGE_LINE_HANDLE,
    text: input.text,
    ...(service ? { service } : {}),
    sent_at: new Date().toISOString(),
  });
}

/** The local provider's signature headers: hex HMAC-SHA256 of `<unix seconds>.<raw body>`. */
function signedHeaders(rawBody: string, secret = LOCAL_IMESSAGE_WEBHOOK_SECRET): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return { 'content-type': 'application/json', 'x-imessage-timestamp': timestamp, 'x-imessage-signature': `sha256=${signature}` };
}

/** The `imessage.inbound` job rows of one provider message (key `<line>:<message id>`; the local profile's line id is its handle). */
async function inboundJobs(world: AgentPrincipalsWorld, messageId: string) {
  const { rows } = await world.db.query<{ status: string; last_error: string | null }>(
    "SELECT status, last_error FROM kortix.job_queue WHERE queue = 'imessage.inbound' AND job_key = $1",
    [`${LOCAL_IMESSAGE_LINE_HANDLE}:${messageId}`],
  );
  return rows;
}

flow('BOT-4', flowMeta('spaces', ['POST /v1/webhooks/imessage'], { timeoutMs: 90_000 }), async (ctx) => {
  // The webhook of the one Kortix iMessage line. Pairing a number to a Bot is
  // retired (BOT-2), but the line still answers: each text is verified, then
  // stored as one durable job. The local profile runs the `local` provider.
  const { world } = await openWorld(ctx);
  const anon = ctx.client.as(ctx.P.ANON);
  const webhook = (rawBody: string, headers: Record<string, string> = signedHeaders(rawBody)) => anon.post(IMESSAGE_WEBHOOK, rawBody, { headers });
  const phone = `+1555${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`;
  const newMessageId = () => `ke2e-${crypto.randomUUID()}`;
  try {
    await ctx.step('a bad signature → 401 and no signature → 401; nothing is stored', async () => {
      const messageId = newMessageId();
      const raw = imessageEvent({ messageId, from: phone, text: 'forged' });
      (await webhook(raw, signedHeaders(raw, 'not-the-line-secret'))).status(401);
      (await webhook(raw, { 'content-type': 'application/json' })).status(401);
      if ((await inboundJobs(world, messageId)).length !== 0) throw new Error('a refused webhook stored a job');
    });

    await ctx.step('a signed SMS, a message with no service, or one to another line → 200 {ok: true, ignored: true}; no job', async () => {
      const cases = [{ service: 'sms' as const }, { service: null }, { to: '+15555550199' }];
      for (const extra of cases) {
        const messageId = newMessageId();
        (await webhook(imessageEvent({ messageId, from: phone, text: 'Ship it', ...extra })))
          .status(200).body().has('$.ok', true).has('$.ignored', true);
        if ((await inboundJobs(world, messageId)).length !== 0) throw new Error(`an ignored message stored a job: ${JSON.stringify(extra)}`);
      }
    });

    const messageId = newMessageId();
    const accepted = imessageEvent({ messageId, from: phone, text: 'What is on the release list today?' });

    await ctx.step('a signed iMessage → 200 {ok: true}; the job worker runs its one imessage.inbound job to done', async () => {
      (await webhook(accepted)).status(200).body().has('$.ok', true).has('$.duplicate', undefined).has('$.ignored', undefined);
      const [job] = await waitFor(() => inboundJobs(world, messageId), {
        until: ([row]) => Boolean(row && (row.status !== 'queued' || row.last_error)),
        timeoutMs: 30_000,
        intervalMs: 250,
        description: `the imessage.inbound job of ${messageId}`,
      });
      if (job?.status !== 'done') throw new Error(`imessage.inbound job ${messageId}: ${job?.status} ${job?.last_error ?? ''}`);
    });

    await ctx.step('the same webhook replayed → 200 {ok: true, duplicate: true}; still one job', async () => {
      (await webhook(accepted)).status(200).body().has('$.ok', true).has('$.duplicate', true);
      const jobs = await inboundJobs(world, messageId);
      if (jobs.length !== 1) throw new Error(`inbound jobs for one message: ${jobs.length}`);
    });
  } finally {
    await world.close();
  }
});
