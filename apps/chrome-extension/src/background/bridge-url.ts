// What the bridge socket dials: its URL and the subprotocols that carry its credentials.
import { send } from './auth';
import { wsUrl } from './state';
import { kortixWebSocketProtocols, WS_URL_CREDENTIAL_PARAMS } from './websocket-auth';

export interface BridgeDial {
  url: string;
  protocols: string[];
}

/**
 * A WebSocket cannot carry an Authorization header, and a credential in its URL
 * reaches proxy logs and history (CASA ADA 2.1.1). So the bearer goes to
 * `POST /v1/p/ws-ticket` in a header, and the socket offers the answer
 * (60 seconds, this sandbox and port, one socket) and kortixd's own bridge
 * ticket as subprotocols: `new WebSocket(dial.url, dial.protocols)`. The API
 * selects `kortix.v1` and refuses any credential in the URL with 426. Mint
 * once per dial.
 *
 * An attachment saved by an older build holds kortixd's ticket in the bridge
 * path (`?ticket=`): it moves into the subprotocol and out of the URL. A
 * refused mint, or an API without the ticket route, rejects: the token never
 * goes in the URL.
 */
export async function authorizedBridge(
  apiUrl: string,
  bridgePath: string,
  daemonTicket: string | undefined,
  token: string,
): Promise<BridgeDial> {
  const url = new URL(wsUrl(apiUrl, bridgePath));
  const target = url.pathname.match(/\/v1\/p\/([^/]+)\/(\d+)(?:\/|$)/);
  if (!target) return { url: url.toString(), protocols: [] };
  const daemon = daemonTicket || url.searchParams.get('ticket') || undefined;
  for (const name of WS_URL_CREDENTIAL_PARAMS) url.searchParams.delete(name);
  const res = await send(`${apiUrl.replace(/\/+$/, '')}/v1/p/ws-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sandbox_id: decodeURIComponent(target[1]!), port: Number(target[2]) }),
  });
  if (!res.ok) throw new Error(`The bridge ticket was refused (${res.status})`);
  const { ticket } = (await res.json()) as { ticket?: unknown };
  if (typeof ticket !== 'string' || !ticket) throw new Error('The bridge ticket was empty');
  return { url: url.toString(), protocols: kortixWebSocketProtocols({ wsTicket: ticket, daemonTicket: daemon }) };
}
