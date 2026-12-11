import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';

import * as deadline from '../projects/sandbox-deadline';
import * as apiKeys from '../repositories/api-keys';
import * as accountTokens from '../repositories/account-tokens';
import * as jwtVerify from '../shared/jwt-verify';
import * as previewOwnership from '../shared/preview-ownership';
import * as backend from './backend';
import type { PreviewWsData } from './ws-proxy';

// The computer's credential on the daemon's link path. A WebSocket upgrade to
// `/v1/p/<id>/8000/kortix/link` with `Authorization: Bearer kortix_tnl_…` and
// `X-Tunnel-Id` authenticates as that machine on exactly that path and port,
// and only for the private session of the machine's owner. Every other
// credential is refused there. Driven from the upgrade request to the socket.

const TUNNEL = '00000000-0000-4000-b000-000000000001';
const OTHER_TUNNEL = '00000000-0000-4000-b000-000000000002';
const MACHINE_TOKEN = 'kortix_tnl_machine-secret';
const OWNER = '00000000-0000-4000-a000-0000000000d1';
const STRANGER = '00000000-0000-4000-a000-0000000000d2';
const PERSON_JWT = 'person.jwt.token';
const SESSION_BOUND_PAT = 'kortix_pat_sessionbound';
const TICKET = 'T'.repeat(43);
const START = Date.parse('2026-12-05T12:00:00Z');

// ── Faked boundaries ──────────────────────────────────────────────────────────
interface Machine {
  tunnelId: string;
  ownerUserId: string | null;
  setupTokenHash: string | null;
  capabilities: unknown;
  machineInfo: unknown;
}
let machineRow: Machine | null;
let verifyCalls: Array<[string | null | undefined, string | null | undefined]> = [];
let sessionOwner: string | null;
let ownerComputers: string[];
const auditRows: Record<string, unknown>[] = [];

mock.module('../tunnel/machine-credential', () => ({
  verifyMachineCredential: async (tunnelId: string | null | undefined, token: string | null | undefined) => {
    verifyCalls.push([tunnelId, token]);
    return machineRow && tunnelId === machineRow.tunnelId && token === MACHINE_TOKEN
      ? { ok: true, machine: machineRow }
      : { ok: false, expired: false };
  },
}));
mock.module('../computer-link/store', () => ({
  loadLinkSession: async () => null,
  listOwnerComputers: async (_projectId: string, owner: string) =>
    ownerComputers.map((tunnelId) => ({ tunnelId, ownerUserId: owner })),
  loadLinkMachine: async (tunnelId: string) => (machineRow?.tunnelId === tunnelId ? machineRow : null),
}));
const realSurface = await import('../projects/surface');
mock.module('../projects/surface', () => ({
  ...realSurface,
  resolveSessionPersonalOwner: async () => sessionOwner,
  sessionSharedThroughSpace: async () => false,
}));
const realMembership = await import('../iam/membership-read');
mock.module('../iam/membership-read', () => ({
  ...realMembership,
  accountMemberRow: async (_accountId: string, userId: string) => [{ userId }],
}));
const realAudit = await import('../shared/audit');
mock.module('../shared/audit', () => ({
  ...realAudit,
  recordAuditEvent: async (event: Record<string, unknown>) => {
    auditRows.push(event);
  },
}));

const { preparePreviewWsUpgrade, previewWsHandlers } = await import('./ws-proxy');
const { recheckOpenPreviewWs } = await import('./ws-proxy');

type Extend = typeof deadline.extendSandboxDeadline;
let extend: ReturnType<typeof spyOn<typeof deadline, 'extendSandboxDeadline'>>;
let accessUser: string[] = [];
const originalWebSocket = globalThis.WebSocket;
let upstreams: FakeUpstream[] = [];
let openClients: Array<{ data: PreviewWsData; closed: Array<[number?, string?]> }> = [];
let sandboxCounter = 0;
let sandboxId = '';

