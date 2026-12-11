import type { BotTask, BotTaskStatus } from '@kortix/sdk';

/**
 * The pure rules of the Tasks page (flag `kortix_bot`): which group a task
 * sits in, the order of the groups and of their rows, the pager, the
 * keyboard map, the URL state and the "Remind me" presets. No React, no I/O:
 * `task-model.test.ts` reads them directly.
 */

/** The longest task title the API takes (`BOT_TASK_LIMITS.title_chars` in the API contract). */
export const TASK_TITLE_MAX = 200;

/** The tones of `STATUS_TEXT` (`@kortix/ui/status`). */
export type TaskTone = 'success' | 'warning' | 'destructive' | 'info' | 'neutral';

/** A list group, in the order the page draws them: what waits on the person first, resting work last. */
export type TaskGroupId = 'needs_you' | 'failed' | 'ready' | 'working' | 'scheduled' | 'done';

export const TASK_GROUP_ORDER: readonly TaskGroupId[] = ['needs_you', 'failed', 'ready', 'working', 'scheduled', 'done'];

/** The tone of a status: its glyph and its status word. Color only means state. */
export function statusTone(status: BotTaskStatus): TaskTone {
  switch (status) {
    case 'needs_you':
      return 'warning';
    case 'ready_for_review':
      return 'success';
    case 'working':
      return 'info';
    case 'failed':
      return 'destructive';
    default:
      return 'neutral';
  }
}

/** The group a task belongs to. A reminder row (`kind: 'reminder'`) is always Scheduled. */
export function groupOf(task: Pick<BotTask, 'kind' | 'status'>): TaskGroupId {
  if (task.kind === 'reminder') return 'scheduled';
  switch (task.status) {
    case 'needs_you':
      return 'needs_you';
    case 'failed':
      return 'failed';
    case 'ready_for_review':
      return 'ready';
    case 'working':
      return 'working';
    case 'scheduled':
      return 'scheduled';
    default:
      return 'done';
  }
}

const time = (iso: string | null | undefined): number => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? 0 : ms;
};

/**
 * A group's own order. Scheduled: the next fire first. Working: the newest
 * first, so a task just added sits at the top where the field put it. Done:
 * the latest close first. Every other group: the latest change first. Ties
 * break on `task_id`, so the order never flickers between two reads.
 */
export function compareInGroup(group: TaskGroupId, a: BotTask, b: BotTask): number {
  let diff = 0;
  if (group === 'scheduled') diff = (time(a.next_at) || Infinity) - (time(b.next_at) || Infinity);
  else if (group === 'working') diff = time(b.created_at) - time(a.created_at);
  else if (group === 'done') diff = time(b.done_at ?? b.archived_at ?? b.updated_at) - time(a.done_at ?? a.archived_at ?? a.updated_at);
  else diff = time(b.updated_at) - time(a.updated_at);
  if (Number.isNaN(diff) || diff === 0) return a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0;
  return diff;
}

export interface TaskGroup {
  id: TaskGroupId;
  tasks: BotTask[];
}

/**
 * The groups of one list, in `TASK_GROUP_ORDER`, each sorted. An empty group
 * is not returned. A task that appears twice (the open and the done read
 * overlap for a moment after Mark as done) is kept once, from its latest
 * `updated_at`.
 */
export function groupTasks(tasks: readonly BotTask[]): TaskGroup[] {
  const byId = new Map<string, BotTask>();
  for (const task of tasks) {
    const seen = byId.get(task.task_id);
    if (!seen || time(task.updated_at) >= time(seen.updated_at)) byId.set(task.task_id, task);
  }
  const buckets = new Map<TaskGroupId, BotTask[]>();
  for (const task of byId.values()) {
    const id = groupOf(task);
    const list = buckets.get(id);
    if (list) list.push(task);
    else buckets.set(id, [task]);
  }
  return TASK_GROUP_ORDER.flatMap((id) => {
    const list = buckets.get(id);
    return list && list.length > 0 ? [{ id, tasks: [...list].sort((a, b) => compareInGroup(id, a, b)) }] : [];
  });
}

/** The Scheduled tab: the scheduled tasks and the chat reminders, the next fire first. */
export function scheduledTasks(tasks: readonly BotTask[]): BotTask[] {
  return groupTasks(tasks.filter((task) => groupOf(task) === 'scheduled')).flatMap((group) => group.tasks);
}

/**
 * The rows on screen, top to bottom: every group's rows, without the groups
 * the person folded. The pager and j/k walk this list.
 */
