import { describe, expect, mock, test } from 'bun:test';

mock.module('../http/auth', () => ({
  authenticatedFetch: async () => new Response('[]'),
  getAuthToken: async () => 'test-token',
}));

const mints: unknown[][] = [];
mock.module('../http/api-client', () => ({
  backendApi: {
    post: async (...args: unknown[]) => {
      mints.push(args);
      return { success: true, data: { ticket: `ticket-${mints.length}` } };
    },
  },
}));

import { classifyPtyClose, getKortixPtyWebSocket, getKortixPtyWebSocketUrl, sanitizePtyChunk } from './pty';

const BASE = 'https://api.example.com/v1/p/sbx_1/8000';

describe('getKortixPtyWebSocket', () => {
  // CASA ADA 2.1.1: no credential in the socket URL. Each attach mints its own
  // single-use ticket for this sandbox and port and offers it as a subprotocol.
  test('builds the wss attach url and a single-use ticket subprotocol, never the token', async () => {
    mints.length = 0;
    const target = await getKortixPtyWebSocket('kpty_1', BASE);
    expect(target.url).toBe('wss://api.example.com/v1/p/sbx_1/8000/kortix/pty/kpty_1/connect');
    expect(target.protocols).toEqual(['kortix.v1', 'kortix.ws-ticket.ticket-1']);
    expect(JSON.stringify(target)).not.toContain('test-token');
    expect(mints[0]?.slice(0, 2)).toEqual(['/p/ws-ticket', { sandbox_id: 'sbx_1', port: 8000 }]);
  });

  test('every attach gets a fresh ticket: a ticket opens one socket', async () => {
    mints.length = 0;
    const first = (await getKortixPtyWebSocket('kpty_1', BASE)).protocols[1];
    const second = (await getKortixPtyWebSocket('kpty_1', BASE)).protocols[1];
    expect(first).not.toBe(second);
  });

  // A parked sandbox refuses the upgrade with 503, which a browser can only
  // report as close code 1006 — so an attach that never says "this is a human
  // opening a terminal" loops forever against a box nothing will wake. Only a
  // user-initiated connect (first mount, "Reconnect now") carries `wake=1`;
  // automatic backoff retries must not, or polling would resurrect boxes.
  test('marks a user-initiated attach with wake=1', async () => {
    const target = await getKortixPtyWebSocket('kpty_1', BASE, { wake: true });
    expect(new URL(target.url).searchParams.get('wake')).toBe('1');
    expect([...new URL(target.url).searchParams.keys()]).toEqual(['wake']);
  });

  test('an explicit non-wake attach stays unmarked', async () => {
    const target = await getKortixPtyWebSocket('kpty_1', BASE, { wake: false });
    expect(new URL(target.url).search).toBe('');
  });
});

describe('getKortixPtyWebSocketUrl (deprecated)', () => {
  test('rejects with the replacement: the API refuses a credential in the URL', async () => {
    await expect(getKortixPtyWebSocketUrl('kpty_1', BASE)).rejects.toThrow('getKortixPtyWebSocket');
  });
});

// ── classifyPtyClose / sanitizePtyChunk ────────────────────────────────────
//
// Both rules were written three times, once per host, with no SDK owner:
//   packages/ui/src/terminal/pty-connection.ts:114   classifyPtyClose
//   apps/tui/src/features/terminal/pty-session.ts:71      ptyCloseAction
//   apps/cli/src/commands/sessions-shell.ts:28            sanitizePtyChunk
//   apps/tui/src/features/terminal/pty-session.ts:116     sanitizePtyChunk
// These cases are the UNION of what those three assert.

describe('classifyPtyClose', () => {
  test('replaces a daemon-side PTY that no longer exists even when the proxy reports 1000', () => {
    // The daemon's PTY registry is process-local. After a runtime restart an
    // old tab holds an id that no reconnect can ever resolve; the owner must
    // mint a new PTY.
    expect(classifyPtyClose({ code: 1000, reason: 'pty not found', hadError: false })).toBe(
      'replace',
    );
    expect(classifyPtyClose({ code: 1006, reason: 'PTY NOT FOUND', hadError: true })).toBe(
      'replace',
    );
  });

  test('leaves an intentional shell exit ended', () => {
    expect(classifyPtyClose({ code: 1000, reason: 'pty exited', hadError: false })).toBe('ended');
    expect(classifyPtyClose({ code: 1000, reason: 'pty exited (0)', hadError: false })).toBe(
      'ended',
    );
    expect(classifyPtyClose({ code: 1000, reason: '', hadError: false })).toBe('ended');
    expect(classifyPtyClose({ code: 1000, reason: '  Pty Exited (1) ', hadError: false })).toBe(
      'ended',
    );
  });

  test('reconnects transport loss regardless of proxy close-code normalization', () => {
    // An intermediary that rewrites the code to 1000 is the historical
    // behaviour behind the user-visible failure — the REASON and the error flag
    // are what still carry the truth.
    expect(classifyPtyClose({ code: 1000, reason: 'upstream error', hadError: true })).toBe(
      'reconnect',
    );
    expect(classifyPtyClose({ code: 1011, reason: 'upstream error', hadError: true })).toBe(
      'reconnect',
    );
    expect(classifyPtyClose({ code: 1000, reason: 'idle timeout', hadError: false })).toBe(
      'reconnect',
    );
    expect(classifyPtyClose({ code: 1000, reason: 'upstream error', hadError: false })).toBe(
      'reconnect',
    );
    expect(classifyPtyClose({ code: 1006, reason: '', hadError: false })).toBe('reconnect');
    expect(classifyPtyClose({ code: 1000, reason: '', hadError: true })).toBe('reconnect');
  });

  test('a lost id outranks an error flag and a non-1000 code', () => {
    expect(classifyPtyClose({ code: 1011, reason: 'pty not found', hadError: true })).toBe(
      'replace',
    );
  });
});

describe('sanitizePtyChunk', () => {
  test('drops the shell-integration payloads a VT emulator would print', () => {
    expect(sanitizePtyChunk('a\x1b]697;Foo=1\x07b')).toBe('ab');
    expect(sanitizePtyChunk('a\x1b]697;Foo=1\x1b\\b')).toBe('ab');
    expect(sanitizePtyChunk('x{"cursor":12}y')).toBe('xy');
    expect(sanitizePtyChunk('x\x00{"cursor":12}y')).toBe('xy');
  });

  test('drops the capability-query replies an idle prompt echoes back', () => {
    expect(sanitizePtyChunk('p\x1b[24;1Rq')).toBe('pq');
    expect(sanitizePtyChunk('p\x1b[?1;2cq')).toBe('pq');
    expect(sanitizePtyChunk('p\x1b[?2004$yq')).toBe('pq');
    expect(sanitizePtyChunk('p\x1b]11;rgb:0000/0000/0000\x07q')).toBe('pq');
    expect(sanitizePtyChunk('p\x1b]4;1;rgb:ffff/0000/0000\x1b\\q')).toBe('pq');
  });

  test('leaves real terminal output — prompts, colour, cursor motion — untouched', () => {
    // The sanitizer runs on every byte of the user's shell. Over-stripping is
    // worse than the noise it removes.
    expect(sanitizePtyChunk('kortix@sandbox:/workspace$ ')).toBe('kortix@sandbox:/workspace$ ');
    expect(sanitizePtyChunk('\x1b[32mgreen\x1b[0m')).toBe('\x1b[32mgreen\x1b[0m');
    expect(sanitizePtyChunk('\x1b[2J\x1b[H')).toBe('\x1b[2J\x1b[H');
    expect(sanitizePtyChunk('')).toBe('');
  });
});
