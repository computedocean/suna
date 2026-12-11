import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from 'bun:test';

import { logger } from '../lib/logger';
import * as deadline from '../projects/sandbox-deadline';
import * as accountTokens from '../repositories/account-tokens';
import * as apiKeys from '../repositories/api-keys';
import * as jwtVerify from '../shared/jwt-verify';
import * as previewOwnership from '../shared/preview-ownership';
import * as backend from './backend';
import { preparePreviewWsUpgrade, previewWsHandlers, type PreviewWsData } from './ws-proxy';

// A person who types in a session terminal keeps the sandbox: each input frame
// the proxy carries client → sandbox extends `deadline_at`, as preview use
// does. Driven from the upgrade URL and its token to the frames on the socket.

const PERSON_JWT = 'person.jwt.token';
const SESSION_BOUND_PAT = 'kortix_pat_sessionbound';
const LAPTOP_PAT = 'kortix_pat_laptop';
const SANDBOX_KEY = 'kortix_sb_ownkey';
const START = Date.parse('2026-01-01T00:00:00Z');
const PREVIEW_GRANT_MS = 30 * 60_000;

type Extend = typeof deadline.extendSandboxDeadline;
let extend: ReturnType<typeof spyOn<typeof deadline, 'extendSandboxDeadline'>>;
let warn: ReturnType<typeof spyOn<typeof logger, 'warn'>>;
const originalWebSocket = globalThis.WebSocket;
let upstreamSockets: FakeUpstream[] = [];
let openClients: Array<{ data: PreviewWsData }> = [];
// The extension is throttled per sandbox in module state that outlives a test.
let sandboxCounter = 0;
let sandboxId = '';

