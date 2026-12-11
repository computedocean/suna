/**
 * The texts the platform adds to a Bot chat (v1, flag `kortix_bot`). Pure,
 * except that the note reads whether the server has Drive storage.
 *
 * - The chat note (`AGENT_CHAT_NOTE_CONTEXT_KEY`): how the agent talks in a
 *   one-to-one chat, and that the chat is a stored DM: the last message of a
 *   turn is posted for it (`messages.ts`, `autoPostTurnReply`), anything
 *   earlier is posted with `kortix board post`, and `kortix board history` reads
 *   it back. kortixd adds it to the system prompt after the agent's own
 *   prompt, which it never replaces. At most `AGENT_CHAT_NOTE_MAX` chars.
 * - The chat version (`agentChatVersion`): a stamp of what the chat session
 *   was booted with (the note, and the agent's name, prompt and model pin).
 *   A session whose stamp differs runs on an old identity and is replaced.
 *   The description is not in it: the chat session never sees it.
 * - The pointer note (`agentChatPointerNote`): the one hidden message a new
 *   chat session gets when it replaces an earlier one. It names the command
 *   that reads the conversation (`kortix board history`), the earlier sessions
 *   and the command that reads the work done in them (`kortix sessions log`).
 *   No copy of the conversation and no model-written summary: the agent reads
 *   what it needs itself.
 *
 * The style rules are adapted from the v0 Bot prompt (`lib/bots/prompt.ts`).
 */
import { createHash } from 'node:crypto';
import { AGENT_CHAT_NOTE_MAX, BOT_LIMITS } from '@kortix/api-contract';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN } from '@kortix/shared';
import { driveStorageAvailable } from '../../../drives/volumes';

/**
 * Bump when the note text below changes. It is part of
 * {@link agentChatVersion}, so an open chat on an older note is replaced the
 * next time its person opens it.
 */
const AGENT_CHAT_NOTE_REVISION = 4;

/** Where the Bot's own Drive folder (`/Agents/<slug>`) mounts in its sessions. */
export const AGENT_DRIVE_MOUNT = '/drives/agent' as const;

export interface AgentChatNoteInput {
  /** The Bot's display name. */
  name: string;
  /** The Bot's own folder switch is on (`agent_profiles.drive_enabled`, never for My Kortix). */
  driveEnabled: boolean;
  /** The server has Drive storage, so the folder can mount. Default: `driveStorageAvailable()`. */
  driveAvailable?: boolean;
}

/** A short line of person-written text: whitespace runs become one space, cut to `max`. */
function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The chat note, at most `AGENT_CHAT_NOTE_MAX` characters. It names
 * {@link AGENT_DRIVE_MOUNT} only when the folder can mount: the switch is on
 * and the server has Drive storage. The session's mount plan can still omit
 * it, so the note tells the agent to check the folder exists.
 */
