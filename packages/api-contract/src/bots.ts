/**
 * Bots: `/v1/workspaces/:workspaceId/bots/*` (workspace flag `kortix_bot`).
 *
 * v1 (Bots = Agents). A Bot IS a primary agent of kortix.yaml
 * (`agents.<slug>.primary: true`, "Show in sidebar"). `bot_id` is the agent's
 * slug. Name, description and instructions are the agent's `title`,
 * `description` and own prompt; who may use it is the agent's IAM grants.
 * There is no second prompt and no second access model. A non-primary agent
 * never renders as a Bot. My Kortix, when the workspace has it, is the first
 * Bot (`builtin: true`).
 *
 * - One chat per (Bot, person) (`BotChat`): a one-to-one DM. Under the hood the
 *   chat is one current session at a time; the API replaces it when the session
 *   can no longer continue (`generation` + 1) and keeps the older ones
 *   (`previous_session_ids`). The agent reads its earlier sessions itself
 *   (`kortix sessions log`), so nothing is copied over.
 * - The DM itself is stored apart from those sessions (`BotMessage`,
 *   `BOT_MESSAGE_ROUTES`): the person's prompts and the agent's posts.
 * - Work the Bot starts runs in background sessions (`BotRun`, trigger
 *   `child`): the Bot's working sessions.
 * - Personal or Team: a Personal Bot was created by the caller
 *   (`personal: true`) and is granted to them alone. Any member may create a
 *   Personal Bot; a Team Bot (granted to the whole workspace) needs the right
 *   to write agents.
 * - `configure` belongs to the Personal Bot's owner and to people who may write
 *   agents. `share` is the same set.
 * - Per-agent switches the platform holds (never kortix.yaml):
 *   `drive_enabled` (the Bot's own Drive folder, `drive_path`, mounted at
 *   `/drives/agent` in its sessions) and `capabilities` (`BOT_CAPABILITIES`),
 *   each also needing its workspace flag.
 *
 * v0 routes with no v1 equivalent (`archive`, `unarchive`, `inbox*`,
 * `channels*`, `members*`, `imessage*`) answer `410 bot_route_retired`.
 * "Needs you" is one feed for the whole workspace (`needs-you.ts`).
 *
 * Errors: `404 bot_not_found` (no such primary agent, or the caller may not
 * use it), `403 bot_forbidden` (visible, but the action needs a right the
 * caller lacks), `400 bot_invalid`, `409 bot_exists` (create: the slug is
 * taken), `410 bot_route_retired`. With the flag off every route answers like
 * any flag-gated route (`requireFeatureFlag`).
 */
import { z } from 'zod';

import { BotRunStepSchema } from './multi-agent';

export const BOT_LIMITS = {
  name_chars: 80,
  description_chars: 500,
  instructions_chars: 20_000,
  inbox_title_chars: 200,
  inbox_body_chars: 10_000,
  inbox_options_max: 6,
  list_max: 200,
  /** Most connector slugs in `blocked_connectors`. */
  blocked_connectors_max: 128,
  /** Most member grants (`BotMember`) on one Bot. */
  members_max: 100,
  /** Most older sessions listed in `BotChat.previous_session_ids`. */
  previous_sessions_max: 20,
  /** Longest `Bot.last_message.text`. */
  last_message_chars: 160,
  /** Longest `BotMessage.text` a post may carry (`PostChatMessageBody.text`). */
  message_text_max: 20_000,
  /** Most messages one page of a chat's DM returns (`BotMessagesQuery.limit`). */
  messages_page_max: 200,
} as const;

/**
 * The memory layer key of a Bot (`/v1/projects/:id/memory/layers/:key/*`).
 * `bot`: `bot:<bot_id>`, the Bot-wide memory everyone who uses the Bot reads;
 * only people who can configure the Bot write it. `mine`: `bot:<bot_id>:me`,
 * the caller's private memory with the Bot; only the caller reads and writes it.
 * Clients read the keys from `Bot.memory_layer_keys` and never build them.
 */
export const BOT_MEMORY_LAYER_KEY_RE = /^bot:([0-9a-f-]{36})(:me)?$/i;

export function botMemoryLayerKey(botId: string, scope: 'bot' | 'mine'): string {
  return scope === 'bot' ? `bot:${botId}` : `bot:${botId}:me`;
}

export const BotVisibilitySchema = z.enum(['private', 'workspace']);

