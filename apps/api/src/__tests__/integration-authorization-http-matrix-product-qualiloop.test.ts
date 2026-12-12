import { afterAll, expect, spyOn } from 'bun:test';
import { accountMembers, projectSessions, sessionLogs, sessionLogThreads, sessionLogMessages, sessionTurns, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- The real protocol hashes the conversation id to its durable session; no lifecycle calls are replaced.
import { kortixSessionIdFor } from '../projects/qualiloop/spans';
import { insertIntoView } from './helpers/compat-views';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { seedProject, removeSeeded, type SeededProject } from './helpers/integration-fixtures';

const previous = { secret: config.QUALILOOP_AGENT_SECRET, project: config.QUALILOOP_KORTIX_PROJECT_ID, traces: config.QUALILOOP_OTLP_TRACES_URL, key: config.QUALILOOP_PROJECT_KEY };
const secret = 'synthetic-evaluation-secret';
const evaluations: SeededProject[] = [];
const transport = spyOn(globalThis, 'fetch');
transport.mockImplementation(Object.assign(async () => { throw new Error('No network is permitted in a completed Qualiloop replay'); }, { preconnect: globalThis.fetch.preconnect }));
afterAll(async () => {
  await removeSeeded(evaluations);
  transport.mockRestore();
  config.QUALILOOP_AGENT_SECRET = previous.secret;
  config.QUALILOOP_KORTIX_PROJECT_ID = previous.project;
  config.QUALILOOP_OTLP_TRACES_URL = previous.traces;
  config.QUALILOOP_PROJECT_KEY = previous.key;
});

registerAuthorizationMatrix('product-qualiloop', {
  'qualiloop.chat': async cell => {
    config.QUALILOOP_AGENT_SECRET = secret;
    const evaluation = await seedProject('qualiloop-replay');
    evaluations.push(evaluation);
    const projectId = evaluation.project_id;
    const accountId = evaluation.account_id;
    config.QUALILOOP_KORTIX_PROJECT_ID = projectId;
    config.QUALILOOP_OTLP_TRACES_URL = '';
    config.QUALILOOP_PROJECT_KEY = '';
    // The internal protocol runs as the configured evaluation project's owner, not the HTTP principal.
    // Existing fixture people stay people; standalone service accounts are never inserted into auth.users.
    await insertIntoView(db, accountMembers, { accountId, userId: cell.userId, accountRole: 'owner' });
    const conversation = `synthetic-${projectId}`;
    const sessionId = kortixSessionIdFor(projectId, conversation);
    const prompt = 'Return the synthetic answer.';
    const reply = 'A synthetic replayed answer.';
    await db.insert(projectSessions).values({ sessionId, accountId, projectId, branchName: sessionId, createdBy: cell.userId, status: 'stopped', metadata: { qualiloop_turns: { '0': { lastSeq: 0 } } } });
    await db.insert(sessionLogs).values({ sessionId, accountId, projectId, v: 1, harnessCurrent: 'pi', restoreGrade: 'full', record: {} });
    await db.insert(sessionLogThreads).values({ sessionId, threadId: 'root', v: 1, record: {} });
    for (const [seq, role, text] of [[1, 'user', prompt], [2, 'assistant', reply]] as const) {
      await db.insert(sessionLogMessages).values({ sessionId, messageId: `synthetic-${seq}`, threadId: 'root', seq, role, kind: 'turn', inContext: true, createdAt: new Date(), v: 1, producer: {}, generation: 0, rev: seq, contentHash: `synthetic-${seq}`, record: { seq, role, blocks: [{ type: 'text', text }], in_context: true } });
    }
    await db.insert(sessionTurns).values({ turnToken: crypto.randomUUID(), sessionId, sandboxId: crypto.randomUUID(), accountId, projectId, state: 'ended', endReason: 'completed', logDurableAt: new Date() });
    const state = async () => ({ sessions: await db.select().from(projectSessions).where(eq(projectSessions.projectId, projectId)), turns: await db.select().from(sessionTurns).where(eq(sessionTurns.projectId, projectId)), messages: await db.select().from(sessionLogMessages).where(eq(sessionLogMessages.sessionId, sessionId)).orderBy(sessionLogMessages.seq), lifecycle: await db.select().from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.projectId, projectId)), network: transport.mock.calls.length });
    const before = await state();
    const body = { prompt, metadata: { session_id: conversation, turn_index: 0 } };
    for (const headers of [new Headers(), new Headers({ 'x-agent-secret': 'wrong-synthetic-secret' })]) {
      const refused = await cell.request('qualiloop.chat', { body, headers });
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'Unauthorized' });
      expect(await state()).toEqual(before);
    }
    const response = await cell.request('qualiloop.chat', { body, headers: { 'x-agent-secret': secret } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reply });
    expect(await state()).toEqual(before);
  },
});
