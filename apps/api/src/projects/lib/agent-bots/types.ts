/**
 * Bots v1 (flag `kortix_bot`): a Bot is a primary agent of kortix.yaml. The
 * names every agent-bots module shares: who calls (`BotActor`) and the errors
 * the routes answer. Pure: no I/O.
 */
import type { Actor } from '../../../iam/actor';
import { databaseErrorSummary } from '../../../shared/database-errors';

/** Who calls a Bot route. Built by `routes/bots.ts` from the credential. */
export interface BotActor {
  userId: string;
  /**
   * The request's IAM actor (`actorOf`), with the credential that authenticated it. Every agent
   * gate, file scope and writer check asks about this actor, never a rebuilt JWT actor: a scoped
   * token or a session credential keeps its own limits.
   */
  iam: Actor;
  /** The caller holds `project.agent.write` in this workspace: configures and shares every Bot, creates Team Bots. */
  mayWriteAgents: boolean;
  /** The session of a session-bound credential that acts as that session (a box token); null for a person. */
  sessionId: string | null;
  /** Any session-bound credential. Such a caller never configures, shares or creates a Bot. */
  sessionBound: boolean;
  /**
   * The caller's open Needs you items per Bot slug (`needsYouByBot`, needs-you/service.ts), read once per
   * list. `needs_you_count` and the `waiting` status come from it, so a badge matches the feed.
   * Absent: the open asks of the caller's chat trees are counted instead.
   */
  needsYouByBot?: () => Promise<Readonly<Record<string, number>>>;
  /**
   * The caller holds `project.session.stop`: closing a task stops its idle box only then, the same
   * leaf the stop route asks. Absent: the box is left running.
   */
  mayStopSessions?: () => Promise<boolean>;
  /**
   * The sessions of `ids` this request's credential may open (`visibleAskSessionIds`, the session
   * list rule). Chat previews, task counts and task lists show only these sessions.
   * Absent only in tests that build an actor by hand: every session is shown.
   */
  visibleSessions?: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
}

export type AgentBotErrorCode =
  | 'bot_not_found'
  | 'bot_forbidden'
  | 'bot_invalid'
  | 'bot_exists'
  | 'bot_route_retired'
  | 'bot_prompt_unreadable'
  | 'bot_task_not_found'
  | 'bot_task_exists';

/** A refusal the routes answer as `{ error, code }` with `status`. */
export class AgentBotError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 410,
    readonly code: AgentBotErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * An error of a path the Bot service calls (session create, the config
 * write), answered with its own status and body: the client sees the code that
 * path answers everywhere else (`config_volume_no_manifest`, a held write, a
 * create failure).
 */
export class AgentBotPassthroughError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body.error ?? 'The request failed.'));
  }
}

export const botNotFound = () => new AgentBotError(404, 'bot_not_found', 'Agent not found.');
export const botForbidden = (message: string) => new AgentBotError(403, 'bot_forbidden', message);
export const botInvalid = (message: string) => new AgentBotError(400, 'bot_invalid', message);
export const botTaskNotFound = () => new AgentBotError(404, 'bot_task_not_found', 'Task not found.');

/**
 * An error as a log line may carry it: a database error as its SQLSTATE only (no statement,
 * values or driver text, which can quote a prompt or a task note), else the error's own message.
 */
export function loggedError(error: unknown): string {
  // A database error keeps its SQLSTATE only: the driver's own message can quote a stored value.
  const summary = databaseErrorSummary(error);
  if (summary !== null) return summary.slice(0, summary.indexOf(':'));
  return error instanceof Error ? error.message : String(error);
}