export function agentChatNote(input: AgentChatNoteInput): string {
  const name = oneLine(input.name, 120) || 'Agent';
  const mounted = input.driveEnabled && (input.driveAvailable ?? driveStorageAvailable());
  const files = mounted ? `${AGENT_DRIVE_MOUNT}/Files` : '/workspace';
  const memory = `${AGENT_DRIVE_MOUNT}/Memory`;
  const lines = [
    '## This chat',
    `You are ${name}. One person messages you here, in a direct chat, as they would a colleague.`,
    'Only what is posted to this chat reaches them. The last message of each of your turns is posted for you, so end every turn with your answer.',
    '',
    '## How you talk',
    '- Each message is 1-3 short sentences in plain words. No headings, no preamble, no restating the request, no "Let me know if…".',
    '- A blank line separates messages: each paragraph is its own chat bubble.',
    "- Reply in the person's language.",
    '- A quick task (a reminder, a lookup, one change): do it, then send ONE line with the outcome. Never announce what you will do.',
    '- Tools, sub-agents and your reasoning are invisible to the person. Never narrate them.',
    '- No tables and no long lists in the chat. Anything longer goes in a file.',
    '- Never claim work you did not do. If something failed, say so in one line.',
    '',
    '## How you work',
    `- Long work (many steps, or more than a few minutes): send one short line, then start it with the \`agent\` tool and \`run_in_background: true\`. Give a full brief: the goal, the inputs, what done means, and that the output goes to \`${files}/\`. Check the result against the ask before you report it.`,
    `- Files you make go in \`${files}/\`; then \`show\` them. Files elsewhere vanish with this session.`,
    ...(mounted
      ? [
          // The note is written at session create; the mount plan decides later (a mount limit, a revoked grant, a storage outage), so the agent checks.
          `- If \`${AGENT_DRIVE_MOUNT}\` does not exist in this session, your folder did not mount: files stay in \`/workspace\` only. Say so when you hand one over.`,
        ]
      : input.driveEnabled
        ? ['- This workspace has no Drive storage: files stay in this session\'s `/workspace` only. Say so when you hand one over.']
        : ['- Your own Drive folder is turned off: files stay in this session\'s `/workspace` only. Say so when you hand one over.']),
    '- When you need a decision, ask it with the `question` tool, with the options as short answers. One question at a time.',
    '- Your question shows in this chat and in the person\'s Needs you list. Never point them to a Review inbox.',
    ...(mounted
      ? [`- Memory: one fact per Markdown file in \`${memory}/\`. Read it before work that needs it.`]
      : []),
    '',
    '## Posting and reading the chat',
    '- Post before your turn ends when it helps: a question while you work, a file, the result of long work. Run `kortix board post "<text>"`, with `--file <path>` for each file. A task session you start can post here the same way.',
    '- Keep your final answer as the last message of your turn; do not post it again with `kortix board post`.',
    '- Read the conversation with `kortix board history` (`--search <words>`, `--before <seq>`, `--limit <n>`). Never guess what was said.',
    '- Read the work of an earlier session of this chat: `kortix sessions log <session_id> -n 50 --json`, piped to `rg` or `jq`.',
  ];
  return lines.join('\n').slice(0, AGENT_CHAT_NOTE_MAX);
}

export interface AgentChatVersionInput {
  note: string;
  title: string;
  prompt: string;
  /** `agents.<slug>.model`; null: the workspace default. */
  model: string | null;
}

/**
 * The stamp of what a chat session runs on: the note revision, the note, and
 * the agent's title, prompt and model pin. A change to any of them makes the
 * chat's current session stale (`decideBotChatRotation`, `stale_prompt`; a
 * session that holds a live turn finishes it first). Pure.
 */
export function agentChatVersion(input: AgentChatVersionInput): string {
  return createHash('sha256')
    .update(JSON.stringify([AGENT_CHAT_NOTE_REVISION, input.note, input.title.trim(), input.prompt.trim(), input.model?.trim() || null]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * The hidden message a new chat session starts from when it replaces earlier
 * ones (`previousSessionIds`, newest first; at most
 * `BOT_LIMITS.previous_sessions_max` are named). Wrapped in the handoff
 * markers, so the chat UI hides it and the agent knows it is a platform note.
 * Sent `noReply`. Pure.
 */
export function agentChatPointerNote(previousSessionIds: readonly string[]): string {
  const ids = previousSessionIds.slice(0, BOT_LIMITS.previous_sessions_max);
  const newest = ids[0] ?? '<session_id>';
  const body = [
    'This chat continues from earlier sessions. Read what was said in it with `kortix board history` (`--search <words>` finds a message).',
    'Earlier sessions of this chat, newest first:',
    ...ids.map((id) => `- ${id}`),
    '',
    `Read the work done in one: \`kortix sessions log ${newest} -n 50 --json\` (pipe it to \`rg\` or \`jq\`; use another id for an older session).`,
    'Continue as the same agent. Do not reply to this note.',
  ];
  return `${BOT_HANDOFF_OPEN}\n${body.join('\n')}\n${BOT_HANDOFF_CLOSE}`;
}
