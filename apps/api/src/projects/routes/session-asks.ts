/**
 * Session asks: the one list of everything an agent waits on a person for, and
 * the one place to decide it (lib/session-asks.ts has the model).
 *
 * GET  /v1/projects/:projectId/asks                  open asks the caller may decide
 * POST /v1/projects/:projectId/asks/:askId/answer    answer a question, decide a permission or access ask
 *
 * A connector approval is listed here and decided over `POST /approvals/:executionId`.
 */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { AppEnv } from '../../types';
import { auth, errors, json } from '../../openapi';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { logger } from '../../lib/logger';
import { readJsonObject } from '../../shared/http-body';
import { hiddenSpaceIds } from '../../shared/space-access';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { AnyObject, projectsApp } from '../lib/app';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { PROJECT_ACTIONS } from '../../iam';
import { askListable } from '../lib/needs-you/items';
import { approvalCallerOf } from '../lib/http-approval-caller';
import { projectReadView } from '../lib/project-read-view';
import { listOpenAsks, parseAskId } from '../lib/session-asks';
import { getColleagueAccessAsk } from '../lib/colleague-access';
import { ASK_SESSION_NOT_VISIBLE, askSessionVisible, visibleAskSessionIds, type AskVisibilityCaller } from '../lib/ask-visibility';
import { answerColleagueAccessAsk } from '../lib/colleague-access-answer';
import { readAskSessions } from '../lib/session-ask-sessions';
import {
  decidePendingPermission,
  getPendingPermission,
  markPermissionConsumed,
  renderPermissionDecisionPrompt,
  type PermissionDecision,
} from '../lib/pending-permissions';
import { getPendingQuestionById, dismissPendingQuestion } from '../lib/pending-questions';
import { answerPendingQuestion, askInHiddenSpace, isAnswerList, mayDecideAsk as mayDecide } from '../lib/question-answer';
import { PICK_EMOJI, chooseQuestionOption, tappableQuestion } from '../message-reactions/service';
import { rejectRuntimeQuestion, replyRuntimePermission } from '../session-lifecycle/runtime-asks';
import { deliverThroughQueue } from '../session-lifecycle';
import { assertMayRunSessionAgent, mayRunSessionAgent } from '../lib/http-session-agent-gate';
import { workspaceIdParam } from '../../shared/route-params';

/** The caller's credential for the visibility reads, as every session route passes it. */
function visibilityCallerOf(c: Context<AppEnv>): AskVisibilityCaller {
  return { callerSessionId: c.get('sessionId') ?? null, boundCredentialSessionId: callerKortixSessionId(c) };
}

/**
 * Of the sessions of connector approvals, those whose work the caller's Review
 * read filter admits (`projectReadView.visibleSessionIds`). Empty without
 * `project.review.read`.
 */
async function reviewVisibleSessions(
  c: Context<AppEnv>,
  loaded: NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>,
  projectId: string,
  sessionIds: string[],
): Promise<ReadonlySet<string>> {
  if (sessionIds.length === 0) return new Set();
  const reviewRead = await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_REVIEW_READ);
  if (!reviewRead) return new Set();
  return (await projectReadView(c, loaded)).visibleSessionIds(sessionIds);
}