export function visibleTasks(groups: readonly TaskGroup[], folded: ReadonlySet<TaskGroupId>): BotTask[] {
  return groups.flatMap((group) => (folded.has(group.id) ? [] : group.tasks));
}

/** The pager of the detail header: "N of M", and the ids before and after. `index` is 1-based; 0 when the task is not in the list. */
export function pagerOf(
  ids: readonly string[],
  taskId: string | null | undefined,
): { index: number; total: number; prev: string | null; next: string | null } {
  const at = taskId ? ids.indexOf(taskId) : -1;
  if (at < 0) return { index: 0, total: ids.length, prev: null, next: null };
  return { index: at + 1, total: ids.length, prev: ids[at - 1] ?? null, next: ids[at + 1] ?? null };
}

/**
 * The task to select after `taskId` leaves the list (Mark as done, Archive):
 * the one below it, else the one above, else none. `ids` is the list before it left.
 */
export function nextAfterRemoval(ids: readonly string[], taskId: string): string | null {
  const at = ids.indexOf(taskId);
  if (at < 0) return ids[0] ?? null;
  return ids[at + 1] ?? ids[at - 1] ?? null;
}

/**
 * The task j/k (↓/↑) moves to from `current`: the row below or above, held at
 * the ends. With no current row both keys go to the first row. `current` is
 * the selected task in the split layout and the focused row in the stack
 * layout (it has no selection while the list shows). Null: an empty list.
 */
export function stepTask(ids: readonly string[], current: string | null | undefined, action: 'next' | 'prev'): string | null {
  const at = current ? ids.indexOf(current) : -1;
  if (at < 0) return ids[0] ?? null;
  return ids[action === 'next' ? Math.min(ids.length - 1, at + 1) : Math.max(0, at - 1)] ?? null;
}

/** The rows the pager and j/k walk: the tasks on screen, without the chat reminder rows (they open no task). */
export function walkableIds(tasks: readonly Pick<BotTask, 'kind' | 'task_id'>[]): string[] {
  return tasks.filter((task) => task.kind === 'task').map((task) => task.task_id);
}

/** A tab of the list pane. `all`: the open tasks and the folded Done group. */
export type TasksTab = 'all' | 'scheduled';

export interface TasksUrlState {
  /** The selected task, or null. */
  taskId: string | null;
  tab: TasksTab;
  /** `?view=done`: the Done group opens. */
  doneOpen: boolean;
  /** `?bot=<slug>`: one Bot's tasks. */
  botId: string | null;
}

/** Read `?task`, `?view` and `?bot`. Anything unknown reads as the default. */
export function readTasksUrl(params: { get(name: string): string | null }): TasksUrlState {
  const view = params.get('view');
  const task = params.get('task')?.trim() || null;
  const bot = params.get('bot')?.trim() || null;
  return { taskId: task, tab: view === 'scheduled' ? 'scheduled' : 'all', doneOpen: view === 'done', botId: bot };
}

/**
 * The URL of a state: `base` plus `?task`, `?view` and `?bot`, defaults
 * left out, in a fixed order so equal states give equal URLs. Other query
 * parameters already on `base` (`?pane=tasks` on a Bot page) are kept.
 */
export function tasksUrl(base: string, state: Partial<TasksUrlState>): string {
  const [path, query = ''] = base.split('?');
  const params = new URLSearchParams(query);
  for (const key of ['task', 'view', 'bot']) params.delete(key);
  if (state.taskId) params.set('task', state.taskId);
  if (state.tab === 'scheduled') params.set('view', 'scheduled');
  else if (state.doneOpen) params.set('view', 'done');
  if (state.botId) params.set('bot', state.botId);
  const out = params.toString();
  return out ? `${path}?${out}` : path!;
}

/** The modifier key's label: ⌘ on Apple platforms, Ctrl elsewhere (`taskKeyAction` takes either). */
export const MOD_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

/** What a key press does on the Tasks page. */
export type TaskKeyAction = 'focus-add' | 'next' | 'prev' | 'open' | 'done' | 'back';

export interface TaskKey {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  /** The key went to a text field, an editor or a select: only Esc and ⌘⏎ act there. */
  editable?: boolean;
  /** An IME composition is in progress: nothing acts. */
  composing?: boolean;
}

/**
 * The keyboard map: `c` focuses the add field, j/k or ↓/↑ move the
 * selection, ⏎ opens the selected task, ⌘⏎ (Ctrl+⏎) marks it as done, Esc
 * goes back (closes the detail in the stack layout). Typing in a field
 * never moves the list. Null: the page does nothing with the key.
 */
