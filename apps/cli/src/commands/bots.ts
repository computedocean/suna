/**
 * `kortix bots tasks` — your tasks with your agents (workspace flag `kortix_bot`).
 * The CLI says "agent": an agent in the sidebar is what the code calls a Bot.
 * `--agent` is the flag's name; `--bot` stays accepted for scripts.
 *
 * A task is one unit of Bot work: a person adds it, the Bot starts it at once
 * in its own session, and the person marks it done or archives it. The Bot
 * Tasks API is the authority (`/v1/workspaces/:id/bot-tasks`, wire contract
 * `packages/api-contract/src/bots.ts`); the status shown is derived by the API
 * on every read. Inside a Bot chat session, `ls` lists that chat's tasks only.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { BotTask, BotTaskListResponse, BotTaskStatus } from '@kortix/sdk';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, missing, query, resolveProjectContext, surfaceApiError, takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import { C, formatUtcInstant, help, pad, status } from '../style.ts';
import { terminalName } from '../terminal-text.ts';

const HELP = help`Usage: kortix bots tasks <subcommand> [options]

A task is one unit of work for an agent. Adding one starts it at once in its own
session; the agent plans the steps, works them and reports back. You close it:
mark it done, or archive it. A reply to a done task opens it again.

Subcommands:
  ls                            List your open tasks (newest change first).
  add "<title>" --agent <slug>  Add a task. The agent starts it at once.
  done <task_id>                Mark a task done. Its reminders stop.
  archive <task_id>             Archive a task. Its reminders stop.

Options:
  --agent <slug>                ls: only this agent's tasks. add: the agent (required).
  --view open|scheduled|done    ls: which tasks (default open). scheduled adds the
                                reminders of your agent chats; done is the last 30 days.
  --brief <file|->              add: the full brief, from a file or stdin (-).
  --workspace <id>              Workspace (default: linked or $KORTIX_PROJECT_ID).
  --host <name>                 Operate against a non-default Kortix host.
  --json                        Machine-readable output.
  -h, --help                    Show this help.

Examples:
  kortix bots tasks add "Draft the weekly update" --agent ledger
  kortix bots tasks add "Plan the offsite" --agent ledger --brief brief.md
  kortix bots tasks ls --view scheduled
  kortix bots tasks done 3f9a1c2e-7b04-4c1e-9a2d-0d5e6f7a8b9c
`;

const VIEWS = new Set(['open', 'scheduled', 'done']);
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_MAX = 200;
const BRIEF_MAX = 8_000;

/** The status as a person reads it. */
const STATUS_TEXT: Record<BotTaskStatus, string> = {
  suggested: 'Suggested',
  needs_you: 'Needs you',
  working: 'Working',
  scheduled: 'Scheduled',
  failed: 'Failed',
  ready_for_review: 'Ready for review',
  done: 'Done',
  archived: 'Archived',
};

/** One line of a task's status: "Scheduled · 2026-12-11 16:04 UTC", "Working · Install the repo". Pure. */
export function taskStatusLine(task: Pick<BotTask, 'status' | 'next_at' | 'current_step' | 'summary'>): string {
  const label = STATUS_TEXT[task.status] ?? task.status;
  if (task.status === 'scheduled' && task.next_at) return `${label} · ${formatUtcInstant(task.next_at)}`;
  // The step and the report are agent text: printed safe (terminal-text.ts).
  if (task.status === 'working') return `${label} · ${task.current_step ? terminalName(task.current_step) : 'Planning the steps…'}`;
  if (task.status === 'ready_for_review' && task.summary) return `${label} · ${terminalName(task.summary)}`;
  return label;
}

/** The `--brief` text: a file, or stdin for `-`. Trimmed; null when none was given. */
function readBrief(source: string | undefined, readStdin: () => string = () => readFileSync(0, 'utf-8')): string | null {
  if (source === undefined) return null;
  return (source === '-' ? readStdin() : readFileSync(source, 'utf-8')).trim();
}

function writeTask(task: BotTask, heading: string): void {
  process.stdout.write(`\n${status.ok(`${heading} ${C.bold}${terminalName(task.title)}${C.reset}`)}\n`);
  process.stdout.write(`  ${C.dim}task    ${C.reset}${task.task_id}\n`);
  process.stdout.write(`  ${C.dim}agent   ${C.reset}${task.bot_id}\n`);
  process.stdout.write(`  ${C.dim}status  ${C.reset}${taskStatusLine(task)}\n`);
  if (task.session_id) process.stdout.write(`  ${C.dim}session ${C.reset}${task.session_id}\n`);
  process.stdout.write('\n');
}