export function registerSessionAsksRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/asks',
      operationId: 'asks.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'List the open asks that wait on a person',
      description:
        'Questions, permission asks, connector approvals and colleague access asks that wait on a person, newest first. ' +
        'Only asks the caller may decide, of sessions the caller may open: a project manager sees the sessions they can open, a member the sessions they launched. ' +
        'A private session is its owner\'s alone, unless the account lets admins open every session. ' +
        '`surface_session_id` keeps the asks shown on that session (a hidden worker\'s asks show on its root).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({ surface_session_id: z.string().optional(), limit: z.string().optional() }),
      },
      responses: { 200: json(AnyObject, 'Open asks'), ...errors(404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const surface = c.req.query('surface_session_id')?.trim() || undefined;
      const limit = Number.parseInt(c.req.query('limit') ?? '', 10);
      const asks = await listOpenAsks({ projectId, surfaceSessionId: surface, limit: Number.isFinite(limit) ? limit : undefined, projectMetadata: loaded.row.metadata });
      if (asks.length === 0) return c.json({ asks: [], total: 0 });

      const caller = await approvalCallerOf(c, loaded, projectId);
      const ids = asks.flatMap((a) => [a.session_id, a.surface_session_id]);
      const approvalIds = asks.flatMap((ask) => (ask.kind === 'approval' ? [ask.session_id] : []));
      const [sessions, hidden, openable, reviewVisible] = await Promise.all([
        readAskSessions(projectId, ids),
        hiddenSpaceIds(projectId, loaded.userId, callerKortixSessionId(c)),
        visibleAskSessionIds(loaded, ids, visibilityCallerOf(c)),
        reviewVisibleSessions(c, loaded, projectId, approvalIds),
      ]);
      const visible = asks.filter((ask) => {
        const surfaceRow = sessions.get(ask.surface_session_id) ?? sessions.get(ask.session_id);
        if (surfaceRow?.spaceId && hidden.has(surfaceRow.spaceId)) return false;
        // Only asks of a session the caller may open (lib/ask-visibility.ts) and may decide.
        // A connector approval takes the resolve route's rule on its own session, as Needs you does.
        return askListable(ask, { openable, reviewVisible, mayDecide: (pair) => mayDecide(caller, sessions, pair) });
      });
      return c.json({
        // A title only of a session the caller may open: an approval listed through Review can show on one they may not.
        asks: visible.map((ask) => ({
          ...ask,
          session_title: openable.has(ask.surface_session_id) ? (sessions.get(ask.surface_session_id)?.title ?? null) : null,
        })),
        total: visible.length,
      });
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/asks/{askId}/answer',
      operationId: 'asks.answer',
      'x-kortix-action': 'project.session.start',
      'x-kortix-exposure': 'human',
      tags: ['sessions'],
      summary: 'Answer a question or decide a permission or access ask',
      description:
        'A question takes `{ answers: string[][] }` (one list per question) or `{ dismiss: true }`. ' +
        'A permission ask takes `{ reply: "once" | "always" | "reject" }`. ' +
        'A colleague access ask takes `{ decision: "allow" | "deny" }`; a member allows only what an enabled agent already holds. ' +
        'A call that still waits live gets the decision at once; a parked one hears it as a new message in the session that asked. ' +
        'The caller must be able to open the session that asked or the one the ask shows in: otherwise 403 `ASK_SESSION_NOT_VISIBLE`, and nothing is recorded. ' +
        'A connector approval is decided over POST /approvals/:executionId.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), askId: z.string() }),
        body: { content: { 'application/json': { schema: AnyObject } } },
      },
      responses: { 200: json(AnyObject, 'Decided'), ...errors(400, 403, 404, 409) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const parsed = parseAskId(c.req.param('askId'));
      if (!parsed) return c.json({ error: 'Unknown ask id' }, 400);
      if (parsed.kind === 'approval') {
        return c.json({ error: 'Decide a connector approval over POST /approvals/:executionId', code: 'USE_APPROVALS_ROUTE' }, 400);
      }
      // An ask exists so the agent yields to a person: its own token never answers it.
      if (isProjectSessionPrincipal(c)) {
        return c.json({ error: "This ask waits for a person: the person the session works for answers it.", code: 'ASK_REQUIRES_HUMAN' }, 403);
      }
      const loaded = await loadProjectForUser(c, projectId, 'session');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const body = await readJsonObject(c);
      const caller = await approvalCallerOf(c, loaded, projectId);

      if (parsed.kind === 'access') {
        const ask = await getColleagueAccessAsk(projectId, parsed.id);
        if (!ask) return c.json({ error: 'Not found' }, 404);
        const decision = body.decision;
        if (decision !== 'allow' && decision !== 'deny') {
          return c.json({ error: "decision must be 'allow' or 'deny'" }, 400);
        }
        const sessions = await readAskSessions(projectId, [ask.sessionId, ask.surfaceSessionId ?? ask.sessionId]);
        if (askInHiddenSpace(sessions, ask, await hiddenSpaceIds(projectId, loaded.userId, callerKortixSessionId(c)))) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (!(await askSessionVisible(loaded, ask, visibilityCallerOf(c)))) return c.json(ASK_SESSION_NOT_VISIBLE, 403);
        if (!mayDecide(caller, sessions, { session_id: ask.sessionId, surface_session_id: ask.surfaceSessionId ?? ask.sessionId })) {
          return c.json({ error: 'Only a workspace manager or the session launcher can decide this' }, 403);
        }
        // An allow lets the asking session's agent go on: the decider must be
        // one who may run it. A deny is a safety action and stays open, but it
        // reaches the session only from someone who may run its agent: from
        // anyone else it is recorded and wakes nothing.
        if (decision === 'allow') await assertMayRunSessionAgent(c, loaded, projectId, ask.sessionId);
        const deliver = decision === 'allow' || (await mayRunSessionAgent(c, loaded, projectId, ask.sessionId));
        const answer = await answerColleagueAccessAsk({
          ask,
          decision,
          decidedBy: loaded.userId,
          isManager: caller.isManager,
          project: loaded.row,
          deliver,
        });
        return c.json(answer.body, answer.status);
      }

      if (parsed.kind === 'permission') {
        const ask = await getPendingPermission(projectId, parsed.id);
        if (!ask) return c.json({ error: 'Not found' }, 404);
        const reply = body.reply;
        if (reply !== 'once' && reply !== 'always' && reply !== 'reject') {
          return c.json({ error: "reply must be 'once', 'always' or 'reject'" }, 400);
        }
        const sessions = await readAskSessions(projectId, [ask.sessionId, ask.surfaceSessionId ?? ask.sessionId]);
        if (askInHiddenSpace(sessions, ask, await hiddenSpaceIds(projectId, loaded.userId, callerKortixSessionId(c)))) {
          return c.json({ error: 'Not found' }, 404);
        }
        if (!(await askSessionVisible(loaded, ask, visibilityCallerOf(c)))) return c.json(ASK_SESSION_NOT_VISIBLE, 403);
        if (!mayDecide(caller, sessions, { session_id: ask.sessionId, surface_session_id: ask.surfaceSessionId ?? ask.sessionId })) {
          return c.json({ error: 'Only a workspace manager or the session launcher can decide this' }, 403);
        }
        // `once` / `always` let the agent run the call: the decider must be one
        // who may run the agent. `reject` is a safety action and stays open; from
        // someone who may not run the agent it reaches only a turn that holds the
        // call live, and is never queued: it wakes and provisions nothing.
        if (reply !== 'reject') await assertMayRunSessionAgent(c, loaded, projectId, ask.sessionId);
        const deliver = reply !== 'reject' || (await mayRunSessionAgent(c, loaded, projectId, ask.sessionId));
        const result = await decidePermission({ ask, reply, userId: loaded.userId, deliver });
        return c.json(result.code ? { error: 'This ask was already decided', ...result } : result, result.code ? 409 : 200);
      }

      const question = await getPendingQuestionById(projectId, parsed.id);
      if (!question) return c.json({ error: 'Not found' }, 404);
      const sessions = await readAskSessions(projectId, [question.sessionId, question.surfaceSessionId ?? question.sessionId]);
      if (askInHiddenSpace(sessions, question, await hiddenSpaceIds(projectId, loaded.userId, callerKortixSessionId(c)))) {
        return c.json({ error: 'Not found' }, 404);
      }
      if (!(await askSessionVisible(loaded, question, visibilityCallerOf(c)))) return c.json(ASK_SESSION_NOT_VISIBLE, 403);
      if (!mayDecide(caller, sessions, { session_id: question.sessionId, surface_session_id: question.surfaceSessionId ?? question.sessionId })) {
        return c.json({ error: 'Only a workspace manager or the session launcher can answer this' }, 403);
      }
      if (body.dismiss === true) {
        const dismissed = await dismissPendingQuestion(question.sessionId, question.requestId);
        if (!dismissed) return c.json({ error: 'question was already answered', code: 'ALREADY_ANSWERED' }, 409);
        // A question that still waits live resolves as dismissed; a parked one is only closed.
        await rejectRuntimeQuestion(question.sessionId, question.requestId);
        return c.json({ ok: true, delivery: 'dismissed' });
      }
      const answers = body.answers;
      if (!isAnswerList(answers)) {
        return c.json({ error: 'answers must be a non-empty array of string arrays' }, 400);
      }
      // An answer runs the asking session's agent on the answerer's words; a
      // dismiss (above) is a safety action and stays open.
      await assertMayRunSessionAgent(c, loaded, projectId, question.sessionId);
      // One option of a single-choice question is a pick: it counts toward a quorum and shows who answered.
      const pick = answers.length === 1 && answers[0]!.length === 1 ? answers[0]![0]! : null;
      if (pick && tappableQuestion(question.questions)?.options.some((option) => option.label === pick)) {
        const chosen = await chooseQuestionOption({
          projectId,
          accountId: loaded.row.accountId,
          sessionId: question.surfaceSessionId ?? question.sessionId,
          messageKey: `question:${parsed.id}`,
          userId: loaded.userId,
          questionId: parsed.id,
          option: pick,
          emoji: PICK_EMOJI,
          caller,
        });
        if (chosen.status === 'answered') return c.json({ ok: chosen.delivery === 'delivered' || chosen.delivery === 'queued', delivery: chosen.delivery });
        if (chosen.status === 'voted') return c.json({ ok: true, delivery: 'voted', votes: chosen.votes, quorum: chosen.quorum });
        if (chosen.status === 'already_answered') return c.json({ error: 'question was already answered', code: 'ALREADY_ANSWERED' }, 409);
        if (chosen.status === 'not_allowed') return c.json({ error: 'Only a workspace manager or the session launcher can answer this' }, 403);
      }
      // A person answered (session tokens are refused above): delivery re-checks the agent.
      const answered = await answerPendingQuestion({ question, answers, userId: loaded.userId, checkSenderAgent: true });
      if (!answered.ok) return c.json({ error: 'question was already answered', code: 'ALREADY_ANSWERED' }, 409);
      return c.json({ ok: answered.delivery === 'delivered' || answered.delivery === 'queued', delivery: answered.delivery });
    },
  );
}