/**
 * runtime_context key on a Bot chat session (v1): how the agent talks in a
 * one-to-one chat. The box adds it to the system prompt after the agent's own
 * prompt. Only the API writes it (a person cannot set a `kortix.` key).
 */
export const AGENT_CHAT_NOTE_CONTEXT_KEY = 'kortix.agent.chat_note';
/** Longest `AGENT_CHAT_NOTE_CONTEXT_KEY` value (one runtime_context value is at most 4,096 chars). */
export const AGENT_CHAT_NOTE_MAX = 4_000;

/**
 * Experimental capabilities a Bot may use. Each one also needs its workspace
 * flag: `vault` (agent_vault), `payments` (agent_payments), `browser`
 * (platinum_browser). Email and phone are channel features, not capabilities.
 */
export const BOT_CAPABILITIES = ['vault', 'payments', 'browser'] as const;
export const BotCapabilitySchema = z.enum(BOT_CAPABILITIES);
export type BotCapability = z.infer<typeof BotCapabilitySchema>;

/** The last message of the caller's chat with a Bot, for the sidebar row. */
export const BotLastMessageSchema = z.object({
  /** Plain text, at most `BOT_LIMITS.last_message_chars`. */
  text: z.string(),
  at: z.string(),
  from: z.enum(['bot', 'person']),
});
export type BotLastMessage = z.infer<typeof BotLastMessageSchema>;
export type BotVisibility = z.infer<typeof BotVisibilitySchema>;

/**
 * What the Bot is doing right now, derived from its runs and inbox:
 * - `idle`: no run in progress, nothing open in the inbox;
 * - `working`: at least one run in progress;
 * - `waiting`: an inbox item waits for a person;
 * - `archived`: the Bot is archived.
 */
export const BotStatusSchema = z.enum(['idle', 'working', 'waiting', 'archived']);
export type BotStatus = z.infer<typeof BotStatusSchema>;

/** The caller's rights on one Bot. */
export const BotAccessSchema = z.object({
  use: z.boolean(),
  configure: z.boolean(),
  share: z.boolean(),
});
export type BotAccess = z.infer<typeof BotAccessSchema>;

export const BotSchema = z.object({
  bot_id: z.string(),
  project_id: z.string(),
  name: z.string(),
  description: z.string(),
  /** Standing instructions a person wrote. The Bot's own learned memory lives in Drive (`memory_paths`). */
  instructions: z.string(),
  /**
   * v1: true only when the Bot's prompt file could not be read. `instructions`
   * is then a blank stand-in, and a PATCH that sets `instructions` answers
   * `409 bot_prompt_unreadable`. Absent or false: `instructions` is the prompt.
   */
  instructions_unavailable: z.boolean().optional(),
  /** The Agent this Bot runs on; null = the project default agent. */
  agent_name: z.string().nullable(),
  owner_user_id: z.string(),
  visibility: BotVisibilitySchema,
  status: BotStatusSchema,
  /** Drive folders. `bot`: shared with everyone who can use the Bot. `mine`: private to the caller. */
  memory_paths: z.object({ bot: z.string(), mine: z.string() }),
  /** The memory layer keys of the same two folders, for the memory routes (`botMemoryLayerKey`). */
  memory_layer_keys: z.object({ bot: z.string(), mine: z.string() }),
  /**
   * Connector slugs the Bot's sessions may not use. Empty: every connector its
   * agent may use. A change applies to the Bot's open chats and to every
   * session it starts after the change; the agent's own grant never changes.
   */
  blocked_connectors: z.array(z.string()),
  /** Open inbox items the caller can see. */
  open_inbox_count: z.number().int().nonnegative(),
  access: BotAccessSchema,
  created_at: z.string(),
  updated_at: z.string(),
  archived_at: z.string().nullable(),
  // ── v1 (Bots = Agents). Optional on the wire type so older readers keep compiling; the v1 API always sends them. ──
  /** The agent's color from kortix.yaml, for its mark. */
  color: z.string().nullable().optional(),
  /** My Kortix: the platform's own agent, listed first, not editable. */
  builtin: z.boolean().optional(),
  /** The caller created it as a Personal Bot. */
  personal: z.boolean().optional(),
  /** The last message of the caller's chat with it; null before the first one. */
  last_message: BotLastMessageSchema.nullable().optional(),
  /** The Bot wrote after the caller last read the chat. */
  unread: z.boolean().optional(),
  /** The current session of the caller's chat with it (`BotChat.session_id`); null before the first open, or when the request's credential may not open it. */
  chat_session_id: z.string().nullable().optional(),
  /** Open "needs you" items from this Bot's sessions that the caller may decide. */
  needs_you_count: z.number().int().nonnegative().optional(),
  /** Working sessions of the caller's chat that are still running. */
  working_count: z.number().int().nonnegative().optional(),
  /** Working sessions of the caller's chat, running or finished in the last 30 days. */
  sessions_count: z.number().int().nonnegative().optional(),
  /** The Bot's own Drive folder (`/Agents/<slug>`) mounts at `/drives/agent` in its sessions. */
  drive_enabled: z.boolean().optional(),
  /** The Drive path of that folder. */
  drive_path: z.string().optional(),
  /** The capabilities the Bot may use now: its own list, or every capability whose workspace flag is on when it has none. */
  capabilities: z.array(BotCapabilitySchema).optional(),
  /** The Bot has its own capability list (false: it follows the workspace flags). */
  capabilities_limited: z.boolean().optional(),
  /** The agent's model pin from kortix.yaml; null = the workspace default. */
  model: z.string().nullable().optional(),
});
export type Bot = z.infer<typeof BotSchema>;