class FakeUpstream {
  static OPEN = 1;
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
  onopen?: () => void;
  onmessage?: (ev: { data: unknown }) => void;
  onclose?: (ev: { code: number; reason?: string }) => void;
  onerror?: () => void;
  constructor(
    public url: string,
    public init: { headers: Record<string, string> },
  ) {
    upstreams.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  ping() {}
  open() {
    this.readyState = FakeUpstream.OPEN;
    this.onopen?.();
  }
}

beforeEach(() => {
  setSystemTime(new Date(START));
  sandboxCounter += 1;
  sandboxId = `ext-link-${sandboxCounter}`;
  upstreams = [];
  openClients = [];
  verifyCalls = [];
  accessUser = [];
  auditRows.length = 0;
  globalThis.WebSocket = FakeUpstream as unknown as typeof WebSocket;
  machineRow = {
    tunnelId: TUNNEL,
    ownerUserId: OWNER,
    setupTokenHash: 'scrypt:v1:hash-1',
    capabilities: ['filesystem', 'shell'],
    machineInfo: { platform: 'darwin' },
  };
  sessionOwner = OWNER;
  ownerComputers = [TUNNEL];

  extend = spyOn(deadline, 'extendSandboxDeadline').mockImplementation((async () => {}) as Extend);
  spyOn(jwtVerify, 'verifySupabaseJwt').mockImplementation((async (token: string) =>
    token === PERSON_JWT
      ? { ok: true, userId: OWNER, email: 'owner@example.test', payload: {} }
      : { ok: false, reason: 'invalid-signature' }) as never);
  spyOn(accountTokens, 'validateAccountToken').mockImplementation((async (token: string) =>
    token === SESSION_BOUND_PAT ? { isValid: true, userId: OWNER, sessionId: 'sess-1' } : { isValid: false }) as never);
  // A `kortix_tnl_` token is not an API key: the generic path refuses it.
  spyOn(apiKeys, 'validateSecretKey').mockImplementation((async () => ({ isValid: false })) as never);
  spyOn(previewOwnership, 'canAccessPreviewSandbox').mockImplementation(async (input: { userId?: string }) => {
    accessUser.push(input.userId ?? '');
    return input.userId === OWNER;
  });
  spyOn(previewOwnership, 'canAccessSandboxSession').mockImplementation(
    async (input: { userId: string }) => input.userId === OWNER,
  );
  spyOn(backend, 'loadSandbox').mockImplementation(async (id: string) => ({
    sandboxId: `uuid-${id}`,
    externalId: id,
    sessionId: 'sess-1',
    agentName: 'default',
    projectId: '00000000-0000-4000-a000-0000000000a1',
    accountId: '00000000-0000-4000-a000-0000000000c1',
    provider: 'platinum',
    status: 'active',
    baseUrl: 'https://provider.test',
    serviceKey: 'svc-key',
  }));
  spyOn(backend, 'routeSandboxIngress').mockImplementation((_record, request) => ({ effectivePort: request.port }));
  spyOn(backend, 'resolveSandboxIngress').mockImplementation((async () => ({ url: 'http://sandbox.test', headers: {} })) as never);
  spyOn(backend, 'buildSandboxUpstreamHeaders').mockImplementation((async (input: { userId: string }) => ({
    'X-Kortix-User-Context': `signed-for:${input.userId}`,
  })) as never);
});

afterEach(() => {
  for (const ws of openClients) previewWsHandlers.close(ws as never);
  globalThis.WebSocket = originalWebSocket;
  mock.restore();
  setSystemTime();
});

function upgrade(opts: {
  path?: string;
  port?: number;
  query?: string;
  headers?: Record<string, string>;
} = {}) {
  const { path = '/kortix/link', port = 8000, query = '' } = opts;
  const headers = opts.headers ?? {
    authorization: `Bearer ${MACHINE_TOKEN}`,
    'x-tunnel-id': TUNNEL,
    'x-kortix-daemon-ticket': TICKET,
  };
  const url = new URL(`http://api.test/v1/p/${sandboxId}/${port}${path}${query}`);
  return preparePreviewWsUpgrade(url, new Headers({ upgrade: 'websocket', ...headers }));
}

async function openLink() {
  const prepared = await upgrade();
  if (!prepared.ok) throw new Error(`refused: ${prepared.status} ${prepared.message}`);
  const closed: Array<[number?, string?]> = [];
  const ws = { data: prepared.data, send: () => {}, close: (code?: number, reason?: string) => closed.push([code, reason]) };
  openClients.push({ data: prepared.data, closed });
  previewWsHandlers.open(ws as never);
  const upstream = upstreams.at(-1)!;
  upstream.open();
  return { ws, upstream, closed, prepared };
}

describe('the computer credential opens the link', () => {
  test('the machine token on /kortix/link port 8000 reaches the daemon as its owner, ticket in a header, token never forwarded', async () => {
    const { upstream, prepared } = await openLink();
    expect(prepared.ok).toBe(true);
    expect(verifyCalls).toEqual([[TUNNEL, MACHINE_TOKEN]]);
    const target = new URL(upstream.url);
    expect(target.pathname).toBe('/kortix/link');
    // CASA ADA 2.1.1: the daemon's ticket rides a header on every leg, never the URL.
    expect(target.search).toBe('');
    expect(upstream.init.headers['X-Kortix-Daemon-Ticket']).toBe(TICKET);
    expect(upstream.init.headers['X-Kortix-User-Context']).toBe(`signed-for:${OWNER}`);
    expect(JSON.stringify(upstream.init.headers)).not.toContain(MACHINE_TOKEN);
    expect(upstream.url).not.toContain(MACHINE_TOKEN);
    expect(accessUser).toContain(OWNER);
  });

  test('one audit row for the accepted socket: the machine is the actor, the session is the resource, no token', async () => {
    await openLink();
    const rows = auditRows.filter((row) => row.action === 'computer.link.connect');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'success',
      actorType: 'system',
      actorUserId: null,
      authoritativeSource: 'tunnel_agent',
      resourceType: 'session',
      resourceId: 'sess-1',
      onBehalfOfUserId: OWNER,
      metadata: { tunnel_id: TUNNEL },
    });
    expect(JSON.stringify(rows)).not.toContain(MACHINE_TOKEN);
    expect(JSON.stringify(rows)).not.toContain(TICKET);
  });

