/**
 * `kortix board post|history` — an agent's DM with one person (workspace flag
 * `kortix_bot`).
 *
 * The DM is stored apart from the sessions that do the work, Slack style: it
 * holds every prompt the person sends and every message the agent posts. The
 * platform posts the last message of each chat-session turn by itself; `post`
 * is for a message before that (a question while working, a file, the result
 * of long work) and for a task session, which never posts by itself.
 *
 * Wire contract: `BOT_MESSAGE_ROUTES` in packages/api-contract/src/bots.ts.
 * - Inside a session (KORTIX_SESSION_ID): `/workspaces/:id/sessions/:sid/chat-messages`
 *   (POST and GET), the session's own token, the box's own workspace.
 * - Outside a session: `GET /workspaces/:id/bots/:agent/messages`, the
 *   caller's own chat with that agent. A person writes in the chat itself, so
 *   `post` there exits 2.
 *
 * `kortix chat [<session-id>]` (the session REPL) stays in sessions-chat.ts:
 * index.ts routes only a first argument `post`, `send` or `history` here.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { clientFromAuth } from '../api/client.ts';
import { sandboxEnvValue } from '../api/sandbox-env.ts';
import {
  type CtxOpts,
  emitJson,
  fail,
  missing,
  ownSessionContext,
  query,
  resolveProjectAuth,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
  takeFlagValues,
} from '../command-helpers.ts';
import { enabledFeatureFlags, featureOffMessage, featureShown } from '../feature-flags.ts';
import { C, formatUtcInstant, help, status } from '../style.ts';
import { terminalName, terminalText } from '../terminal-text.ts';

const HELP = help`Usage: kortix board post|history [<agent>] [options]

An agent's chat with a person holds every prompt the person sends and every
message the agent posts; the work runs in the sessions it links to.

In the agent's chat session, the last message of each turn is posted for you.
Post earlier with kortix board post: a question while you work, a file, the
result of long work. A task session never posts by itself: post from it.

Subcommands:
  post "<text>"             Post a message to the person now. "-" reads the
                            text from stdin. kortix chat post and kortix chat send are the same.
  history                   Read the chat, oldest first: the newest messages,
                            or the ones before --before.

Options:
  <agent>                   history, outside a session: the agent's slug.
  --file <path>             post: attach a file from this computer. Repeat it
                            for more files (at most 10).
  --limit <n>               history: messages per page, 1 to 200 (default 50).
  --before <seq>            history: only messages before this one.
  --search <text>           history: only messages that contain this text.
  --workspace <id>          Workspace (default: the session's, or linked).
  --host <name>             Operate against a non-default Kortix host.
  --json                    Machine-readable output.
  -h, --help                Show this help.

Examples:
  kortix board post "The report is ready: 3 of 4 checks pass."
  kortix board post "Here is the deck." --file /workspace/out/deck.pdf
  kortix board post - < summary.md
  kortix board history --search invoice
  kortix board history ledger --limit 20
`;

/** The workspace flag every route here exists behind. */
const FLAG = 'kortix_bot';
/** `BOT_LIMITS.message_text_max` in packages/api-contract/src/bots.ts. */
const TEXT_MAX = 20_000;
/** `BOT_LIMITS.messages_page_max`. */
const PAGE_MAX = 200;
/** `PostChatMessageBodySchema.files` max. */
const FILES_MAX = 10;
/** `BotMessagesQuerySchema.q` max. */
const SEARCH_MAX = 200;

/** One stored message of the DM (`BotMessage` in the contract). */
export interface ChatMessage {
  message_id: string;
  chat_id: string;
  seq: number;
  author: 'person' | 'agent';
  user_id: string | null;
  session_id: string | null;
  run_id: string | null;
  task_id: string | null;
  text: string;
  files: Array<{ path: string; kind: string }>;
  source: 'person' | 'cli' | 'auto';
  created_at: string;
}

/** One page of the DM, oldest first (`BotMessagesResponse`). */
export interface ChatMessagesPage {
  messages: ChatMessage[];
  has_more: boolean;
}

/** Who reads the chat: the agent from its session, or a person outside one. */
export type ChatReader = { kind: 'session' } | { kind: 'person'; agent: string };

/**
 * The author of a message as its reader names it: in a session the agent is
 * "you"; outside one the person is "you" and the agent is its slug. Pure.
 */
export function authorLabel(message: Pick<ChatMessage, 'author'>, reader: ChatReader): string {
  if (reader.kind === 'session') return message.author === 'agent' ? 'you' : 'person';
  return message.author === 'person' ? 'you' : reader.agent;
}