export const BotListResponseSchema = z.object({ bots: z.array(BotSchema) });
export type BotListResponse = z.infer<typeof BotListResponseSchema>;

export const BotCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(BOT_LIMITS.name_chars),
  description: z.string().max(BOT_LIMITS.description_chars).optional(),
  instructions: z.string().max(BOT_LIMITS.instructions_chars).optional(),
  agent_name: z.string().min(1).nullable().optional(),
  visibility: BotVisibilitySchema.optional(),
  /** v1: the agent's color. */
  color: z.string().max(32).nullable().optional(),
  /** v1: the agent's model pin; null = the workspace default. */
  model: z.string().max(200).nullable().optional(),
});
export type BotCreateInput = z.infer<typeof BotCreateInputSchema>;

const ConnectorSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/, 'a connector slug');

export const BotUpdateInputSchema = BotCreateInputSchema.partial().extend({
  /** The full new list (replaces the old one). Needs `configure`. */
  blocked_connectors: z.array(ConnectorSlugSchema).max(BOT_LIMITS.blocked_connectors_max).optional(),
  /** v1: mount the Bot's own Drive folder in its sessions. Needs `configure`. */
  drive_enabled: z.boolean().optional(),
  /** v1: the full new capability list (replaces the old one). Needs `configure`. */
  capabilities: z.array(BotCapabilitySchema).max(BOT_CAPABILITIES.length).optional(),
});
export type BotUpdateInput = z.infer<typeof BotUpdateInputSchema>;

/**
 * The caller's one-to-one chat with a Bot. `POST .../bots/:botId/chat` gets or
 * creates it and returns the session to open with `useSession`.
 */
export const BotChatSchema = z.object({
  bot_id: z.string(),
  /** The current session. */
  session_id: z.string(),
  /** Starts at 1; +1 each time the API replaces a session that can no longer continue. */
  generation: z.number().int().positive(),
  /** The chat's older sessions, newest first, at most `BOT_LIMITS.previous_sessions_max`; read-only history. */
  previous_session_ids: z.array(z.string()),
  /** People in the chat. v1: always 1 (a one-to-one chat). */
  member_count: z.number().int().nonnegative(),
});
export type BotChat = z.infer<typeof BotChatSchema>;

/**
 * One grant to use a private Bot: a person (`member`, a user id) or an IAM
 * group (`group`, a group id). Owner and admins manage grants (`share`).
 */
export const BotMemberSchema = z.object({
  principal_type: z.enum(['member', 'group']),
  principal_id: z.string(),
  added_by_user_id: z.string(),
  created_at: z.string(),
});
export type BotMember = z.infer<typeof BotMemberSchema>;

export const BotMemberListResponseSchema = z.object({ members: z.array(BotMemberSchema) });
export type BotMemberListResponse = z.infer<typeof BotMemberListResponseSchema>;

export const BotRunTriggerSchema = z.enum(['chat', 'channel', 'child', 'schedule']);
export type BotRunTrigger = z.infer<typeof BotRunTriggerSchema>;

export const BotRunStatusSchema = z.enum(['running', 'done', 'failed']);
export type BotRunStatus = z.infer<typeof BotRunStatusSchema>;