  test('link traffic never extends the sandbox deadline', async () => {
    const { ws, upstream } = await openLink();
    expect((ws.data as PreviewWsData).onTerminalInput).toBeUndefined();
    previewWsHandlers.message(ws as never, Buffer.from([2, 0, 0, 0, 1]));
    previewWsHandlers.message(ws as never, 'ping');
    expect(upstream.sent).toHaveLength(2);
    expect(extend).not.toHaveBeenCalled();
  });
});

describe('the computer credential is refused everywhere else', () => {
  test('on another path of port 8000: 401, as an invalid token, and the verifier never runs', async () => {
    for (const path of ['/kortix/pty/kpty_1/connect', '/kortix/linkx', '/kortix/link/more', '/', '/kortix/chrome/bridge']) {
      expect(await upgrade({ path })).toEqual({ ok: false, status: 401, message: 'unauthorized' });
    }
    expect(verifyCalls).toHaveLength(0);
  });

  test('on /kortix/link of another port: 401', async () => {
    for (const port of [3000, 4096, 8080]) {
      expect(await upgrade({ port })).toEqual({ ok: false, status: 401, message: 'unauthorized' });
    }
  });

  test('an encoded or doubled spelling of the link path is the link path; a different path is not', async () => {
    expect((await upgrade({ path: '/kortix//link' })).ok).toBe(true);
    expect((await upgrade({ path: '/kortix/%6Cink' })).ok).toBe(true);
    expect(await upgrade({ path: '/kortix%2Flink' })).toMatchObject({ ok: false, status: 401 });
  });

  test('a wrong token, a missing or foreign tunnel id, or an unpaired machine: 401', async () => {
    expect(await upgrade({ headers: { authorization: 'Bearer kortix_tnl_wrong', 'x-tunnel-id': TUNNEL } })).toMatchObject({ status: 401 });
    expect(await upgrade({ headers: { authorization: `Bearer ${MACHINE_TOKEN}` } })).toMatchObject({ status: 401 });
    expect(await upgrade({ headers: { authorization: `Bearer ${MACHINE_TOKEN}`, 'x-tunnel-id': OTHER_TUNNEL } })).toMatchObject({ status: 401 });
    machineRow = null;
    expect(await upgrade()).toMatchObject({ status: 401 });
  });

  test('the machine token in ?token= is never a machine credential: 426, update the app', async () => {
    expect(await upgrade({ headers: {}, query: `?token=${MACHINE_TOKEN}` })).toMatchObject({
      ok: false,
      status: 426,
      code: 'client_update_required',
    });
    expect(verifyCalls).toHaveLength(0);
  });

  // A computer agent built before the ticket moved to a header (desktop, CLI).
  test("an old agent's ?ticket= is refused before the machine credential is read: 426", async () => {
    const refused = await upgrade({
      query: `?ticket=${TICKET}`,
      headers: { authorization: `Bearer ${MACHINE_TOKEN}`, 'x-tunnel-id': TUNNEL },
    });
    expect(refused).toMatchObject({ ok: false, status: 426, code: 'client_update_required' });
    expect(JSON.stringify(refused)).not.toContain(TICKET);
    expect(verifyCalls).toHaveLength(0);
  });
});

