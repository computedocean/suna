/**
 * Session reminders: a scheduled prompt into ONE existing session.
 *
 * A reminder is a `project_trigger_runtime` row whose `schedule_spec.reminder` is set.
 * It never appears in kortix.yaml: an agent or a person creates it with one API
 * call, and the trigger scheduler claims and fires it like any cron row. A fire
 * queues the reminder prompt into the reminder's session. It never creates a session;
 * when the session is gone, the fire turns the reminder off (`lib/trigger-fire.ts`).
 *
 * Reminder ids are `reminder.<hex>`. The manifest slug pattern has no `.`, so a
 * kortix.yaml trigger can never collide with a reminder on the table's
 * (project_id, slug) key.
 */
import { randomBytes } from 'node:crypto';
import { accountDeletionRequests, projectTriggerRuntime } from '@kortix/db';
import { reminderPromptText as sharedReminderPromptText } from '@kortix/shared';
import { formatDurationSeconds, parseDurationSeconds } from '@kortix/manifest-schema';
import { Cron } from 'croner';
import { and, asc, count, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { REMINDER_ID_PREFIX } from '../../notifications/push-payload';
import { db, withDbTransaction } from '../../shared/db';
import {
  nextTriggerScheduleSlot,
  triggerScheduleRevision,
  validateTriggerCron,
  validateTriggerTimezone,
} from '../trigger-schedule';
import type { GitTriggerSpec } from '../triggers';
import { accountsView, projectsView } from '../../workspaces/rows';

/** A recurring reminder fires at most once per 5 minutes. Each fire is a model turn. */
export const REMINDER_MIN_INTERVAL_SECONDS = 300;
/** Active (scheduled) reminders one session may hold. */
export const REMINDER_MAX_ACTIVE_PER_SESSION = 20;
/** Active reminders one project may hold, across all its sessions. */
export const REMINDER_MAX_ACTIVE_PER_PROJECT = 200;
/** No first fire, `at`, or `every` beyond a year: a larger value overflows `Date` (HTTP 500). */
const REMINDER_MAX_HORIZON_SECONDS = 366 * 86400;
const HORIZON_LIMIT = `must be at most ${formatDurationSeconds(REMINDER_MAX_HORIZON_SECONDS)}`;
export const REMINDER_PROMPT_MAX_LENGTH = 10_000;
const REMINDER_NAME_MAX_LENGTH = 120;

export interface ReminderDraft {
  prompt: string;
  name: string | null;
  everySeconds: number | null;
  cron: string | null;
  timezone: string;
  /** The first fire. For a one-shot reminder it is also the only fire. */
  firstFireAt: Date;
}

function durationSeconds(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null;
  if (typeof value === 'string') return parseDurationSeconds(value);
  return null;
}

/**
 * Parse a create body. `every` (duration) or `cron` makes the reminder recurring;
 * `at` (ISO-8601) or `in` (duration) sets the first fire. `at`/`in` alone is a
 * one-shot reminder. Durations are `30m`, `1h`, `2d`, or whole seconds.
 */
export function parseReminderDraft(body: Record<string, unknown>, now: Date): ReminderDraft | { error: string } {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return { error: 'prompt is required' };
  if (prompt.length > REMINDER_PROMPT_MAX_LENGTH) {
    return { error: `prompt must be at most ${REMINDER_PROMPT_MAX_LENGTH} characters` };
  }
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null;
  if (name && name.length > REMINDER_NAME_MAX_LENGTH) {
    return { error: `name must be at most ${REMINDER_NAME_MAX_LENGTH} characters` };
  }

  const has = (key: string) => body[key] !== undefined && body[key] !== null;
  if (has('every') && has('cron')) return { error: 'Pass every or cron, not both' };
  if (has('at') && has('in')) return { error: 'Pass at or in, not both' };
  if (has('cron') && (has('at') || has('in'))) {
    return { error: 'A cron loop sets its own fire times; drop at/in' };
  }
  if (!has('every') && !has('cron') && !has('at') && !has('in')) {
    return { error: 'Say when the loop fires: every, cron, at, or in' };
  }

  let start: Date | null = null;
  if (has('at')) {
    const ms = typeof body.at === 'string' ? Date.parse(body.at) : Number.NaN;
    if (Number.isNaN(ms)) return { error: 'at must be an ISO-8601 instant, e.g. 2026-10-01T09:00:00Z' };
    if (ms - now.getTime() > REMINDER_MAX_HORIZON_SECONDS * 1000) return { error: `at ${HORIZON_LIMIT} from now` };
    start = new Date(ms);
  } else if (has('in')) {
    const seconds = durationSeconds(body.in);
    if (!seconds) return { error: 'in must be a duration like 30m, 24h, or 2d' };
    if (seconds > REMINDER_MAX_HORIZON_SECONDS) return { error: `in ${HORIZON_LIMIT}` };
    start = new Date(now.getTime() + seconds * 1000);
  }
  if (start && start.getTime() <= now.getTime()) return { error: 'at must be in the future' };

  const timezone = typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'UTC';
  const timezoneError = validateTriggerTimezone(timezone);
  if (timezoneError) return { error: timezoneError };

  let everySeconds: number | null = null;
  if (has('every')) {
    everySeconds = durationSeconds(body.every);
    if (!everySeconds) return { error: 'every must be a duration like 30m, 1h, or 1d' };
    if (everySeconds > REMINDER_MAX_HORIZON_SECONDS) return { error: `every ${HORIZON_LIMIT}` };
    if (everySeconds < REMINDER_MIN_INTERVAL_SECONDS) {
      return { error: `every must be at least ${formatDurationSeconds(REMINDER_MIN_INTERVAL_SECONDS)}` };
    }
  }

  let cron: string | null = null;
  let cronFirst: Date | null = null;
  if (has('cron')) {
    cron = typeof body.cron === 'string' ? body.cron.trim() : '';
    const cronError = cron ? validateTriggerCron(cron, timezone) : 'cron must be a cron expression';
    if (cronError) return { error: cronError };
    const schedule = new Cron(cron, { paused: true, timezone });
    cronFirst = schedule.nextRun(now);
    const second = cronFirst ? schedule.nextRun(cronFirst) : null;
    if (!cronFirst) return { error: 'cron never fires after now' };
    if (second && second.getTime() - cronFirst.getTime() < REMINDER_MIN_INTERVAL_SECONDS * 1000) {
      return { error: `cron must fire at most once per ${formatDurationSeconds(REMINDER_MIN_INTERVAL_SECONDS)}` };
    }
  }

  const firstFireAt =
    start ?? cronFirst ?? new Date(now.getTime() + (everySeconds as number) * 1000);
  return { prompt, name, everySeconds, cron, timezone, firstFireAt };
}

export function newReminderId(): string {
  return `${REMINDER_ID_PREFIX}${randomBytes(6).toString('hex')}`;
}

/** The trigger spec the scheduler stores and fires for one reminder. */
export function reminderSpec(input: {
  id: string;
  sessionId: string;
  agent: string;
  draft: ReminderDraft;
  now: Date;
  promptAuthorUserId?: string | null;
}): GitTriggerSpec {
  const { draft } = input;
  const oneShot = !draft.everySeconds && !draft.cron;
  return {
    slug: input.id,
    path: '',
    name: draft.name ?? input.id,
    type: 'cron',
    agent: input.agent,
    model: null,
    enabled: true,
    promptTemplate: draft.prompt,
    cron: draft.cron,
    runAt: oneShot ? draft.firstFireAt.toISOString() : null,
    timezone: draft.timezone,
    secretEnv: null,
    sessionMode: 'pinned',
    pinnedSessionId: input.sessionId,
    sessionKey: null,
    filter: null,
    reminder: {
      everySeconds: draft.everySeconds,
      createdAt: input.now.toISOString(),
      ...(input.promptAuthorUserId ? { promptAuthorUserId: input.promptAuthorUserId } : {}),
    },
  };
}

/** Header words for a session-target trigger whose source is not a schedule. */
const SOURCE_WORDS: Partial<Record<GitTriggerSpec['type'], string>> = {
  webhook: 'webhook',
  event: 'connector event',
  app: 'App event',
  change_request: 'change request merged',
};

/**
 * The text a fire delivers — `@kortix/shared` owns the format so web/mobile parse
 * the same header. A schedule fire sends the prompt as stored (a loop, unchanged);
 * any other source sends `rendered`, the prompt rendered against its payload.
 */
export function reminderPromptText(spec: GitTriggerSpec, rendered?: string): string {
  if (spec.type === 'cron') {
    return sharedReminderPromptText({ id: spec.slug, recurring: !spec.runAt, prompt: spec.promptTemplate });
  }
  // A merge of one named change request happens once; every other source repeats.
  const recurring = !(spec.type === 'change_request' && spec.changeRequest?.crId);
  return sharedReminderPromptText({
    id: spec.slug,
    recurring,
    prompt: rendered ?? spec.promptTemplate,
    source: SOURCE_WORDS[spec.type] ?? spec.type,
  });
}

type RuntimeRow = typeof projectTriggerRuntime.$inferSelect;

export type ReminderState = 'active' | 'paused' | 'done';

export function serializeSessionReminder(row: RuntimeRow) {
  const spec = row.scheduleSpec as unknown as GitTriggerSpec;
  const everySeconds = spec.reminder?.everySeconds ?? null;
  // A one-shot that fired is done for good: pausing it afterwards (an agent
  // cleaning up) or a failed fire switching it off does not make it resumable.
  const fired = Boolean(spec.runAt && row.lastScheduledFor);
  // Only a schedule has a next fire: a webhook, event or merge trigger waits with none.
  const scheduled = spec.type === 'cron';
  const state: ReminderState =
    fired || (scheduled && row.enabled && !row.nextFireAt) ? 'done' : row.enabled ? 'active' : 'paused';
  return {
    id: row.slug,
    session_id: row.sessionId,
    // What fires it (`lib/runtime-triggers.ts`): a loop is `schedule`.
    source_type: spec.type === 'cron' ? 'schedule' : spec.type,
    name: spec.name === row.slug ? null : spec.name,
    prompt: spec.promptTemplate,
    every: everySeconds ? formatDurationSeconds(everySeconds) : null,
    every_seconds: everySeconds,
    cron: spec.cron,
    timezone: spec.timezone,
    at: spec.runAt,
    state,
    next_fire_at: row.nextFireAt?.toISOString() ?? null,
    last_fired_at: row.lastFiredAt?.toISOString() ?? null,
    last_status: row.lastStatus,
    last_error: row.lastError,
    created_by: row.ownerUserId,
    created_at: spec.reminder?.createdAt ?? null,
    // Fires while the project or account pauses every trigger ("Run just this one").
    pause_exempt: row.pauseExemptAt != null,
    // The row's own switches: "Run just this one" needs both off-pause (on, not auto-paused).
    enabled: row.enabled,
    auto_paused: row.autoPausedAt != null,
  };
}

const isReminderRow = sql`${projectTriggerRuntime.scheduleSpec} ->> 'reminder' is not null`;

export async function listSessionReminders(projectId: string, sessionId: string): Promise<RuntimeRow[]> {
  return db
    .select()
    .from(projectTriggerRuntime)
    .where(
      and(
        eq(projectTriggerRuntime.projectId, projectId),
        eq(projectTriggerRuntime.sessionId, sessionId),
        isReminderRow,
      ),
    )
    .orderBy(
      asc(sql`${projectTriggerRuntime.scheduleSpec} -> 'reminder' ->> 'createdAt'`),
      asc(projectTriggerRuntime.slug),
    );
}

/** Rows the project page reads. Callers filter by session visibility. */
export const PROJECT_REMINDER_LIST_LIMIT = 200;

/**
 * Every reminder in a project: active by next fire, then paused, then done by
 * last fire. Unpinned rows (their session row is gone) are left out.
 */
export async function listProjectReminders(projectId: string): Promise<RuntimeRow[]> {
  return db
    .select()
    .from(projectTriggerRuntime)
    .where(
      and(
        eq(projectTriggerRuntime.projectId, projectId),
        isNotNull(projectTriggerRuntime.sessionId),
        isReminderRow,
      ),
    )
    .orderBy(
      sql`case when ${projectTriggerRuntime.scheduleRunAt} is not null and ${projectTriggerRuntime.lastScheduledFor} is not null then 2 when ${projectTriggerRuntime.enabled} and ${projectTriggerRuntime.nextFireAt} is not null then 0 when not ${projectTriggerRuntime.enabled} then 1 else 2 end`,
      sql`${projectTriggerRuntime.nextFireAt} asc nulls last`,
      sql`${projectTriggerRuntime.lastFiredAt} desc nulls last`,
      asc(projectTriggerRuntime.slug),
    )
    // ponytail: one page of 200; add a cursor when a project holds more.
    .limit(PROJECT_REMINDER_LIST_LIMIT);
}

export async function getSessionReminder(
  projectId: string,
  sessionId: string,
  id: string,
): Promise<RuntimeRow | null> {
  const [row] = await db
    .select()
    .from(projectTriggerRuntime)
    .where(
      and(
        eq(projectTriggerRuntime.projectId, projectId),
        eq(projectTriggerRuntime.sessionId, sessionId),
        eq(projectTriggerRuntime.slug, id),
        isReminderRow,
      ),
    )
    .limit(1);
  return row ?? null;
}

type Db = Pick<typeof db, 'select' | 'insert'>;

/** Enabled and able to fire: a schedule with a next slot, or any other source (it has none). */
const activeReminder = [
  eq(projectTriggerRuntime.enabled, true),
  or(isNotNull(projectTriggerRuntime.nextFireAt), ne(projectTriggerRuntime.triggerType, 'cron')),
  isReminderRow,
] as const;

export async function countActiveSessionReminders(projectId: string, sessionId: string, q: Db = db): Promise<number> {
  const [row] = await q
    .select({ n: count() })
    .from(projectTriggerRuntime)
    .where(
      and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.sessionId, sessionId), ...activeReminder),
    );
  return Number(row?.n ?? 0);
}

