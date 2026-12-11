/**
 * Follow one Ask from the artifact page through the chat's transcript: the message the page sent
 * carries a marker line, and the turn that answers it ends when the session is idle and the last
 * answer after the marker is complete. Framework-free; reads the `useSession` messages.
 */

/** The last line of an Ask's message: finds that message in the transcript. */
export const askMarker = (id: number | string) => `kortix-ask:${id}`;

interface LooseMessage {
  info?: { role?: string; time?: { completed?: number }; error?: unknown } | null;
  parts?: readonly unknown[] | null;
}

interface LoosePart {
  type?: string;
  text?: string;
  synthetic?: boolean;
}

/** The words a person reads: text parts, not reasoning, tools or system notices. */
function wordsOf(message: LooseMessage): string {
  return (message.parts ?? [])
    .map((p) => (p ?? {}) as LoosePart)
    .filter((p) => p.type === 'text' && !p.synthetic && typeof p.text === 'string')
    .map((p) => p.text!.trim())
    .filter(Boolean)
    .join('\n\n');
}

export interface TurnOutcome {
  /** The message with the marker is in the transcript. */
  sent: boolean;
  /** The turn that answers it ended. */
  done: boolean;
  /** The last answer's words after the marker (before the next person message), or null. */
  reply: string | null;
}

/**
 * `sawBusy`: the session was busy after the message was sent. Idle after busy with no answer is
 * a turn stopped before it answered. An answer with `info.error` (failed, aborted) ends the turn
 * with no reply.
 */
export function turnOutcome(
  messages: readonly unknown[],
  marker: string,
  busy: boolean,
  sawBusy = false,
): TurnOutcome {
  const list = messages as readonly LooseMessage[];
  let at = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m?.info?.role === 'user' && wordsOf(m).includes(marker)) {
      at = i;
      break;
    }
  }
  if (at < 0) return { sent: false, done: false, reply: null };
  let reply: string | null = null;
  let last: LooseMessage | null = null;
  for (let i = at + 1; i < list.length; i++) {
    const m = list[i];
    const role = m?.info?.role;
    if (role === 'user') break;
    if (role !== 'assistant') continue;
    last = m;
    const words = wordsOf(m);
    if (words) reply = words;
  }
  if (busy) return { sent: true, done: false, reply };
  if (!last) return { sent: true, done: sawBusy, reply: null };
  if (last.info?.error) return { sent: true, done: true, reply: null };
  return { sent: true, done: typeof last.info?.time?.completed === 'number', reply };
}

/** A reply as plain text for a comment thread: no markdown emphasis, code marks, headings or link targets. */
export function plainReply(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
    .trim();
}