describe('the computer must be the private session owner\'s', () => {
  test('a shared or unattended session (no person): 403, audited as denied', async () => {
    sessionOwner = null;
    expect(await upgrade()).toMatchObject({ ok: false, status: 403 });
    expect(auditRows.filter((row) => row.action === 'computer.link.connect')).toEqual([
      expect.objectContaining({ outcome: 'denied', metadata: expect.objectContaining({ tunnel_id: TUNNEL, reason: 'not_owners_private_session' }) }),
    ]);
  });

  test("another person's private session: 403", async () => {
    sessionOwner = STRANGER;
    expect(await upgrade()).toMatchObject({ ok: false, status: 403 });
  });

  test('a machine paired by nobody (an old team machine): 403', async () => {
    machineRow!.ownerUserId = null;
    expect(await upgrade()).toMatchObject({ ok: false, status: 403 });
  });

  test('a machine without filesystem in its ceiling: 403', async () => {
    machineRow!.capabilities = ['shell'];
    expect(await upgrade()).toMatchObject({ ok: false, status: 403 });
  });

  test("a machine that is not the owner's active computer in this project (revoked account): 403", async () => {
    ownerComputers = [];
    expect(await upgrade()).toMatchObject({ ok: false, status: 403 });
  });

  test('an upstream that cannot be resolved: 502, as every other upgrade answers', async () => {
    spyOn(backend, 'resolveSandboxIngress').mockImplementation((async () => {
      throw new Error('provider down');
    }) as never);
    expect(await upgrade()).toEqual({ ok: false, status: 502, message: 'failed to resolve sandbox upstream' });
  });

  test('an owner who lost access to the sandbox: 403', async () => {
    spyOn(previewOwnership, 'canAccessPreviewSandbox').mockImplementation(async () => false);
    expect(await upgrade()).toMatchObject({ ok: false, status: 403 });
  });
});

describe('only a computer may link', () => {
  test('a person (JWT) on /kortix/link: 403', async () => {
    expect(await upgrade({ headers: { authorization: `Bearer ${PERSON_JWT}`, 'x-kortix-daemon-ticket': TICKET } })).toEqual({
      ok: false,
      status: 403,
      message: 'only a computer may link',
    });
  });

  test("the sandbox's own session token on /kortix/link: 403", async () => {
    expect(await upgrade({ headers: { authorization: `Bearer ${SESSION_BOUND_PAT}`, 'x-kortix-daemon-ticket': TICKET } })).toMatchObject({ ok: false, status: 403 });
  });

  test('a person on /kortix/link of an app port is an ordinary app path', async () => {
    const prepared = await upgrade({ port: 3000, headers: { authorization: `Bearer ${PERSON_JWT}` } });
    expect(prepared.ok).toBe(true);
  });
});

describe('the open link is re-checked', () => {
  test('a session shared after the link closes the socket at the next re-check', async () => {
    const { closed, upstream } = await openLink();
    await recheckOpenPreviewWs();
    expect(closed).toEqual([]);
    sessionOwner = null;
    await recheckOpenPreviewWs();
    expect(closed).toEqual([[4403, 'access revoked']]);
    expect(upstream.closed).toBe(true);
  });

  test('an unpaired machine or a rotated token closes the socket', async () => {
    const first = await openLink();
    machineRow = { ...machineRow!, setupTokenHash: 'scrypt:v1:rotated' };
    await recheckOpenPreviewWs();
    expect(first.closed).toEqual([[4403, 'access revoked']]);
  });

  test('a failed read closes the link (fail closed)', async () => {
    const { closed } = await openLink();
    ownerComputers = undefined as never;
    await recheckOpenPreviewWs();
    expect(closed).toEqual([[4403, 'access revoked']]);
  });
});