async function countActiveProjectReminders(projectId: string, q: Db): Promise<number> {
  const [row] = await q
    .select({ n: count() })
    .from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), ...activeReminder));
  return Number(row?.n ?? 0);
}

/**
 * Insert a reminder unless the session or the project is at its cap. The count and
 * the insert run under one per-project advisory lock: without it, concurrent creates
 * all read the same count and step past the cap (40 parallel POSTs stored 40).
 */
export async function insertSessionReminderWithinCaps(
  input: Parameters<typeof insertSessionReminder>[0],
): Promise<{ row: RuntimeRow } | { error: string }> {
  const { projectId } = input;
  const sessionId = input.spec.pinnedSessionId as string;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`reminders:${projectId}`}, 0))`);
    if ((await countActiveSessionReminders(projectId, sessionId, tx)) >= REMINDER_MAX_ACTIVE_PER_SESSION) {
      return { error: `This session already has ${REMINDER_MAX_ACTIVE_PER_SESSION} active loops. Stop one first.` };
    }
    if ((await countActiveProjectReminders(projectId, tx)) >= REMINDER_MAX_ACTIVE_PER_PROJECT) {
      return { error: `This project already has ${REMINDER_MAX_ACTIVE_PER_PROJECT} active loops. Stop one first.` };
    }
    return { row: await insertSessionReminder(input, tx) };
  });
}

export async function insertSessionReminder(input: Parameters<typeof insertRuntimeTriggerRow>[0], q: Db = db): Promise<RuntimeRow> {
  return insertRuntimeTriggerRow({ ...input, sessionId: input.spec.pinnedSessionId }, q);
}

/** The one writer of a `project_trigger_runtime` row. `sessionId` is set for a session reminder only. */
export async function insertRuntimeTriggerRow(input: {
  projectId: string;
  spec: GitTriggerSpec;
  createdBy: string;
  /** Null for a source that is not a schedule: nothing to claim. */
  firstFireAt: Date | null;
  now: Date;
  sessionId?: string | null;
}, q: Db = db): Promise<RuntimeRow> {
  const { spec } = input;
  const [row] = await q
    .insert(projectTriggerRuntime)
    .values({
      projectId: input.projectId,
      slug: spec.slug,
      sessionId: input.sessionId,
      ownerUserId: input.createdBy,
      // A loop is `cron`; a session-target trigger keeps its own source type.
      triggerType: spec.type,
      enabled: true,
      scheduleCron: spec.cron,
      scheduleRunAt: spec.runAt ? new Date(spec.runAt) : null,
      scheduleTimezone: spec.timezone,
      scheduleRevision: triggerScheduleRevision(spec),
      scheduleSpec: spec as unknown as Record<string, unknown>,
      nextFireAt: input.firstFireAt,
      updatedAt: input.now,
    })
    .returning();
  return row!;
}

/**
 * Turn a reminder on or off. On re-arms from now: a recurring reminder fires one period
 * (or the next cron slot) later; an unfired one-shot restarts its original delay
 * from creation to `at`. A one-shot reminder that fired stays done.
 */
export async function setSessionReminderEnabled(row: RuntimeRow, enabled: boolean, now: Date): Promise<RuntimeRow> {
  const spec = row.scheduleSpec as unknown as GitTriggerSpec;
  const nextFireAt = !enabled
    ? null
    : spec.runAt && row.lastScheduledFor
      ? null
      : spec.runAt && spec.reminder
        ? new Date(now.getTime() + Date.parse(spec.runAt) - Date.parse(spec.reminder.createdAt))
        : nextTriggerScheduleSlot(spec, now, { includePastOneOff: true });
  const [updated] = await db
    .update(projectTriggerRuntime)
    .set({ enabled, nextFireAt, updatedAt: now })
    .where(and(eq(projectTriggerRuntime.projectId, row.projectId), eq(projectTriggerRuntime.slug, row.slug)))
    .returning();
  return updated ?? row;
}

/** The two pause switches, as the exemption write read them under lock. */
export interface PauseSwitches {
  accountPaused: boolean;
  projectPaused: boolean;
}

/** Why an exemption was not set: the 409 codes, and the 403 a caller without the right for a switch gets. */
export type PauseExemptRefusalCode =
  | 'pause_exempt_not_paused'
  | 'pause_exempt_workspace_closed'
  | 'pause_exempt_row_inactive'
  | 'pause_exempt_forbidden';

export type PauseExemptWrite =
  | { ok: true; row: RuntimeRow; switches: PauseSwitches }
  | { ok: false; code: PauseExemptRefusalCode; message?: string };

/**
 * Let one runtime row fire while its project or account pauses every trigger
 * ("Run just this one"), or take that back. Pausing or resuming the row keeps
 * it; removing the row ends it, and so does the next time a pause is turned
 * on (`clearTriggerPauseExemptions`). The route checks who may (`http-trigger-scheduling.ts`).
 *
 * Setting it runs in one transaction that reads the project row and then the
 * account row `FOR SHARE`, the rows a pause (`setProjectTriggersPaused`,
 * `setAccountAutomationsPaused`) and a close (`closeWorkspace`) lock `FOR
 * UPDATE` before they clear exemptions. So a pause that commits first is seen
 * here, and one that commits later clears this exemption. Refused when no
 * switch is on (an exemption outlives no pause), when the workspace is closed,
 * when the row is disabled or auto-paused (it fires on no switch), and when
 * `refusal` names a switch the caller may not lift.
 */
export async function setTriggerPauseExempt(
  row: RuntimeRow,
  exempt: boolean,
  userId: string,
  now: Date,
  refusal: (switches: PauseSwitches) => string | null = () => null,
): Promise<PauseExemptWrite> {
  const byRow = and(eq(projectTriggerRuntime.projectId, row.projectId), eq(projectTriggerRuntime.slug, row.slug));
  if (!exempt) {
    const [updated] = await db
      .update(projectTriggerRuntime)
      .set({ pauseExemptAt: null, pauseExemptBy: null, updatedAt: now })
      .where(byRow)
      .returning();
    return { ok: true, row: updated ?? row, switches: { accountPaused: false, projectPaused: false } };
  }
  return withDbTransaction(async (): Promise<PauseExemptWrite> => {
    const [project] = await db
      .select({ accountId: projectsView.accountId, status: projectsView.status, metadata: projectsView.metadata })
      .from(projectsView)
      .where(eq(projectsView.projectId, row.projectId))
      .for('share');
    if (!project || project.status !== 'active') return { ok: false, code: 'pause_exempt_workspace_closed' };
    const [account] = await db
      .select({ pausedAt: accountsView.automationsPausedAt })
      .from(accountsView)
      .where(eq(accountsView.accountId, project.accountId))
      .for('share');
    const [closing] = await db
      .select({ id: accountDeletionRequests.id })
      .from(accountDeletionRequests)
      .where(and(eq(accountDeletionRequests.accountId, project.accountId), inArray(accountDeletionRequests.status, ['pending', 'processing'])))
      .limit(1);
    if (closing) return { ok: false, code: 'pause_exempt_workspace_closed' };
    const switches: PauseSwitches = {
      accountPaused: account?.pausedAt != null,
      projectPaused: isRecordValue(project.metadata) && project.metadata.triggers_paused === true,
    };
    if (!switches.accountPaused && !switches.projectPaused) return { ok: false, code: 'pause_exempt_not_paused' };
    const refused = refusal(switches);
    if (refused) return { ok: false, code: 'pause_exempt_forbidden', message: refused };
    const [updated] = await db
      .update(projectTriggerRuntime)
      .set({
        pauseExemptAt: sql`coalesce(${projectTriggerRuntime.pauseExemptAt}, ${now.toISOString()}::timestamptz)`,
        pauseExemptBy: sql`coalesce(${projectTriggerRuntime.pauseExemptBy}, ${userId}::uuid)`,
        updatedAt: now,
      })
      .where(and(byRow, eq(projectTriggerRuntime.enabled, true), isNull(projectTriggerRuntime.autoPausedAt)))
      .returning();
    if (!updated) return { ok: false, code: 'pause_exempt_row_inactive' };
    return { ok: true, row: updated, switches };
  });
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function deleteSessionReminder(projectId: string, id: string): Promise<void> {
  await db
    .delete(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, id), isReminderRow));
}

/**
 * Offboarding (KRTX-1722): pause every live reminder `userId` set in the
 * account's projects. Its fire would act as a person who no longer has access.
 * It is the same pause a fire applies when it finds the author gone
 * (`lib/trigger-fire.ts`), done at once instead of at the next fire. A
 * reminder the session's agent set has no author and keeps firing as the
 * agent. Returns the number of reminders paused.
 */
export async function disableRemindersAuthoredBy(accountId: string, userId: string, now: Date): Promise<number> {
  const paused = await db
    .update(projectTriggerRuntime)
    .set({ enabled: false, nextFireAt: null, updatedAt: now })
    .where(
      and(
        inArray(
          projectTriggerRuntime.projectId,
          db.select({ projectId: projectsView.projectId }).from(projectsView).where(eq(projectsView.accountId, accountId)),
        ),
        sql`${projectTriggerRuntime.scheduleSpec} -> 'reminder' ->> 'promptAuthorUserId' = ${userId}`,
        ...activeReminder,
      ),
    )
    .returning({ slug: projectTriggerRuntime.slug });
  return paused.length;
}

/** A fire found the reminder's session gone: switch the reminder off so it stops firing. */
export async function disableSessionReminder(projectId: string, id: string, now: Date): Promise<void> {
  await db
    .update(projectTriggerRuntime)
    .set({ enabled: false, nextFireAt: null, updatedAt: now })
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, id), isReminderRow));
}

/**
 * Move a reminder to another session of the same project (its session failed)
 * and re-arm it from now: the move also ends the pause a queued successor holds.
 */
export async function repinSessionReminder(projectId: string, id: string, sessionId: string, now: Date): Promise<void> {
  const [row] = await db
    .select({ spec: projectTriggerRuntime.scheduleSpec })
    .from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, id), isReminderRow))
    .limit(1);
  if (!row) return;
  const spec = { ...(row.spec as unknown as GitTriggerSpec), pinnedSessionId: sessionId };
  await db
    .update(projectTriggerRuntime)
    .set({
      sessionId,
      scheduleSpec: spec as unknown as Record<string, unknown>,
      enabled: true,
      nextFireAt: spec.runAt ? null : nextTriggerScheduleSlot(spec, now),
      updatedAt: now,
    })
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.slug, id), isReminderRow));
}

/**
 * The active reminders of `sessionIds` (enabled and able to fire), earliest next fire first, at most
 * {@link REMINDER_MAX_ACTIVE_PER_PROJECT} (a project's cap). One query on the project's key prefix.
 */
export async function listActiveRemindersOfSessions(projectId: string, sessionIds: readonly string[]): Promise<RuntimeRow[]> {
  if (sessionIds.length === 0) return [];
  return db
    .select()
    .from(projectTriggerRuntime)
    .where(and(eq(projectTriggerRuntime.projectId, projectId), inArray(projectTriggerRuntime.sessionId, [...new Set(sessionIds)]), ...activeReminder))
    .orderBy(sql`${projectTriggerRuntime.nextFireAt} asc nulls last`, asc(projectTriggerRuntime.slug))
    .limit(REMINDER_MAX_ACTIVE_PER_PROJECT);
}

/**
 * Switch off every active reminder of `sessionId` (a Bot task marked done or archived). Each keeps its
 * `next_fire_at`, and `updated_at` is the close time `now`, so a re-open turns back on exactly these
 * (`rearmSessionReminders`). A disabled row never fires. Returns how many.
 */
export async function disableActiveSessionReminders(projectId: string, sessionId: string, now: Date): Promise<number> {
  const rows = await db
    .update(projectTriggerRuntime)
    .set({ enabled: false, updatedAt: now })
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.sessionId, sessionId), ...activeReminder))
    .returning({ slug: projectTriggerRuntime.slug });
  return rows.length;
}

/**
 * Turn back on the reminders of `sessionId` that a close switched off (`disableActiveSessionReminders` at one
 * of `closedAt`) and that nothing changed since, with the next fire they had (a slot that passed meanwhile
 * fires once). Returns how many.
 */
export async function rearmSessionReminders(projectId: string, sessionId: string, closedAt: readonly Date[], now: Date): Promise<number> {
  if (closedAt.length === 0) return 0;
  const rows = await db
    .update(projectTriggerRuntime)
    .set({ enabled: true, updatedAt: now })
    .where(
      and(
        eq(projectTriggerRuntime.projectId, projectId),
        eq(projectTriggerRuntime.sessionId, sessionId),
        eq(projectTriggerRuntime.enabled, false),
        isNotNull(projectTriggerRuntime.nextFireAt),
        inArray(projectTriggerRuntime.updatedAt, [...closedAt]),
        isReminderRow,
      ),
    )
    .returning({ slug: projectTriggerRuntime.slug });
  return rows.length;
}

/**
 * Move every active reminder of `fromSessionId` to `toSessionId` (a Bot chat that rotated to a new
 * session). Each keeps its schedule, `enabled` and `next_fire_at`: the move never re-arms or fires
 * a reminder. Paused and done reminders stay with the old session. Returns how many moved.
 */
export async function moveActiveSessionReminders(
  projectId: string,
  fromSessionId: string,
  toSessionId: string,
  now: Date,
  q: Pick<typeof db, 'update'> = db,
): Promise<number> {
  if (fromSessionId === toSessionId) return 0;
  const rows = await q
    .update(projectTriggerRuntime)
    .set({
      sessionId: toSessionId,
      scheduleSpec: sql`jsonb_set(${projectTriggerRuntime.scheduleSpec}, '{pinnedSessionId}', to_jsonb(${toSessionId}::text))`,
      updatedAt: now,
    })
    .where(and(eq(projectTriggerRuntime.projectId, projectId), eq(projectTriggerRuntime.sessionId, fromSessionId), ...activeReminder))
    .returning({ slug: projectTriggerRuntime.slug });
  return rows.length;
}