/** The human rendering of one page, oldest first, with the command for the page before it. Pure. */
export function renderHistory(page: ChatMessagesPage, reader: ChatReader, opts: { search?: string; limit?: number } = {}): string {
  if (page.messages.length === 0) {
    return opts.search ? `  ${C.dim}No messages contain "${terminalName(opts.search)}".${C.reset}\n` : `  ${C.dim}No messages yet.${C.reset}\n`;
  }
  const out: string[] = [];
  for (const message of page.messages) {
    out.push(`${C.bold}#${message.seq}${C.reset}  ${authorLabel(message, reader)} ${C.dim}· ${formatUtcInstant(message.created_at)}${C.reset}`);
    for (const line of terminalText(message.text).split('\n')) out.push(`  ${line}`);
    for (const file of message.files) out.push(`  ${C.dim}file${C.reset}  ${terminalName(file.path)}`);
    out.push('');
  }
  if (page.has_more) {
    const words = ['kortix board history'];
    if (reader.kind === 'person') words.push(reader.agent);
    words.push(`--before ${page.messages[0].seq}`);
    if (opts.limit !== undefined) words.push(`--limit ${opts.limit}`);
    if (opts.search) words.push(`--search ${JSON.stringify(opts.search)}`);
    out.push(`${C.dim}Older messages: ${terminalName(words.join(' '))}${C.reset}`, '');
  }
  return out.join('\n');
}