export function taskKeyAction(event: TaskKey): TaskKeyAction | null {
  if (event.composing) return null;
  const mod = !!(event.metaKey || event.ctrlKey);
  if (event.key === 'Enter' && mod && !event.altKey && !event.shiftKey) return event.editable ? null : 'done';
  if (event.key === 'Escape') return event.editable ? null : 'back';
  if (event.editable || mod || event.altKey) return null;
  switch (event.key) {
    case 'c':
      return event.shiftKey ? null : 'focus-add';
    case 'j':
    case 'ArrowDown':
      return 'next';
    case 'k':
    case 'ArrowUp':
      return 'prev';
    case 'Enter':
      return 'open';
    default:
      return null;
  }
}

/**
 * The time slot of a row, in the locale's narrow units: "now", "9m", "3h",
 * "2d", "5w" in English ("jetzt", "9min", "3h", "2d", "5W" in German). Pure;
 * `now` in ms. A future time (a clock skew) reads as "now".
 */
export function shortAge(iso: string | null | undefined, now: number, locale = 'en'): string {
  const at = time(iso);
  if (!at) return '';
  const unit = (value: number, name: 'minute' | 'hour' | 'day' | 'week') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(value);
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' }).format(0, 'second');
  if (minutes < 60) return unit(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return unit(hours, 'hour');
  const days = Math.floor(hours / 24);
  if (days < 7) return unit(days, 'day');
  return unit(Math.floor(days / 7), 'week');
}

/** The time a row shows: a scheduled row its next fire is on line 2, so the slot shows the last change like every row. */
export function rowTime(task: Pick<BotTask, 'updated_at' | 'created_at'>): string {
  return task.updated_at || task.created_at;
}

/** A "Remind me" preset of the detail ⋯ menu. */
export interface RemindPreset {
  id: 'hour' | 'later' | 'tomorrow';
  /** When it fires. */
  at: Date;
}

/** "Later today" fires at this local hour, and is hidden from this hour minus two. */
const LATER_TODAY_HOUR = 19;
const TOMORROW_HOUR = 9;

/**
 * The presets at `now`, in local time: In 1 hour; Later today at 7:00 PM
 * (hidden from 5:00 PM on, when it is less than two hours away); Tomorrow at
 * 9:00 AM. Each carries its absolute time, which the menu shows on the right.
 */
export function remindPresets(now: Date): RemindPreset[] {
  const hour = new Date(now.getTime() + 60 * 60_000);
  const later = new Date(now);
  later.setHours(LATER_TODAY_HOUR, 0, 0, 0);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(TOMORROW_HOUR, 0, 0, 0);
  const presets: RemindPreset[] = [{ id: 'hour', at: hour }];
  if (now.getHours() < LATER_TODAY_HOUR - 2) presets.push({ id: 'later', at: later });
  presets.push({ id: 'tomorrow', at: tomorrow });
  return presets;
}

/** A quick-add title: the text trimmed, whitespace runs folded to one space, at most `max` characters. Empty: nothing to add. */
export function quickAddTitle(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** The parts of a conversation item the task thread reads. */
type ThreadItem = { kind: string; key: string; text?: string };

/**
 * The task's thread under its result. The first person message is the
 * task's own brief, and the first turn ends in the report the result bubble
 * shows: the thread starts at the first person message after the Bot spoke
 * (the first reply).
 * `showReport`: false when the thread's own last Bot message already says
 * the report, so it is not drawn twice. `pending`: the reply bubbles the
 * transcript does not hold yet (matched by message id).
 */
export function taskThread<T extends ThreadItem, B extends { message_id: string }>(
  items: readonly T[],
  report: string | null | undefined,
  bubbles: readonly B[] = [],
): { replies: T[]; showReport: boolean; pending: B[] } {
  // The first person message after the Bot has said anything: the brief (when the log shows it) comes before the first turn.
  const firstSaid = items.findIndex((item) => item.kind !== 'person');
  const start = firstSaid < 0 ? -1 : items.findIndex((item, index) => index > firstSaid && item.kind === 'person');
  const replies = start < 0 ? [] : items.slice(start);
  const said = (report ?? '').trim();
  const lastBot = [...replies].reverse().find((item) => item.kind === 'bot');
  const showReport = !!said && !(lastBot?.text && lastBot.text.trim() === said);
  const held = new Set(items.filter((item) => item.kind === 'person').map((item) => item.key));
  return { replies, showReport, pending: bubbles.filter((bubble) => !held.has(bubble.message_id)) };
}
