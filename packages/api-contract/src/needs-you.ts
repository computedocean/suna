/**
 * Needs you: `GET /v1/workspaces/:workspaceId/needs-you` (flag `kortix_bot`).
 *
 * One list of everything that waits on the caller, from the stores that hold
 * it: parked session asks (questions, permission asks, connector approvals,
 * colleague access), review items, change requests, connector calls held for
 * approval, goals waiting on a person, and the caller's Bot tasks that are ready
 * for review. No store of its own: each item keeps
 * its own resolve path (`href`).
 *
 * Every item names the agent whose session asked (`agent_name`) and the Bot it
 * belongs to (`bot_id`): the primary agent of the session itself or of the
 * nearest ancestor session that runs one. `?bot=<slug>` keeps one Bot's items.
 *
 * Only items the caller may decide are listed. `resolved_today` lists the
 * items the caller may decide that were resolved since the start of the
 * caller's day (UTC when no `tz` is given), by anyone: not only the caller's
 * own decisions.
 */
import { z } from 'zod';

export const NEEDS_YOU_LIMITS = {
  items_max: 200,
  resolved_max: 50,
  title_chars: 200,
  detail_chars: 300,
} as const;

/**
 * - `question`: an agent asks the person a question in a session.
 * - `permission`: an agent asks to run a tool or command.
 * - `approval`: a connector action waits for approval.
 * - `access`: a colleague-access ask.
 * - `review`: a review item (an output or a decision).
 * - `change_request`: a config change waits for review.
 * - `goal`: a goal waits on a person.
 * - `task_ready`: one of the caller's Bot tasks is ready for review (Bot tasks, `bots.ts`).
 *   A task with an open ask is listed through that ask instead.
 */
export const NeedsYouKindSchema = z.enum(['question', 'permission', 'approval', 'access', 'review', 'change_request', 'goal', 'task_ready']);
export type NeedsYouKind = z.infer<typeof NeedsYouKindSchema>;

export const NeedsYouItemSchema = z.object({
  /** Stable across reads, prefixed by its store: `ask:`, `review:`, `cr:`, `call:`, `goal:`, `task:`. */
  id: z.string(),
  kind: NeedsYouKindSchema,
  title: z.string(),
  detail: z.string().nullable(),
  /** The agent of the session that asked; null when no session asked. */
  agent_name: z.string().nullable(),
  /** The Bot (primary agent) the item belongs to; null when none. */
  bot_id: z.string().nullable(),
  session_id: z.string().nullable(),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
  /** Where the web app resolves it, relative to the workspace (`/review?id=…`, `/sessions/<id>`, `/bot/<slug>` for an ask the caller's current Bot DM answers; any other ask opens the session that owns it). */
  href: z.string(),
});
export type NeedsYouItem = z.infer<typeof NeedsYouItemSchema>;

/** The stores Needs you reads. A store that fails to read is named in `failed_sources`. */
export const NeedsYouSourceSchema = z.enum(['asks', 'review', 'goals', 'tasks']);
export type NeedsYouSource = z.infer<typeof NeedsYouSourceSchema>;

export const NeedsYouResponseSchema = z.object({
  /** Open items, newest first, at most `NEEDS_YOU_LIMITS.items_max`. */
  items: z.array(NeedsYouItemSchema),
  /** Items the caller may decide, resolved today by anyone, newest first, at most `NEEDS_YOU_LIMITS.resolved_max`. */
  resolved_today: z.array(NeedsYouItemSchema),
  /** Open items per Bot slug (items with no Bot are not counted here). */
  by_bot: z.record(z.string(), z.number().int().nonnegative()),
  /** Stores that failed to read: their items are missing, so the list is partial. Absent or empty: complete. */
  failed_sources: z.array(NeedsYouSourceSchema).optional(),
});
export type NeedsYouResponse = z.infer<typeof NeedsYouResponseSchema>;

export const NEEDS_YOU_ROUTES = {
  list: '/needs-you',
} as const;