function writeList(list: BotTaskListResponse, view: string): void {
  const { tasks, counts } = list;
  process.stdout.write(
    `\n  ${C.dim}Needs you ${counts.needs_you} · Ready for review ${counts.ready} · Working ${counts.working} · Scheduled ${counts.scheduled}${C.reset}\n`,
  );
  if (tasks.length === 0) {
    process.stdout.write(`  ${C.dim}No ${view === 'open' ? 'open' : view} tasks.${C.reset}\n\n`);
    return;
  }
  const botW = Math.max(...tasks.map((task) => task.bot_id.length), 5);
  process.stdout.write(`\n  ${C.dim}${pad('TASK', 36)}  ${pad('AGENT', botW)}  ${pad('TITLE', 40)}  STATUS${C.reset}\n`);
  for (const task of tasks) {
    const title = terminalName(task.title.replace(/\s+/g, ' '));
    process.stdout.write(`  ${pad(task.task_id, 36)}  ${pad(task.bot_id, botW)}  ${pad(title.length > 40 ? `${title.slice(0, 39)}…` : title, 40)}  ${taskStatusLine(task)}\n`);
  }
  process.stdout.write('\n');
}

export async function runBots(argv: string[]): Promise<number> {
  const helped = splitHelp(argv, HELP);
  if (helped !== null) return helped;
  const rest = [...argv];
  let flags: { bot?: string; view?: string; brief?: string; project?: string; host?: string };
  let json = false;
  try {
    flags = {
      bot: takeFlagValue(rest, ['--agent', '--bot']),
      view: takeFlagValue(rest, ['--view']),
      brief: takeFlagValue(rest, ['--brief']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
    };
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }

  const noun = rest.shift();
  if (noun !== 'tasks') return fail(`Unknown subcommand "${noun ?? ''}". Run \`kortix bots --help\`.`);
  const sub = rest.shift();
  if (!['ls', 'list', 'add', 'done', 'archive'].includes(sub ?? '')) {
    return fail(`Unknown subcommand "tasks ${sub ?? ''}". Run \`kortix bots tasks --help\`.`);
  }
  const view = flags.view ?? 'open';
  if (!VIEWS.has(view)) return fail(`--view must be open, scheduled or done, not "${view}".`);

  // Every input is checked before any request.
  let addBody: { task_id: string; title: string; brief?: string } | null = null;
  let taskId = '';
  if (sub === 'add') {
    const title = rest.join(' ').replace(/\s+/g, ' ').trim();
    if (!title) return missing('the task title, e.g. kortix bots tasks add "Draft the weekly update" --agent ledger');
    if (title.length > TITLE_MAX) return fail(`The title has ${title.length} characters; at most ${TITLE_MAX}. Put the rest in --brief.`);
    if (!flags.bot) return missing('--agent <slug>: the agent that does the task');
    let brief: string | null;
    try {
      brief = readBrief(flags.brief);
    } catch (err) {
      return fail(`--brief: ${(err as Error).message}`);
    }
    if (brief && brief.length > BRIEF_MAX) return fail(`The brief has ${brief.length} characters; at most ${BRIEF_MAX}.`);
    // The id is minted here, so a retried add (a lost answer) returns the same task.
    addBody = { task_id: randomUUID(), title, ...(brief ? { brief } : {}) };
  } else if (sub === 'done' || sub === 'archive') {
    taskId = rest[0] ?? '';
    if (!taskId) return missing(`a task id: kortix bots tasks ${sub} <task_id>`);
    if (!TASK_ID.test(taskId)) return fail(`"${taskId}" is not a task id. \`kortix bots tasks ls\` lists them.`);
  }

  const ctx = await resolveProjectContext({ projectArg: flags.project, hostArg: flags.host });
  if (!ctx) return 1;
  const { client, projectId } = ctx;
  const base = `/workspaces/${encodeURIComponent(projectId)}`;
  try {
    if (sub === 'ls' || sub === 'list') {
      const list = await client.get<BotTaskListResponse>(`${base}/bot-tasks${query({ bot: flags.bot, view })}`);
      if (json) emitJson(list);
      else writeList(list, view);
      return 0;
    }
    if (sub === 'add') {
      const task = await client.post<BotTask>(`${base}/bots/${encodeURIComponent(flags.bot!)}/tasks`, addBody);
      if (json) emitJson(task);
      else writeTask(task, 'Task added:');
      return 0;
    }
    const task = await client.patch<BotTask>(`${base}/bot-tasks/${encodeURIComponent(taskId)}`, { state: sub === 'done' ? 'done' : 'archived' });
    if (json) emitJson(task);
    else writeTask(task, sub === 'done' ? 'Marked as done:' : 'Archived:');
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
