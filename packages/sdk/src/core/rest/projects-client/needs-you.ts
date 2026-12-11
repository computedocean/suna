/**
 * Needs you (project flag `kortix_bot`): one list of everything that waits on
 * the caller in a workspace. The API reads it from the stores that hold each
 * item: parked session asks (questions, permission asks, connector approvals,
 * colleague access), review items, change requests, connector calls held for
 * approval, goals waiting on a person, and the caller's Bot tasks that are
 * ready for review. Each item keeps its own resolve path (`href`); this feed
 * never resolves anything.
 *
 * Every item names the agent whose session asked (`agent_name`) and the Bot
 * it belongs to (`bot_id`). Only items the caller may decide are listed.
 *
 * The wire types mirror `@kortix/api-contract` needs-you.ts; this package does
 * not import it (`src/contract-drift.test.ts` holds the two equal).
 */

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/**
 * - `question`: an agent asks the person a question in a session.
 * - `permission`: an agent asks to run a tool or command.
 * - `approval`: a connector action waits for approval.
 * - `access`: a colleague-access ask.
 * - `review`: a review item (an output or a decision).
 * - `change_request`: a config change waits for review.
 * - `goal`: a goal waits on a person.
 * - `task_ready`: one of the caller's Bot tasks is ready for review (`href` is `/tasks?task=<task_id>`).
 *   A task with an open ask is listed through that ask instead.
 */
export type NeedsYouKind = 'question' | 'permission' | 'approval' | 'access' | 'review' | 'change_request' | 'goal' | 'task_ready';

export interface NeedsYouItem {
  /** Stable across reads, prefixed by its store: `ask:`, `review:`, `cr:`, `call:`, `goal:`, `task:`. */
  id: string;
  kind: NeedsYouKind;
  title: string;
  detail: string | null;
  /** The agent of the session that asked; null when no session asked. */
  agent_name: string | null;
  /** The Bot (primary agent) the item belongs to; null when none. */
  bot_id: string | null;
  session_id: string | null;
  created_at: string;
  resolved_at: string | null;
  /** Where the web app resolves it, relative to the workspace (`/review?id=…`, `/sessions/<id>`, `/bot/<slug>` for an ask the caller's current Bot DM answers). */
  href: string;
}

export interface NeedsYouResponse {
  /** Open items, newest first, at most 200. */
  items: NeedsYouItem[];
  /** Resolved since the start of the caller's day, newest first, at most 50. */
  resolved_today: NeedsYouItem[];
  /** Open items per Bot slug. Items with no Bot are not counted here. */
  by_bot: Record<string, number>;
  /** Stores that failed to read: their items are missing, so the list is partial. Absent or empty: complete. */
  failed_sources?: Array<'asks' | 'review' | 'goals' | 'tasks'>;
}

/** `bot`: keep one Bot's items (its slug). `tz`: the caller's IANA time zone, where "today" starts for `resolved_today`. */
export interface NeedsYouOptions {
  bot?: string;
  tz?: string;
}

/** What waits on the caller in the workspace (`GET /workspaces/:id/needs-you`). */
export async function getNeedsYou(projectId: string, options?: NeedsYouOptions): Promise<NeedsYouResponse> {
  if (!projectId || projectId === '.' || projectId === '..') {
    throw new Error(`Refused the workspace id "${projectId}": a "." or ".." segment would send the request to another endpoint. Pass ids exactly as Kortix prints them.`);
  }
  const params = [
    ...(options?.bot ? [`bot=${encodeURIComponent(options.bot)}`] : []),
    ...(options?.tz ? [`tz=${encodeURIComponent(options.tz)}`] : []),
  ];
  const suffix = params.length ? `?${params.join('&')}` : '';
  return unwrap(
    await backendApi.get<NeedsYouResponse>(`/workspaces/${encodeURIComponent(projectId)}/needs-you${suffix}`),
    'Needs you request failed',
  );
}