class FakeUpstream {
  static OPEN = 1;
  readyState = 0;
  sent: unknown[] = [];
  onopen?: () => void;
  onmessage?: (ev: { data: unknown }) => void;
  onclose?: (ev: { code: number; reason?: string }) => void;
  onerror?: () => void;
  constructor() {
    upstreamSockets.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {}
  ping() {}
  /** The upstream handshake completes. */
  open() {
    this.readyState = FakeUpstream.OPEN;
    this.onopen?.();
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

beforeEach(() => {
  setSystemTime(new Date(START));
  sandboxCounter += 1;
  sandboxId = `ext-terminal-${sandboxCounter}`;
  upstreamSockets = [];
  openClients = [];
  globalThis.WebSocket = FakeUpstream as unknown as typeof WebSocket;

  extend = spyOn(deadline, 'extendSandboxDeadline').mockImplementation((async () => {}) as Extend);
  warn = spyOn(logger, 'warn').mockImplementation(() => {});

  spyOn(jwtVerify, 'verifySupabaseJwt').mockImplementation((async (token: string) =>
    token === PERSON_JWT
      ? { ok: true, userId: 'user-1', email: 'user-1@example.test', payload: {} }
      : { ok: false, reason: 'invalid-signature' }) as never);
  spyOn(accountTokens, 'validateAccountToken').mockImplementation((async (token: string) => ({
    isValid: true,
    userId: 'user-1',
    sessionId: token === SESSION_BOUND_PAT ? 'sess-1' : null,
  })) as never);
  spyOn(apiKeys, 'validateSecretKey').mockImplementation((async () => ({
    isValid: true,
    accountId: 'acct-1',
    type: 'sandbox',
  })) as never);
  spyOn(previewOwnership, 'canAccessPreviewSandbox').mockImplementation(async () => true);
  spyOn(previewOwnership, 'canAccessSandboxSession').mockImplementation(async () => true);

  spyOn(backend, 'loadSandbox').mockImplementation(async (id: string) => ({
    sandboxId: `uuid-${id}`,
    externalId: id,
    sessionId: 'sess-1',
    agentName: 'default',
    projectId: 'proj-1',
    accountId: 'acct-1',
    provider: 'platinum',
    status: 'active',
    baseUrl: 'https://provider.test',
    serviceKey: 'svc-key',
  }));
  spyOn(backend, 'routeSandboxIngress').mockImplementation((_record, request) => ({ effectivePort: request.port }));
  spyOn(backend, 'resolveSandboxIngress').mockImplementation((async () => ({
    url: 'http://sandbox.test',
    headers: {},
  })) as never);
  spyOn(backend, 'buildSandboxUpstreamHeaders').mockImplementation(async () => ({}));
});

afterEach(() => {
  // Each open pair holds a keepalive and an access re-check timer.
  for (const ws of openClients) previewWsHandlers.close(ws as never);
  globalThis.WebSocket = originalWebSocket;
  mock.restore();
  setSystemTime();
});

/** Upgrade one socket through the path form and open both legs. */
async function openSocket(opts: { token?: string; port?: number; path?: string; openUpstream?: boolean } = {}) {
  const { token = PERSON_JWT, port = 8000, path = '/kortix/pty/kpty_1/connect', openUpstream = true } = opts;
  const prepared = await preparePreviewWsUpgrade(
    new URL(`http://api.test/v1/p/${sandboxId}/${port}${path}?v=2`),
    new Headers({ Authorization: `Bearer ${token}` }),
  );
  if (!prepared.ok) throw new Error(`upgrade refused: ${prepared.status} ${prepared.message}`);
  const toClient: unknown[] = [];
  const ws = { data: prepared.data, send: (data: unknown) => toClient.push(data), close: () => {} };
  openClients.push(ws);
  previewWsHandlers.open(ws as never);
  const upstream = upstreamSockets.at(-1)!;
  if (openUpstream) upstream.open();
  return { ws, upstream, toClient, type: (frame: string | Buffer) => previewWsHandlers.message(ws as never, frame) };
}

describe('terminal input extends the sandbox deadline', () => {
  test('a typed frame reaches the sandbox and extends by the preview grant', async () => {
    const socket = await openSocket();
    socket.type('ls -la\r');
    expect(socket.upstream.sent).toEqual(['ls -la\r']);
    expect(extend.mock.calls).toEqual([[{ externalId: sandboxId }, PREVIEW_GRANT_MS]]);
    expect(deadline.previewGrantMs()).toBe(PREVIEW_GRANT_MS);
  });

  test('a binary frame is input; the path without an id is a terminal too', async () => {
    const socket = await openSocket({ path: '/kortix/pty/connect' });
    const keys = Buffer.from('q');
    socket.type(keys);
    expect(socket.upstream.sent).toEqual([keys]);
    expect(extend).toHaveBeenCalledTimes(1);
  });

  test('one extension per sandbox per minute, across all its terminal sockets', async () => {
    const first = await openSocket();
    const second = await openSocket();
    first.type('a');
    second.type('b');
    first.type(Buffer.from('c'));
    expect(extend).toHaveBeenCalledTimes(1);

    setSystemTime(new Date(START + 59_999));
    second.type('d');
    expect(extend).toHaveBeenCalledTimes(1);

    setSystemTime(new Date(START + 60_000));
    second.type('e');
    expect(extend).toHaveBeenCalledTimes(2);
    // Throttled frames are still delivered.
    expect(first.upstream.sent).toEqual(['a', Buffer.from('c')]);
    expect(second.upstream.sent).toEqual(['b', 'd', 'e']);
  });

  test('protocol v2 control messages are forwarded and extend nothing', async () => {
    const socket = await openSocket();
    const control = ['{"t":"ack","offset":5}', '{"t":"ping","n":1}', '{"t":"resize","cols":80,"rows":24}'];
    for (const frame of control) socket.type(frame);
    expect(socket.upstream.sent).toEqual(control);
    expect(extend).not.toHaveBeenCalled();

    // The window is still free: the next keystroke extends.
    socket.type(Buffer.from('x'));
    expect(extend).toHaveBeenCalledTimes(1);
  });

  test('terminal output extends nothing', async () => {
    const socket = await openSocket();
    for (let i = 0; i < 50; i += 1) socket.upstream.onmessage?.({ data: `log line ${i}\r\n` });
    socket.upstream.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
    expect(socket.toClient).toHaveLength(51);
    expect(extend).not.toHaveBeenCalled();
  });

  test('a frame typed before the upstream opens extends at once and is delivered on open', async () => {
    const socket = await openSocket({ openUpstream: false });
    socket.type('early');
    expect(socket.upstream.sent).toEqual([]);
    expect(extend).toHaveBeenCalledTimes(1);
    socket.upstream.open();
    expect(socket.upstream.sent).toEqual(['early']);
  });
});

describe('only a person extends', () => {
  test('a CLI token that is not bound to a session extends', async () => {
    const socket = await openSocket({ token: LAPTOP_PAT });
    socket.type('ls\r');
    expect(extend).toHaveBeenCalledTimes(1);
  });

  test('the session-bound token of the sandbox extends nothing', async () => {
    const socket = await openSocket({ token: SESSION_BOUND_PAT });
    socket.type('ls\r');
    socket.type(Buffer.from('ls\r'));
    expect(socket.upstream.sent).toHaveLength(2);
    expect(extend).not.toHaveBeenCalled();
  });

  test('the sandbox key extends nothing', async () => {
    const socket = await openSocket({ token: SANDBOX_KEY });
    socket.type('ls\r');
    expect(socket.upstream.sent).toEqual(['ls\r']);
    expect(extend).not.toHaveBeenCalled();
  });

  test('a socket that is not a terminal extends nothing', async () => {
    const hmr = await openSocket({ port: 3000, path: '/_next/webpack-hmr' });
    hmr.type('{"event":"ping"}');
    const pathPrefix = await openSocket({ path: '/kortix/pty/kpty_1' });
    pathPrefix.type('ls\r');
    expect(hmr.upstream.sent).toHaveLength(1);
    expect(pathPrefix.upstream.sent).toHaveLength(1);
    expect(extend).not.toHaveBeenCalled();
  });
});

describe('the extension is fire-and-forget', () => {
  test('a deadline write that never returns does not hold the frame', async () => {
    extend.mockImplementation((() => new Promise<void>(() => {})) as Extend);
    const socket = await openSocket();
    socket.type('a');
    socket.type('b');
    expect(socket.upstream.sent).toEqual(['a', 'b']);
  });

  test('a failed deadline write is logged once at warn and never reaches the socket', async () => {
    extend.mockImplementation((async () => {
      throw new Error('db unavailable');
    }) as Extend);
    const socket = await openSocket();
    expect(() => socket.type('a')).not.toThrow();
    socket.type('b');
    await flush();
    expect(socket.upstream.sent).toEqual(['a', 'b']);
    expect(warn.mock.calls).toEqual([
      ['[deadline] terminal-input extend failed', { sandboxId, error: 'db unavailable' }],
    ]);
  });
});
