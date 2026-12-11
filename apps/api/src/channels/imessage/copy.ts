/**
 * Every text the iMessage line sends. Short, plain, no Markdown: a phone shows
 * it as written.
 */
export const IMESSAGE_COPY = {
  connected: (bot: string) =>
    `Connected. You're talking to ${bot}. Text "switch" to pick another agent, "stop" to disconnect.`,
  notConnected: "This number isn't connected. Open an agent's settings in Kortix to connect.",
  otherAccount: 'This number is connected to another Kortix account.',
  badCode: "That code didn't work. Make a new one in the agent's settings in Kortix.",
  pairBlocked: 'Too many wrong codes. Try again in an hour.',
  unavailable: 'iMessage is unavailable right now.',
  help: 'Text "switch" to pick another agent, "stop" to disconnect, "help" for this list.',
  stopped: "Disconnected. Open an agent's settings in Kortix to connect again.",
  switchList: (names: readonly string[]) =>
    ['Reply with a number:', ...names.map((name, i) => `${i + 1}. ${name}`)].join('\n'),
  switchNone: 'You have no other agent here.',
  switched: (bot: string) => `You're talking to ${bot} now.`,
  failed: (bot: string) => `${bot} could not take your message. Open the chat in Kortix.`,
  turnError: (bot: string) => `${bot} hit an error. Open the chat in Kortix.`,
  more: (url: string) => `The rest is in Kortix: ${url}`,
  attachmentDropped: ' [an attachment was too large or could not be read]',
} as const;
