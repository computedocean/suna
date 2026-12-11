/**
 * Needs you: the pure half. Text limits, the start of the caller's day, the
 * item ids and links, and the assembly of one response from the store reads.
 * Wire contract: @kortix/api-contract needs-you.ts.
 */
import { NEEDS_YOU_LIMITS, type NeedsYouItem, type NeedsYouResponse, type NeedsYouSource } from '@kortix/api-contract';
import { NO_ATTRIBUTION, type Attribution } from './attribution';

/**
 * An item before attribution: what one store read gives. `answer_session_id`
 * (not on the wire) is the session whose control answers a session ask: the
 * surface of a question, permission or access ask, the calling session of a
 * connector approval. Absent: the item keeps its link.
 */
export type SourceItem = Omit<NeedsYouItem, 'agent_name' | 'bot_id'> & { answer_session_id?: string };

/** One line of plain text: whitespace runs fold into one space, then cut at `max` characters with an ellipsis. Null when empty. */
export function plainText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

export const itemTitle = (value: unknown, fallback: string): string =>
  plainText(value, NEEDS_YOU_LIMITS.title_chars) ?? plainText(fallback, NEEDS_YOU_LIMITS.title_chars) ?? '';
export const itemDetail = (value: unknown): string | null => plainText(value, NEEDS_YOU_LIMITS.detail_chars);

/** A timestamp as ISO 8601 UTC. Postgres text timestamps (`2026-12-09 10:00:00.1+00`) and Dates both read; anything else stays as given. */
export function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

/** True when `tz` is an IANA time zone this runtime knows. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Milliseconds `tz` is ahead of UTC at `at`. */
function zoneOffsetMs(at: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(at));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return asUtc - (at - (at % 1000));
}

/**
 * 00:00 of `now`'s calendar day in `tz` (UTC when null), as an instant. The
 * offset is read twice, so a DST change between UTC midnight and local
 * midnight lands on the right hour.
 */
export function startOfDay(now: Date, tz: string | null): Date {
  if (!tz || tz === 'UTC') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const local = new Date(now.getTime() + zoneOffsetMs(now.getTime(), tz));
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const first = zoneOffsetMs(midnightAsUtc, tz);
  const second = zoneOffsetMs(midnightAsUtc - first, tz);
  return new Date(midnightAsUtc - second);
}

/** Links relative to the workspace, as the web app routes them. */
export const NEEDS_YOU_HREF = {
  session: (sessionId: string) => `/sessions/${encodeURIComponent(sessionId)}`,
  review: (inboxId: string) => `/review?id=${encodeURIComponent(inboxId)}`,
  goal: (goalId: string) => `/goals/${encodeURIComponent(goalId)}`,
  bot: (slug: string) => `/bot/${encodeURIComponent(slug)}`,
  task: (taskId: string) => `/tasks?task=${encodeURIComponent(taskId)}`,
} as const;

export const NEEDS_YOU_ID = {
  ask: (kind: 'question' | 'permission' | 'access', rowId: string) => `ask:${kind}:${rowId}`,
  review: (reviewItemId: string) => `review:${reviewItemId}`,
  cr: (crId: string) => `cr:${crId}`,
  call: (executionId: string) => `call:${executionId}`,
  goal: (goalId: string) => `goal:${goalId}`,
  task: (taskId: string) => `task:${taskId}`,
} as const;

const newestFirst = (key: 'created_at' | 'resolved_at') => (a: SourceItem, b: SourceItem) => {
  const x = a[key] ?? '';
  const y = b[key] ?? '';
  return x < y ? 1 : x > y ? -1 : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
};

/** Keep the first item of each id (a connector call that both `/asks` and Review list). */
function unique(items: readonly SourceItem[]): SourceItem[] {
  const seen = new Set<string>();
  const out: SourceItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/**
 * One response from the store reads: attributed, deduplicated by id, newest
 * first, capped at `NEEDS_YOU_LIMITS`. `by_bot` counts every open item of a
 * Bot, before the `bot` filter and the cap, so a sidebar can show each Bot's
 * count from one read. `bot` keeps one Bot's items in `items` and `resolved_today`.
 * A session ask that the caller's current DM session answers links to the
 * Bot (`/bot/<slug>`). Every other item keeps its store's link: an ask of an
 * earlier DM generation, of a task or of another person's chat opens the
 * session that owns it. `failed` names the stores that did not read.
 */
export function assembleNeedsYou(input: {
  open: readonly SourceItem[];
  resolved: readonly SourceItem[];
  attribution: ReadonlyMap<string, Attribution>;
  bot: string | null;
  failed?: readonly NeedsYouSource[];
}): NeedsYouResponse {
  const attributed = (item: SourceItem): NeedsYouItem => {
    const who = (item.session_id ? input.attribution.get(item.session_id) : undefined) ?? NO_ATTRIBUTION;
    const { answer_session_id: answerSession, ...wire } = item;
    const inDm = who.chatBot && who.chatSession && answerSession === who.chatSession;
    return { ...wire, href: inDm ? NEEDS_YOU_HREF.bot(who.chatBot!) : item.href, agent_name: who.agentName, bot_id: who.botId };
  };
  const open = unique(input.open).sort(newestFirst('created_at')).map(attributed);
  const resolved = unique(input.resolved).sort(newestFirst('resolved_at')).map(attributed);
  const byBot: Record<string, number> = {};
  for (const item of open) if (item.bot_id) byBot[item.bot_id] = (byBot[item.bot_id] ?? 0) + 1;
  const keep = (item: NeedsYouItem) => input.bot === null || item.bot_id === input.bot;
  return {
    items: open.filter(keep).slice(0, NEEDS_YOU_LIMITS.items_max),
    resolved_today: resolved.filter(keep).slice(0, NEEDS_YOU_LIMITS.resolved_max),
    by_bot: byBot,
    failed_sources: [...new Set(input.failed ?? [])],
  };
}

/** Every session id the items name, for one attribution read. */
export function sessionIdsOf(...lists: ReadonlyArray<readonly SourceItem[]>): string[] {
  const ids = new Set<string>();
  for (const list of lists) for (const item of list) if (item.session_id) ids.add(item.session_id);
  return [...ids];
}

/**
 * The feed for a client that has no Tasks page (the mobile app until its Tasks screen ships): a
 * `task_ready` item becomes a `review` of the task's session (`/sessions/<id>`), a kind and a link that
 * client already opens. An item without a session is left out. `by_bot` is unchanged: the item still
 * waits on the person. Pure.
 */
export function withoutTaskItems(body: NeedsYouResponse): NeedsYouResponse {
  const map = (items: readonly NeedsYouItem[]) =>
    items.flatMap((item): NeedsYouItem[] => {
      if (item.kind !== 'task_ready') return [item];
      return item.session_id ? [{ ...item, kind: 'review', href: NEEDS_YOU_HREF.session(item.session_id) }] : [];
    });
  return { ...body, items: map(body.items), resolved_today: map(body.resolved_today) };
}

/** The request comes from the mobile app (`X-Kortix-Client-Version: mobile/<version>`). A compatibility switch, never access. */
export function isMobileClient(clientVersion: string | null | undefined): boolean {
  return /^mobile\//i.test(clientVersion?.trim() ?? '');
}