/** One run = one session the Bot owns. The audit trail: who asked, what started it, where. */
// A Bot task's plan lives with the multi-agent contract: kortixd's `update_plan` imports it from there.
export {
  BOT_RUN_STEP_TITLE_MAX,
  BOT_RUN_STEPS_MAX,
  BotRunPlanBodySchema,
  BotRunStepSchema,
  BotRunStepStatusSchema,
  type BotRunPlanBody,
  type BotRunStep,
  type BotRunStepStatus,
} from './multi-agent';
export const BotRunSchema = z.object({
  run_id: z.string(),
  bot_id: z.string(),
  session_id: z.string(),
  parent_session_id: z.string().nullable(),
  trigger: BotRunTriggerSchema,
  /** The person whose request started the run; null for a schedule. */
  requested_by_user_id: z.string().nullable(),
  /** Channel the run belongs to; null for a private chat. */
  space_id: z.string().nullable(),
  title: z.string(),
  status: BotRunStatusSchema,
  created_at: z.string(),
  finished_at: z.string().nullable(),
  /** The task's plan as its session last wrote it; empty until it writes one. */
  steps: z.array(BotRunStepSchema),
});
export type BotRun = z.infer<typeof BotRunSchema>;

export const BotRunListResponseSchema = z.object({ runs: z.array(BotRunSchema) });
export type BotRunListResponse = z.infer<typeof BotRunListResponseSchema>;

/**
 * "Needs you": what the Bot asks a person to do.
 * - `decision`: pick one of `options`; `recommended` is the Bot's pick;
 * - `review`: look at a result (a PR, a file, a link) and accept or reject it;
 * - `permission`: allow an action the Bot may not take on its own;
 * - `report`: an FYI; resolving it only marks it read.
 */
export const BotInboxKindSchema = z.enum(['decision', 'review', 'permission', 'report']);
export type BotInboxKind = z.infer<typeof BotInboxKindSchema>;

export const BotInboxStatusSchema = z.enum(['open', 'resolved']);
export type BotInboxStatus = z.infer<typeof BotInboxStatusSchema>;

export const BotInboxItemSchema = z.object({
  item_id: z.string(),
  bot_id: z.string(),
  kind: BotInboxKindSchema,
  title: z.string(),
  body: z.string(),
  options: z.array(z.string()),
  recommended: z.string().nullable(),
  /** A link to the result under review (PR, file path, URL); null when none. */
  link: z.string().nullable(),
  /** The session that raised it; the answer goes back there. */
  session_id: z.string(),
  /** The person the item is for; null = anyone with `use` on the Bot (channel work). */
  for_user_id: z.string().nullable(),
  space_id: z.string().nullable(),
  status: BotInboxStatusSchema,
  answer: z.string().nullable(),
  answered_by_user_id: z.string().nullable(),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
});
export type BotInboxItem = z.infer<typeof BotInboxItemSchema>;

export const BotInboxListResponseSchema = z.object({ items: z.array(BotInboxItemSchema) });
export type BotInboxListResponse = z.infer<typeof BotInboxListResponseSchema>;

/** Raised by a Bot session (agent session credential only). */
export const BotInboxCreateInputSchema = z.object({
  kind: BotInboxKindSchema,
  title: z.string().trim().min(1).max(BOT_LIMITS.inbox_title_chars),
  body: z.string().max(BOT_LIMITS.inbox_body_chars).optional(),
  options: z.array(z.string().min(1)).max(BOT_LIMITS.inbox_options_max).optional(),
  recommended: z.string().nullable().optional(),
  link: z.string().nullable().optional(),
});
export type BotInboxCreateInput = z.infer<typeof BotInboxCreateInputSchema>;

/** A person answers. The answer is delivered to `session_id` as a message. */
export const BotInboxResolveInputSchema = z.object({
  answer: z.string().max(BOT_LIMITS.inbox_body_chars).optional(),
});
export type BotInboxResolveInput = z.infer<typeof BotInboxResolveInputSchema>;

/** A Bot's membership in a Channel (space). */
export const BotChannelSchema = z.object({
  bot_id: z.string(),
  space_id: z.string(),
  added_by_user_id: z.string(),
  created_at: z.string(),
});
export type BotChannel = z.infer<typeof BotChannelSchema>;

export const BotChannelListResponseSchema = z.object({ channels: z.array(BotChannelSchema) });
export type BotChannelListResponse = z.infer<typeof BotChannelListResponseSchema>;