/**
 * Decide a permission ask. The runtime takes it live when the call still waits;
 * otherwise the decision is stored (an approval waits for the agent's re-run of
 * the same call) and the agent hears it as a new message.
 */
async function decidePermission(input: {
  ask: NonNullable<Awaited<ReturnType<typeof getPendingPermission>>>;
  reply: PermissionDecision;
  userId: string;
  /** False: a reject by a person who may not run the agent. A turn that holds
   *  the call live still gets the refusal; nothing is queued for the session,
   *  so no box wakes or is provisioned for it (`recorded`). */
  deliver: boolean;
}): Promise<{ ok: boolean; delivery: string; code?: string }> {
  const { ask, reply, userId } = input;
  const decided = await decidePendingPermission({ id: ask.id, decision: reply, decidedBy: userId });
  if (!decided) return { ok: false, delivery: 'none', code: 'ALREADY_DECIDED' };
  const live = await replyRuntimePermission(ask.sessionId, ask.requestId, reply);
  if (live === 'released') {
    await markPermissionConsumed(ask.id);
    return { ok: true, delivery: 'delivered' };
  }
  // A denial needs no re-run to consume it.
  if (reply === 'reject') await markPermissionConsumed(ask.id);
  if (!input.deliver) return { ok: true, delivery: 'recorded' };
  const outcome = await deliverThroughQueue({
    source: 'ui',
    idempotencyKey: `permission:${ask.sessionId}:${ask.requestId}`,
    sessionId: ask.sessionId,
    text: renderPermissionDecisionPrompt(ask, reply),
    // Harness context: the re-run call (or the agent's reply) is what the transcript shows.
    parts: [{ type: 'text', text: renderPermissionDecisionPrompt(ask, reply), synthetic: true }],
    userId,
    // A person decided: delivery re-checks they may run the agent it runs.
    checkSenderAgent: true,
  }, { wait: false }).catch((err) => {
    logger.warn('[asks] permission decision not delivered', { sessionId: ask.sessionId, error: err instanceof Error ? err.message : String(err) });
    return 'failed' as const;
  });
  return { ok: outcome === 'delivered' || outcome === 'queued', delivery: outcome };
}
