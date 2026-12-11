import { describe, expect, test } from 'bun:test';
import { COMPUTER_LINK_TICKET_HEADER } from '../computer-link';
import {
  KORTIX_DAEMON_TICKET_HEADER,
  KORTIX_WS_PROTOCOL,
  kortixWebSocketProtocols,
  parseKortixWebSocketProtocols,
  webSocketUrlCredentialParams,
} from '../websocket-auth';

const TICKET = 'eyJraW5kIjoicHJpbmNpcGFsIn0.Zm9vYmFyLV9iYXo';

describe('WebSocket credentials in Sec-WebSocket-Protocol', () => {
  test('a browser offers the selected protocol first, then each ticket', () => {
    expect(kortixWebSocketProtocols({ wsTicket: TICKET, daemonTicket: 'abc-_123' })).toEqual([
      KORTIX_WS_PROTOCOL,
      `kortix.ws-ticket.${TICKET}`,
      'kortix.daemon-ticket.abc-_123',
    ]);
    expect(kortixWebSocketProtocols({})).toEqual([KORTIX_WS_PROTOCOL]);
  });

  test('a ticket that is not a subprotocol token is refused before it is sent', () => {
    expect(() => kortixWebSocketProtocols({ wsTicket: 'a b' })).toThrow();
    expect(() => kortixWebSocketProtocols({ wsTicket: 'a/b=' })).toThrow();
  });

  test('the header round-trips through the parser', () => {
    const header = kortixWebSocketProtocols({ wsTicket: TICKET, daemonTicket: 'abc' }).join(', ');
    expect(parseKortixWebSocketProtocols(header)).toEqual({ offered: true, wsTicket: TICKET, daemonTicket: 'abc' });
  });

  test('no header, foreign protocols and empty tickets carry nothing', () => {
    expect(parseKortixWebSocketProtocols(null)).toEqual({ offered: false, wsTicket: null, daemonTicket: null });
    expect(parseKortixWebSocketProtocols('graphql-ws, kortix.ws-ticket.')).toEqual({ offered: false, wsTicket: null, daemonTicket: null });
  });

  test('the first ticket of a kind wins', () => {
    expect(parseKortixWebSocketProtocols('kortix.ws-ticket.a,kortix.ws-ticket.b').wsTicket).toBe('a');
  });

  test('every credential name a URL once carried is found, values never returned', () => {
    const search = new URLSearchParams('token=x&ws_ticket=y&ticket=z&cursor=0&v=2');
    expect(webSocketUrlCredentialParams(search)).toEqual(['token', 'ws_ticket', 'ticket']);
    expect(webSocketUrlCredentialParams(new URLSearchParams('cursor=0'))).toEqual([]);
  });

  test('the computer agent names the same daemon-ticket header', () => {
    expect(COMPUTER_LINK_TICKET_HEADER).toBe(KORTIX_DAEMON_TICKET_HEADER);
  });
});