/** iMessage pairing limits. A code is single use. */
export const BOT_IMESSAGE_LIMITS = {
  /** Characters in a pairing code (no 0, O, 1, I, L). */
  code_chars: 6,
  /** Minutes a pairing code stays valid. */
  code_ttl_minutes: 15,
  /** Most live (unused, unexpired) codes per person per Bot; a new code expires the oldest. */
  live_codes_max: 3,
} as const;

/**
 * A pairing code for the caller and one Bot. The person texts
 * `Connect to <Bot name>: <code>` to `line_handle` from their phone.
 * `sms_url` opens Messages with that text filled in; `qr_url` encodes the same link.
 */
export const BotImessagePairingSchema = z.object({
  code: z.string(),
  expires_at: z.string(),
  sms_url: z.string(),
  qr_url: z.string(),
  /** The Kortix iMessage line: a phone number (E.164) or an Apple ID email. */
  line_handle: z.string(),
});
export type BotImessagePairing = z.infer<typeof BotImessagePairingSchema>;

/** One phone number (or Apple ID email) paired with a Bot. Texts from it prompt the Bot's chat as `user_id`. */
export const BotImessageHandleSchema = z.object({
  /** Normalized: E.164 (`+15551230001`) or a lowercase email. */
  handle: z.string(),
  bot_id: z.string(),
  user_id: z.string(),
  created_at: z.string(),
  last_message_at: z.string().nullable(),
});
export type BotImessageHandle = z.infer<typeof BotImessageHandleSchema>;

/**
 * The caller's paired numbers. `available` is false when the server has no
 * iMessage provider: then `handles` is empty and pairing answers
 * `404 imessage_unavailable`.
 */
export const BotImessageHandleListResponseSchema = z.object({ available: z.boolean(), handles: z.array(BotImessageHandleSchema) });
export type BotImessageHandleListResponse = z.infer<typeof BotImessageHandleListResponseSchema>;

/**
 * Routes (all under `/v1/projects/:projectId`):
 * - `GET    /bots`                               → BotListResponse (Bots the caller can use; `?archived=1` adds archived ones the caller can configure)
 * - `POST   /bots`                               → Bot (201)
 * - `GET    /bots/:botId`                        → Bot
 * - `PATCH  /bots/:botId`                        → Bot (configure; `visibility` needs share)
 * - `POST   /bots/:botId/archive`                → Bot (configure)
 * - `POST   /bots/:botId/unarchive`              → Bot (configure)
 * - `POST   /bots/:botId/chat`                   → BotChat (use)
 * - `GET    /bots/:botId/runs`                   → BotRunListResponse (use: own + channel runs; configure: all)
 * - `GET    /bots/:botId/inbox`                  → BotInboxListResponse (`?status=open|resolved`)
 * - `POST   /bots/:botId/inbox`                  → BotInboxItem (201; the Bot's own session only)
 * - `POST   /bots/:botId/inbox/:itemId/resolve`  → BotInboxItem
 * - `GET    /bots/:botId/channels`               → BotChannelListResponse
 * - `PUT    /bots/:botId/channels/:spaceId`      → BotChannel (configure + member of the channel)
 * - `DELETE /bots/:botId/channels/:spaceId`      → 204 (configure)
 * - `GET    /bots/:botId/members`                → BotMemberListResponse (use or share)
 * - `PUT    /bots/:botId/members/:principalType/:principalId`    → BotMember (share; idempotent)
 * - `DELETE /bots/:botId/members/:principalType/:principalId`    → 204 (share, or the member themselves)
 * - `POST   /bots/:botId/imessage/pairing`                       → BotImessagePairing (201; use; 404 imessage_unavailable without a provider)
 * - `GET    /bots/:botId/imessage/handles`                       → BotImessageHandleListResponse (use; the caller's own numbers; `available`)
 * - `DELETE /bots/:botId/imessage/handles/:handle`               → 204 (the number's owner, or configure)
 */
export const BOT_ROUTES = {
  list: '/bots',
  create: '/bots',
  get: '/bots/:botId',
  update: '/bots/:botId',
  archive: '/bots/:botId/archive',
  unarchive: '/bots/:botId/unarchive',
  chat: '/bots/:botId/chat',
  runs: '/bots/:botId/runs',
  inbox: '/bots/:botId/inbox',
  inboxResolve: '/bots/:botId/inbox/:itemId/resolve',
  channels: '/bots/:botId/channels',
  channel: '/bots/:botId/channels/:spaceId',
  members: '/bots/:botId/members',
  member: '/bots/:botId/members/:principalType/:principalId',
  imessagePairing: '/bots/:botId/imessage/pairing',
  imessageHandles: '/bots/:botId/imessage/handles',
  imessageHandle: '/bots/:botId/imessage/handles/:handle',
  /** v1: mark the caller's chat with the Bot read. */
  read: '/bots/:botId/read',
  /** v1: the working sessions of all the caller's Bot chats (`BotRunListResponse`), newest first. */
  allRuns: '/bot-runs',
} as const;

