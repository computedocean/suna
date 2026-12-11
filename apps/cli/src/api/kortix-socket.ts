/**
 * Open a WebSocket to the Kortix API with an explicit User-Agent: the PTY and
 * the sandbox port proxy.
 *
 * Bun's WebSocket client does not send User-Agent by default, and Cloudflare
 * rejects that handshake before it reaches the Kortix API. This is a Bun
 * runtime workaround, not Kortix transport: the caller resolves the URL and
 * its credential. No credential goes in the URL (CASA ADA 2.1.1): a caller
 * that holds the token passes `bearer` and it travels as `Authorization:
 * Bearer` (the port proxy); the PTY offers the SDK's single-use ticket as
 * `protocols` (`getKortixPtyWebSocket`).
 */
export function openKortixWebSocket(url: string, opts: { bearer?: string; protocols?: string[] } = {}): WebSocket {
  const version = process.env.KORTIX_CLI_VERSION ?? 'dev';
  const BunWebSocket = WebSocket as unknown as new (
    url: string | URL,
    options?: Bun.WebSocketOptions,
  ) => WebSocket;
  return new BunWebSocket(url, {
    ...(opts.protocols?.length ? { protocols: opts.protocols } : {}),
    headers: {
      'User-Agent': `kortix-cli/${version}`,
      ...(opts.bearer ? { Authorization: `Bearer ${opts.bearer}` } : {}),
    },
  });
}
