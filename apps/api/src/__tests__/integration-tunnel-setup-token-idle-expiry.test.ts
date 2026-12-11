/**
 * A connected computer's setup token (`kortix_tnl_`) stops working 90 days
 * after its last use (real PostgreSQL, fake clock). The boundary is the relay
 * WebSocket the computer agent holds: the handshake, and the signed heartbeat
 * of the open socket. A computer that stays online never expires.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { signMessage } from 'agent-tunnel';
import { tunnelConnections } from '@kortix/db';
import { eq, inArray } from 'drizzle-orm';
import { generateTunnelToken, hashSecretKey } from '../shared/crypto';
import { db } from '../shared/db';
import { wsHandlers } from '../tunnel';
import { tunnelRelay } from '../tunnel/core/relay';
import { verifyMachineCredential } from '../tunnel/machine-credential';
import { registerTunnelRelayPersistence } from '../tunnel/relay-persistence';
import { createTunnelSelfRouter } from '../tunnel/routes/connections';

const DAY = 86_400_000;
const T0 = Date.now();
const tunnels: string[] = [];

interface FakeSocket {
  readyState: number;
  sent: string[];
  closes: Array<{ code?: number; reason?: string }>;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

function fakeSocket(): FakeSocket {
  return {
    readyState: WebSocket.OPEN,
    sent: [],
    closes: [],
    send(data) {
      this.sent.push(data);
    },
    close(code, reason) {
      this.closes.push({ code, reason });
    },
  };
}

async function pairedComputer(lastUsedAt: number) {
  const tunnelId = crypto.randomUUID();
  const token = generateTunnelToken();
  await db.insert(tunnelConnections).values({
    tunnelId,
    accountId: crypto.randomUUID(),
    ownerUserId: crypto.randomUUID(),
    name: `idle-expiry-${tunnelId}`,
    capabilities: ['filesystem'],
    setupTokenHash: hashSecretKey(token),
    setupTokenLastUsedAt: new Date(lastUsedAt),
  });
  tunnels.push(tunnelId);
  return { tunnelId, token };
}

async function lastUsedAt(tunnelId: string): Promise<number> {
  const [row] = await db
    .select({ at: tunnelConnections.setupTokenLastUsedAt })
    .from(tunnelConnections)
    .where(eq(tunnelConnections.tunnelId, tunnelId));
  return row!.at.getTime();
}

/** The use is recorded after the handshake answers; wait for the row (bounded). */
async function waitForLastUse(tunnelId: string, at: number): Promise<number> {
  for (let i = 0; i < 100; i += 1) {
    if ((await lastUsedAt(tunnelId)) === at) return at;
    await Bun.sleep(20);
  }
  return lastUsedAt(tunnelId);
}

async function handshake(tunnelId: string, token: string): Promise<FakeSocket> {
  const ws = fakeSocket();
  const socket = ws as unknown as Parameters<typeof wsHandlers.onOpen>[1];
  wsHandlers.onOpen(tunnelId, socket);
  await wsHandlers.onMessage(tunnelId, socket, JSON.stringify({ type: 'auth', token, capabilities: ['filesystem'] }));
  return ws;
}

beforeAll(() => {
  registerTunnelRelayPersistence();
});

afterEach(() => {
  setSystemTime();
  for (const tunnelId of tunnels) tunnelRelay.disconnectAgent(tunnelId);
});

afterAll(async () => {
  setSystemTime();
  if (tunnels.length > 0) await db.delete(tunnelConnections).where(inArray(tunnelConnections.tunnelId, tunnels));
});

describe('a connected computer expires 90 days after the last use of its setup token', () => {
  test('used 89 days ago: the handshake succeeds and records the use; a heartbeat of the open socket records the next one', async () => {
    const { tunnelId, token } = await pairedComputer(T0);

    setSystemTime(new Date(T0 + 89 * DAY));
    const ws = await handshake(tunnelId, token);
    expect(ws.closes).toEqual([]);
    const ok = JSON.parse(ws.sent[0]!) as { type: string; signingKey: string };
    expect(ok.type).toBe('auth_ok');
    expect(await waitForLastUse(tunnelId, T0 + 89 * DAY)).toBe(T0 + 89 * DAY);

    // The socket stays open: its signed heartbeat is a use (at most once per 15 min).
    setSystemTime(new Date(T0 + 89 * DAY + 60 * 60_000));
    const pong = { jsonrpc: '2.0', method: 'tunnel.pong', params: { capabilities: ['filesystem'], machineInfo: {} } };
    const signed = { ...pong, _sig: signMessage(ok.signingKey, JSON.stringify(pong), 1), _nonce: 1 };
    await wsHandlers.onMessage(tunnelId, ws as never, JSON.stringify(signed));
    expect(await waitForLastUse(tunnelId, T0 + 89 * DAY + 60 * 60_000)).toBe(T0 + 89 * DAY + 60 * 60_000);
    expect(tunnelRelay.isConnected(tunnelId)).toBe(true);
  });

  test('used 91 days ago: the handshake closes 4001 "credential expired" and records no use', async () => {
    const { tunnelId, token } = await pairedComputer(T0);

    setSystemTime(new Date(T0 + 91 * DAY));
    const ws = await handshake(tunnelId, token);
    expect(ws.closes).toEqual([{ code: 4001, reason: 'credential expired' }]);
    expect(ws.sent).toEqual([]);
    expect(tunnelRelay.isConnected(tunnelId)).toBe(false);
    expect(await lastUsedAt(tunnelId)).toBe(T0);
  });

  test('a wrong token on an expired computer learns nothing: 4001 "authentication failed"', async () => {
    const { tunnelId } = await pairedComputer(T0);

    setSystemTime(new Date(T0 + 91 * DAY));
    const ws = await handshake(tunnelId, generateTunnelToken());
    expect(ws.closes).toEqual([{ code: 4001, reason: 'authentication failed' }]);
  });

  test('the computer link credential check applies the same rule', async () => {
    const { tunnelId, token } = await pairedComputer(T0);

    setSystemTime(new Date(T0 + 89 * DAY));
    const fresh = await verifyMachineCredential(tunnelId, token);
    expect(fresh.ok).toBe(true);
    expect(await waitForLastUse(tunnelId, T0 + 89 * DAY)).toBe(T0 + 89 * DAY);

    setSystemTime(new Date(T0 + 89 * DAY + 91 * DAY));
    expect(await verifyMachineCredential(tunnelId, token)).toEqual({ ok: false, expired: true });
  });

  test('an expired token cannot unpair the computer either: DELETE /v1/tunnel/self answers 401 credential_expired', async () => {
    const { tunnelId, token } = await pairedComputer(T0);
    const unpair = () =>
      createTunnelSelfRouter().request('/', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}`, 'x-tunnel-id': tunnelId },
      });

    setSystemTime(new Date(T0 + 91 * DAY));
    const refused = await unpair();
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'This computer was not used for 90 days; connect it again', code: 'credential_expired' });
    expect(await lastUsedAt(tunnelId)).toBe(T0);

    setSystemTime(new Date(T0 + 89 * DAY));
    expect((await unpair()).status).toBe(200);
    const [row] = await db.select().from(tunnelConnections).where(eq(tunnelConnections.tunnelId, tunnelId));
    expect(row).toBeUndefined();
  });
});