/** A whole number from `min` to `max`, or null. */
function wholeNumber(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

/** The session this CLI runs in: KORTIX_SESSION_ID, else the session the sandbox token belongs to. */
async function ownSessionId(hostArg: string | undefined): Promise<{ sessionId: string; projectId?: string } | null> {
  const fromEnv = process.env.KORTIX_SESSION_ID?.trim();
  if (fromEnv) return { sessionId: fromEnv };
  // A shell started outside the session's own process tree has the token (the
  // sandbox env file) but not KORTIX_SESSION_ID. The token knows its session.
  if (hostArg || !sandboxEnvValue('KORTIX_TOKEN')) return null;
  const { auth } = resolveProjectAuth({ envPin: true });
  if (!auth?.token) return null;
  const me = await clientFromAuth(auth)
    .get<{ token_context?: { session_id?: string | null; project_id?: string | null } }>('/me')
    .catch(() => null);
  const sessionId = me?.token_context?.session_id?.trim();
  if (!sessionId) return null;
  return { sessionId, projectId: me?.token_context?.project_id ?? undefined };
}

export async function runChat(argv: string[]): Promise<number> {
  const verb = argv[0] ?? '';
  const rest = argv.slice(1);
  // After `--` every word is text, a leading dash too.
  const separator = rest.indexOf('--');
  const tail = separator < 0 ? [] : rest.splice(separator).slice(1);
  if (verb === '' || verb === '-h' || verb === '--help' || rest.some((arg) => arg === '-h' || arg === '--help')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (verb !== 'post' && verb !== 'send' && verb !== 'history') return fail(`Unknown subcommand ${verb}. Run kortix board --help.`);
  const isPost = verb === 'post' || verb === 'send';
  let flags: { files: string[]; limit?: string; before?: string; search?: string; project?: string; host?: string };
  let json = false;
  try {
    flags = {
      files: takeFlagValues(rest, ['--file']),
      limit: takeFlagValue(rest, ['--limit']),
      before: takeFlagValue(rest, ['--before']),
      search: takeFlagValue(rest, ['--search']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
    };
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  // An option is one dash-led word; "- first point" (a Markdown list) is text.
  const unknown = rest.find((arg) => /^-[^\s]+$/.test(arg));
  if (unknown) return fail(`Unknown option ${unknown}. Run \`kortix board ${verb === "send" ? "post" : verb} --help\`. Text that starts with a dash goes after --.`);
  rest.push(...tail);

  // Every input is checked before any request.
  let text = '';
  const files: Array<{ path: string }> = [];
  let limit: number | undefined;
  let before: number | undefined;
  let search: string | undefined;
  let agent: string | undefined;
  if (isPost) {
    if (flags.limit !== undefined || flags.before !== undefined || flags.search !== undefined) {
      return fail('--limit, --before and --search are for kortix board history.');
    }
    if (rest.length === 0) return missing('the text: kortix board post "<text>", or - to read it from stdin');
    // Outside a session, `post <agent> "<text>"` is a person, who writes in the chat itself (below).
    if (rest.length > 2 || (rest.length === 2 && process.env.KORTIX_SESSION_ID?.trim())) {
      return fail('Pass the text as one quoted argument: kortix board post "<text>".');
    }
    agent = rest.length === 2 ? rest[0] : undefined;
    const raw = rest[rest.length - 1];
    try {
      text = (raw === '-' ? readFileSync(0, 'utf-8') : raw).trim();
    } catch (err) {
      return fail(`stdin: ${(err as Error).message}`);
    }
    if (!text) return missing('the text: kortix board post "<text>"');
    if (text.length > TEXT_MAX) {
      return fail(`The text has ${text.length} characters; at most ${TEXT_MAX}. Put the rest in a file and attach it with --file.`);
    }
    if (flags.files.length > FILES_MAX) return fail(`At most ${FILES_MAX} --file per post; got ${flags.files.length}.`);
    for (const file of flags.files) {
      let path = resolve(file);
      let isFile = false;
      try {
        // The file a symlink names: the chat stores where the bytes are.
        path = realpathSync(path);
        isFile = statSync(path).isFile();
      } catch {
        return fail(`--file ${file}: no such file.`);
      }
      if (!isFile) return fail(`--file ${file}: not a file.`);
      files.push({ path });
    }
  } else {
    if (flags.files.length > 0) return fail('--file is for kortix board post.');
    if (rest.length > 1) return fail('Pass at most one agent: kortix board history [<agent>].');
    agent = rest[0];
    if (flags.limit !== undefined) {
      const value = wholeNumber(flags.limit, 1, PAGE_MAX);
      if (value === null) return fail(`--limit must be a whole number from 1 to ${PAGE_MAX}, not "${flags.limit}".`);
      limit = value;
    }
    if (flags.before !== undefined) {
      const value = wholeNumber(flags.before, 1, Number.MAX_SAFE_INTEGER);
      if (value === null) return fail(`--before must be a message number (#) from the history, not "${flags.before}".`);
      before = value;
    }
    if (flags.search !== undefined) {
      search = flags.search.trim();
      if (!search) return missing('the text to search for: --search <text>');
      if (search.length > SEARCH_MAX) return fail(`--search has ${search.length} characters; at most ${SEARCH_MAX}.`);
    }
  }

  // Who reads or writes: the session this CLI runs in, or a person naming an agent.
  const own = agent === undefined ? await ownSessionId(flags.host) : null;
  if (isPost && !own) {
    return fail(
      'Only an agent posts, from its chat session or a task session (KORTIX_SESSION_ID). To write to an agent, prompt its chat session: kortix chat <session-id> -p "<text>".',
    );
  }
  if (!own && agent === undefined) {
    return fail('Outside a session, name the agent: kortix board history <agent>.');
  }

  // The session lives in the box's own workspace and answers to the box's token, whatever checkout this runs in.
  const ctxOpts: CtxOpts = !own
    ? { projectArg: flags.project, hostArg: flags.host }
    : own.projectId
      ? { projectArg: flags.project ?? own.projectId, hostArg: flags.host, envPin: !flags.project && !flags.host }
      : ownSessionContext(own.sessionId, { projectArg: flags.project, hostArg: flags.host });
  // A workspace whose flags are known and lack kortix_bot has no agent chats.
  // Unknown flags leave the answer to the API.
  const flagArgs = [...(ctxOpts.projectArg ? ['--workspace', ctxOpts.projectArg] : []), ...(flags.host ? ['--host', flags.host] : [])];
  const enabled = await enabledFeatureFlags(flagArgs);
  if (enabled !== null && !featureShown(FLAG, enabled)) {
    process.stderr.write(`${status.err(featureOffMessage(`\`kortix board ${verb === "send" ? "post" : verb}\``, FLAG, enabled))}\n`);
    return 1;
  }

  const ctx = await resolveProjectContext(ctxOpts);
  if (!ctx) return 1;
  const { client, projectId } = ctx;
  const base = `/workspaces/${encodeURIComponent(projectId)}`;
  try {
    if (isPost && own) {
      // The id is minted here, so a retried post (a lost answer) returns the same message.
      const body = { text, message_id: randomUUID(), ...(files.length > 0 ? { files } : {}) };
      const answer = await client.post<{ message: ChatMessage }>(`${base}/sessions/${encodeURIComponent(own.sessionId)}/chat-messages`, body);
      if (json) emitJson(answer);
      else {
        const attached = files.length === 0 ? '' : ` with ${files.length} file${files.length === 1 ? '' : 's'}`;
        process.stdout.write(`${status.ok(`Posted to the chat${attached} (#${answer.message.seq}).`)}\n`);
      }
      return 0;
    }
    const params = query({ before, limit, q: search });
    const path = own
      ? `${base}/sessions/${encodeURIComponent(own.sessionId)}/chat-messages${params}`
      : `${base}/bots/${encodeURIComponent(agent!)}/messages${params}`;
    const page = await client.get<ChatMessagesPage>(path);
    if (json) emitJson(page);
    else process.stdout.write(renderHistory(page, own ? { kind: 'session' } : { kind: 'person', agent: agent! }, { search, limit }));
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
