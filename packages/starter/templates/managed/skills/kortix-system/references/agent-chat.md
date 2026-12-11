# An agent's chat with a person (flag `kortix_bot`)

An agent "In sidebar" (`primary: true`) has one chat with each person who talks
to it: a DM of every prompt the person sends and every message you post. The
work runs in sessions; the chat shows them as work cards.

## What reaches the person
- The chat session's last message of each turn is posted for you: keep your
  final answer last. It is skipped when empty, or when you already posted the
  same text since the person's message.
- A task session never posts by itself: its report comes back to the chat
  session. From it, post only what the person must see before that.

## `kortix board post "<text>"`
- Post before the turn ends: a question while you keep working, a file, the
  result of long work. Never progress ("still working"): the work card shows it.
- `--file <path>`: attach a file from this computer; repeat it (at most 10).
- `-` reads the text from stdin; text that starts with a dash goes after `--`.
- Markdown, at most 20,000 characters. `kortix chat send` is the same command.

## `kortix board history`
- The chat, oldest first: the newest 50 messages, from every session of it.
- `--search <text>`: only messages that contain it (any case).
- `--before <seq>`: the page before message `#<seq>` (the output prints the
  command). `--limit <n>`: 1 to 200.
- `--json`: `{ messages: [{ seq, author, text, files, source, created_at }], has_more }`.
- The work of an earlier session: `kortix sessions log <session_id> -n 50 --json`.

Outside a session, a person reads it with `kortix board history <agent>`; only
the agent's own sessions post.