/**
 * Bot tasks (v1, flag `kortix_bot`): one unit of Bot work a person sees,
 * opens, replies to and closes. Every task belongs to one person's chat with
 * one Bot and is private to that person, also on a Team Bot.
 *
 * - Three paths create one: the quick-add field (`origin: person`), a
 *   background child the Bot starts from its chat (`origin: bot`), and an
 *   accepted suggestion (`origin: suggestion`, later).
 * - `state` is what is stored (`started`, `done`, `archived`; `suggested`
 *   later). `status` is derived on every read, first match wins:
 *   `archived`, `done`, `suggested`, `needs_you` (an open ask on the task
 *   session), `working` (its run is running), `scheduled` (an active reminder
 *   on the task session; `next_at`), `failed`, `ready_for_review`.
 * - Only the person closes a task (`done`, `archived`). A reply to a done task
 *   re-opens it.
 * - A task's child session (`session_id`) is also its reply thread.
 *
 * Errors: `404 bot_task_not_found` (no such task, or another person's),
 * `409 bot_task_limit` (the chat started too many sessions; `retry_at`),
 * `409 bot_task_exists` (`task_id` names a task of another chat),
 * `400 bot_invalid`, `404 bot_not_found`, `403 bot_forbidden`.
 */
export const BOT_TASK_LIMITS = {
  title_chars: 200,
  brief_chars: 8_000,
  /** Longest `BotTask.summary`: the first sentence of the report. */
  summary_chars: 160,
  list_max: 200,
  /** The `done` view lists tasks closed in the last this-many days. */
  done_days: 30,
} as const;

/** The status a person sees, derived on read. */
export const BotTaskStatusSchema = z.enum(['suggested', 'needs_you', 'working', 'scheduled', 'failed', 'ready_for_review', 'done', 'archived']);
export type BotTaskStatus = z.infer<typeof BotTaskStatusSchema>;

/** The stored state: only the person's decisions. */
export const BotTaskStateSchema = z.enum(['suggested', 'started', 'done', 'archived']);
export type BotTaskState = z.infer<typeof BotTaskStateSchema>;

export const BotTaskOriginSchema = z.enum(['person', 'bot', 'suggestion']);
export type BotTaskOrigin = z.infer<typeof BotTaskOriginSchema>;

/** `GET /bot-tasks?view=`: `open` (not done or archived), `scheduled` (with the chat reminders), `done` (last 30 days). */
export const BotTaskViewSchema = z.enum(['open', 'scheduled', 'done']);
export type BotTaskView = z.infer<typeof BotTaskViewSchema>;

/** A file the task's report names. */
export const BotTaskOutputSchema = z.object({ path: z.string(), kind: z.string() });
export type BotTaskOutput = z.infer<typeof BotTaskOutputSchema>;

/** An active reminder on a task session (or, as a `kind: reminder` row, on a chat session). */
export const BotTaskReminderSchema = z.object({
  reminder_id: z.string(),
  session_id: z.string(),
  /** The next fire; null for a reminder that waits on no clock. */
  next_at: z.string().nullable(),
  recurring: z.boolean(),
});
export type BotTaskReminder = z.infer<typeof BotTaskReminderSchema>;

export const BotTaskSchema = z.object({
  /**
   * `task`: a row of the task table. `reminder` (`view=scheduled` only): an active reminder the
   * Bot chat session holds itself; `task_id` is the reminder id and it takes no PATCH.
   */
  kind: z.enum(['task', 'reminder']),
  task_id: z.string(),
  /** The Bot (agent slug). */
  bot_id: z.string(),
  title: z.string(),
  brief: z.string(),
  state: BotTaskStateSchema,
  origin: BotTaskOriginSchema,
  status: BotTaskStatusSchema,
  /** The task's child session, also its reply thread; null until its session exists. */
  session_id: z.string().nullable(),
  run_id: z.string().nullable(),
  /** The title of the step in progress (else the first pending one); null without a plan. */
  current_step: z.string().nullable(),
  steps: z.array(BotRunStepSchema),
  /** The first sentence of the report, at most `BOT_TASK_LIMITS.summary_chars`; null without one. */
  summary: z.string().nullable(),
  /** The next fire of the earliest active reminder on the task session; null without one. */
  next_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  started_at: z.string().nullable(),
  done_at: z.string().nullable(),
  archived_at: z.string().nullable(),
});
export type BotTask = z.infer<typeof BotTaskSchema>;

/** `GET /bot-tasks/:taskId`: the task with its full report, outputs, active reminders and open asks. */
export const BotTaskDetailSchema = BotTaskSchema.extend({
  report: z.string().nullable(),
  outputs: z.array(BotTaskOutputSchema),
  reminders: z.array(BotTaskReminderSchema),
  /** Ids of the open asks on the task session (`GET /sessions/:id/asks` reads them). */
  open_ask_ids: z.array(z.string()),
});
export type BotTaskDetail = z.infer<typeof BotTaskDetailSchema>;

/**
 * The caller's open tasks by status, across every view and Bot filter of the request's `bot`: the
 * {@link BOT_TASK_LIMITS.list_max} most recently updated open tasks, the same ones `view=open` lists.
 * The sidebar Tasks count is `needs_you + ready`.
 */
export const BotTaskCountsSchema = z.object({
  needs_you: z.number().int().nonnegative(),
  ready: z.number().int().nonnegative(),
  working: z.number().int().nonnegative(),
  scheduled: z.number().int().nonnegative(),
});
export type BotTaskCounts = z.infer<typeof BotTaskCountsSchema>;

export const BotTaskListResponseSchema = z.object({ tasks: z.array(BotTaskSchema), counts: BotTaskCountsSchema });
export type BotTaskListResponse = z.infer<typeof BotTaskListResponseSchema>;

export const BotTaskCreateInputSchema = z.object({
  /** Generated by the client: a retried create with the same id returns the same task. */
  task_id: z.string().uuid(),
  title: z.string().trim().min(1).max(BOT_TASK_LIMITS.title_chars),
  /** The person's full text when it is longer than the title. */
  brief: z.string().max(BOT_TASK_LIMITS.brief_chars).optional(),
  /** Not taken yet: a non-empty list is `400 bot_invalid`. */
  attachment_ids: z.array(z.string()).max(0).optional(),
});
export type BotTaskCreateInput = z.infer<typeof BotTaskCreateInputSchema>;

/** At least one of `title` and `state`; an empty body is `400 bot_invalid`. */
export const BotTaskUpdateInputSchema = z.object({
  title: z.string().trim().min(1).max(BOT_TASK_LIMITS.title_chars).optional(),
  /** `done` / `archived` close it (and cancel its session's active reminders); `started` re-opens it without a new turn. */
  state: z.enum(['started', 'done', 'archived']).optional(),
});
export type BotTaskUpdateInput = z.infer<typeof BotTaskUpdateInputSchema>;

/**
 * Routes (under `/v1/workspaces/:workspaceId`, flag `kortix_bot`):
 * - `GET   /bot-tasks`               → BotTaskListResponse (`?bot=<slug>&view=open|scheduled|done&limit≤200`)
 * - `GET   /bot-tasks/:taskId`       → BotTaskDetail (the owner)
 * - `POST  /bots/:botId/tasks`       → BotTask (201; a person; idempotent on `task_id`)
 * - `PATCH /bot-tasks/:taskId`       → BotTask (the owner)
 */
export const BOT_TASK_ROUTES = {
  list: '/bot-tasks',
  get: '/bot-tasks/:taskId',
  create: '/bots/:botId/tasks',
  update: '/bot-tasks/:taskId',
} as const;

/**
 * Bot chat messages (v1, flag `kortix_bot`): the stored DM of one person's chat
 * with a Bot, apart from the sessions that do the work (Slack-CLI style).
 *
 * - A `person` message is stored when a prompt reaches the chat session (web,
 *   mobile and CLI alike), idempotent on the prompt's own message id.
 * - An `agent` message is a post: `kortix board post` from the chat session or
 *   one of its task sessions (`cli`), or, at the end of a chat session's turn,
 *   the turn's last visible text (`auto`). The platform skips the `auto` post
 *   when that text is empty or equals (trimmed, whitespace collapsed) a message
 *   the session already posted since the turn's person message. A task session
 *   never auto-posts.
 * - `seq` orders one chat, from 1. A page is the newest messages before
 *   `before`, returned oldest first.
 *
 * Errors: `404 bot_not_found` (the flag is off, no such chat, or a session that
 * is not the chat session or one of its runs), `400 bot_invalid`.
 */
export const BOT_MESSAGE_AUTHORS = ['person', 'agent'] as const;
export const BotMessageAuthorSchema = z.enum(BOT_MESSAGE_AUTHORS);
export type BotMessageAuthor = z.infer<typeof BotMessageAuthorSchema>;

/** `person`: a prompt the person sent. `cli`: `kortix board post`. `auto`: the turn-end post. */
export const BOT_MESSAGE_SOURCES = ['person', 'cli', 'auto'] as const;
export const BotMessageSourceSchema = z.enum(BOT_MESSAGE_SOURCES);
export type BotMessageSource = z.infer<typeof BotMessageSourceSchema>;

export const BotMessageSchema = z.object({
  message_id: z.string().uuid(),
  chat_id: z.string().uuid(),
  /** The message's place in its chat, from 1. */
  seq: z.number().int().min(1),
  author: BotMessageAuthorSchema,
  /** The person who wrote a `person` message; null for an `agent` message. */
  user_id: z.string().uuid().nullable(),
  /** The session the message reached (person) or came from (agent); null when none. */
  session_id: z.string().nullable(),
  /** The chat run of that session; null when it has none. */
  run_id: z.string().uuid().nullable(),
  /** The task whose session posted it; null when none. */
  task_id: z.string().uuid().nullable(),
  /** Markdown. */
  text: z.string(),
  /** Files the message carries (paths in the session's workspace). */
  files: z.array(z.object({ path: z.string(), kind: z.string() })),
  source: BotMessageSourceSchema,
  /** ISO 8601. */
  created_at: z.string(),
});
export type BotMessage = z.infer<typeof BotMessageSchema>;

export const BotMessagesResponseSchema = z.object({
  /** Oldest first. */
  messages: z.array(BotMessageSchema),
  /** Older messages exist: ask again with `before` = the first message's `seq`. */
  has_more: z.boolean(),
});
export type BotMessagesResponse = z.infer<typeof BotMessagesResponseSchema>;

/** The query of both list routes. Query values arrive as strings and are coerced. */
export const BotMessagesQuerySchema = z.object({
  /** Only messages with a lower `seq` (exclusive). Absent: the newest page. */
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(BOT_LIMITS.messages_page_max).default(50),
  /** Only messages whose text contains this, case-insensitive. */
  q: z.string().max(200).optional(),
});
export type BotMessagesQuery = z.infer<typeof BotMessagesQuerySchema>;

/** A post from a Bot session (`kortix board post`). */
export const PostChatMessageBodySchema = z.object({
  text: z.string().min(1).max(BOT_LIMITS.message_text_max),
  /** Files to attach, as paths in the posting session's workspace. */
  files: z.array(z.object({ path: z.string() })).max(10).optional(),
  /** Generated by the caller: a retried post with the same id returns the same message. */
  message_id: z.string().uuid().optional(),
});
export type PostChatMessageBody = z.infer<typeof PostChatMessageBodySchema>;

export const PostChatMessageResponseSchema = z.object({ message: BotMessageSchema });
export type PostChatMessageResponse = z.infer<typeof PostChatMessageResponseSchema>;

/**
 * Routes (under `/v1/workspaces`, the same mount as `BOT_ROUTES`; flag `kortix_bot`, off: `403 feature_disabled`):
 * - `GET  list`        `bots.messages.list`           → BotMessagesResponse. The caller's own chat with
 *   the agent; `404 bot_not_found` when the caller has no chat with it; a session token `403 bot_forbidden`.
 * - `POST sessionPost` `sessions.chatMessages.create` → PostChatMessageResponse (201). Only the
 *   session's own token (`403 bot_forbidden`); the session is the chat session or one of its tasks,
 *   else `404 bot_not_found` ("This session is not an agent chat or one of its tasks.").
 * - `GET  sessionList` `sessions.chatMessages.list`   → BotMessagesResponse. Same auth as
 *   `sessionPost`; the chat's whole history across every session; `q` filters.
 */
export const BOT_MESSAGE_ROUTES = {
  list: '/{workspaceId}/bots/{botId}/messages',
  sessionPost: '/{workspaceId}/sessions/{sessionId}/chat-messages',
  sessionList: '/{workspaceId}/sessions/{sessionId}/chat-messages',
} as const;
