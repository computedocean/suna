/**
 * Route-level tests for the preview proxy (`/v1/p/:sandboxId/:port/*`) and its
 * WebSocket upgrade, through the mounted Hono app and a fake network.
 *
 * Tests: port validation, ownership, session gates, forwarding and header
 *        hygiene, upstream redirects and 400s, CORS, auto-wake, retries,
 *        hop attribution, the SSE stall bypass, and the PTY live-port lookup.
 *
 * Strategy:
 * - mock.module() replaces auth, DB, IAM, providers and global fetch
 * - Auth is bypassed (userId injected directly; a test header names a
 *   session-bound caller)
 * - DB queries are mocked to simulate ownership checks
 * - Global fetch is mocked to simulate upstream responses
 *
 * The provider's routing rule (which effective port a request lands on) is
 * owned by the provider suites; this file proves the proxy's plumbing around
 * whatever the provider answers. Unauthenticated 401 through the REAL auth
 * middleware is the SEC-G flow.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { projectSessions, sessionSandboxes } from '@kortix/db';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { logger } from '../lib/logger';
import { runWithContext } from '../lib/request-context';
import { isPtyWebSocketPath } from '../platform/providers/pty-ingress';
import { isOpencodePort } from '../shared/opencode-ports';
import * as realProviders from '../platform/providers';
import * as realPreviewOwnership from '../shared/preview-ownership';
import { resetLogWindowsForTests } from '../shared/log-window';
import { __resetPromptModelSignatureCacheForTests } from '../projects/lib/sandbox-env-sync';
import {
  __resetProxyRetryDelaysForTests,
  __setProxyRetryDelaysForTests,
  PROXY_RETRY_DELAYS_MS,
} from '../sandbox-proxy/preview-retry-budget';

// ─── Mock state ──────────────────────────────────────────────────────────────

const TEST_USER_ID = '00000000-0000-4000-a000-000000000001';
const TEST_SANDBOX_ID = 'sandbox-abc-123';
const TEST_SESSION_SANDBOX_ID = '11111111-1111-4111-8111-111111111111';
const TEST_PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const TEST_SERVICE_KEY = 'test-service-key-123';
const TEST_PORT = 8080;

let mockDbSandbox: any = {
  sandboxId: TEST_SESSION_SANDBOX_ID,
  externalId: TEST_SANDBOX_ID,
  projectId: TEST_PROJECT_ID,
  accountId: 'account-001',
  agentName: 'default',
  status: 'active',
  config: { serviceKey: TEST_SERVICE_KEY },
  provider: 'platinum',
  baseUrl: null,
};
let mockDbMembership: any = { accountRole: 'member' };
let mockPreviewUrl = 'https://preview.platinum.test/proxy-url';
let mockPreviewToken: string | null = 'preview-token-123';
let mockWakeCalls: string[] = [];
let mockFetchResponses: Array<{
  status: number;
  body: string;
  headers?: Record<string, string>;
  error?: Error;
}> = [];
let mockFetchCallCount = 0;
/** Every upstream Response the stub handed out, to check the proxy released the ones it dropped. */
let mockFetchReturned: Response[] = [];
let mockFetchCalls: Array<{
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal: AbortSignal | null;
}> = [];
let mockDbUpdateCalls: Array<{ table: unknown; updates: Record<string, unknown> }> = [];
let mockResolvedPreviewPorts: number[] = [];
/** When set, every provider ingress resolution throws it. */
let mockResolveIngressError: Error | null = null;
/** Called on every ingress resolution; a fake clock uses it to make one slow. */
let mockOnResolveIngress: (() => void) | null = null;

function mockSandboxRows(): any[] {
  if (!mockDbSandbox) return [];
  return Array.isArray(mockDbSandbox) ? mockDbSandbox : [mockDbSandbox];
}

// ─── Register mocks ──────────────────────────────────────────────────────────

// Auth mock — bypass combinedAuth
mock.module('../middleware/auth', () => ({
  combinedAuth: async (c: any, next: any) => {
    const authHeader = c.req.header('Authorization');
    const cookieHeader = c.req.header('Cookie') || '';
    const cookieMatch = cookieHeader.match(/(?:^|;\s*)__preview_session=([^;]+)/);
    const hasCookie = !!cookieMatch;
    if (!authHeader?.startsWith('Bearer ') && !hasCookie) {
      throw new HTTPException(401, { message: 'Missing authentication token' });
    }
    c.set('userId', TEST_USER_ID);
    c.set('userEmail', 'test@kortix.dev');
    // A session-bound token (a sandbox token) names the session it was minted
    // for; the per-session gates narrow on it.
    const callerSession = c.req.header('X-Test-Caller-Session');
    if (callerSession) {
      c.set('authType', 'pat');
      c.set('sessionId', callerSession);
    }
    await next();
  },
  supabaseAuth: async (c: any, next: any) => {
    await next();
  },
  apiKeyAuth: async (c: any, next: any) => {
    await next();
  },
}));

// DB mock — simulate sandbox + membership queries
// Uses field-aware matching: inspects the `select` fields to determine which
// mock to return (accountId → sandbox table, accountRole → membership table).
// This is more resilient to query reordering than the old call-counter approach.
mock.module('../shared/db', () => {
  return {
    hasDatabase: true,
    db: {
      select: (fields: any) => {
        // Determine which table is being queried by inspecting selected fields
        // The preview proxy selects several session_sandboxes projections and
        // { accountRole } from account_members.
        const fieldKeys = fields ? Object.keys(fields) : [];
        // `createdBy` is the unambiguous signal for the projectSessions
        // owner/agent lookup (sandbox-env-sync.ts) — check it BEFORE the loose
        // sandbox-field check below, since that query also selects `agentName`
        // (a field the sandbox-row query shape shares), which would otherwise
        // misclassify it as a sandbox-table query and starve resolveOwnerRawEnv.
        const isProjectSessionQuery = fieldKeys.includes('createdBy');
        // `wakeSandbox`'s deadline probe: a one-column projection of
        // session_sandboxes. It must be classified BEFORE the loose sandbox
        // check and served a LIVE deadline, otherwise every wake in this file is
        // refused as expired and the auto-wake/retry assertions all fail. The
        // refusal path itself is covered in sandbox-proxy/wake-deadline-guard.test.ts.
        const isDeadlineProbe = fieldKeys.length === 1 && fieldKeys[0] === 'deadlineAt';
        const isSandboxQuery =
          !isDeadlineProbe &&
          !isProjectSessionQuery &&
          fieldKeys.some((key) =>
            [
              'accountId',
              'sandboxId',
              'projectId',
              'agentName',
              'status',
              'config',
              'provider',
              'baseUrl',
            ].includes(key),
          );
        const isMembershipQuery = fieldKeys.includes('accountRole');

        const rowsFor = (): any[] => {
          if (isProjectSessionQuery) return [{ createdBy: TEST_USER_ID }];
          if (isDeadlineProbe) {
            return mockSandboxRows().length === 0
              ? []
              : [{ deadlineAt: new Date(Date.now() + 60 * 60_000) }];
          }
          if (isSandboxQuery) return mockSandboxRows();
          if (isMembershipQuery) return mockDbMembership ? [mockDbMembership] : [];
          // Fallback: empty (unknown query, e.g. accountGroupMembers in
          // resolveShareSubject — the test models no group memberships).
          return [];
        };
        return {
          from: (table: any) => {
            const afterFrom: Record<string, unknown> = {
              // loadSandbox joins project_sessions for the session's own agent.
              leftJoin: () => afterFrom,
              // `.where(...)` is both awaitable (resolveShareSubject awaits it
              // directly, expecting an array) and chainable via `.limit(n)`.
              where: () => {
                const query = {
                  orderBy: () => query,
                  limit: (n: number) => Promise.resolve(rowsFor().slice(0, n)),
                  then: (resolve: (rows: any[]) => unknown, reject?: (reason: unknown) => unknown) =>
                    Promise.resolve(rowsFor()).then(resolve, reject),
                };
                return query;
              },
            };
            return afterFrom;
          },
        };
      },
      update: (table: unknown) => ({
        set: (updates: Record<string, unknown>) => ({
          where: async () => {
            mockDbUpdateCalls.push({ table, updates });
          },
        }),
      }),
    },
  };
});

const realTurnLifecycle = await import('../projects/sandbox-turn-lifecycle');
mock.module('../projects/sandbox-turn-lifecycle', () => ({
  ...realTurnLifecycle,
  beginSandboxTurn: async () => 'granted',
  acceptSandboxTurn: async () => true,
  abandonSandboxTurn: async () => true,
}));

// The turn-identity bind is one conditional UPDATE through `db.execute`, which
// this file's `db` stub does not build. Its SQL is pinned by
// integration-session-turn-identity.test.ts; here it only has to succeed.
const realOnBehalfOf = await import('../projects/lib/on-behalf-of');
mock.module('../projects/lib/on-behalf-of', () => ({
  ...realOnBehalfOf,
  bindSessionTurnIdentity: async () => true,
}));

// IAM — a prompt that switches to a CONCRETE agent is authorized for
// `project.agent.read` on that agent before the re-mint (sandbox-proxy/forward/access.ts).
// The real engine issues an `innerJoin` this file's `db` stub does not build, so
// leaving it unmocked makes `authorize` throw, the forward retry 4x, and every
// agent-switch assertion answer 502 instead of the 204 it is about.
//
// This file's subject is proxy FORWARDING, so the gate is held open here and the
// gate itself — 403-before-re-mint, the requested agent as the resource, the
// non-binding 'default' sentinel, and the no-round-trip ordinary turn — is pinned
// in sandbox-proxy/routes/preview-agent-authz.test.ts.
// preview.ts imports `authorize` from the barrel and `actorForUser` from
// `iam/actor` (both pure here — `actorForUser` builds an Actor with no DB read),
// so only the engine needs stubbing.
mock.module('../iam', () => ({
  PROJECT_ACTIONS: { PROJECT_AGENT_READ: 'project.agent.read' },
  authorize: async () => ({ allowed: true, reason: 'role' }),
}));

mock.module('../shared/preview-ownership', () => ({
  ...realPreviewOwnership,
  // Mirrors the REAL narrowing (connector/share.ts): a session-bound caller — a
  // sandbox token — may reach only its OWN session. Without this the mock
  // ignored callerSessionId entirely, so a test could pass one and prove
  // nothing; the WebSocket leg's isolation had no coverage at all.
  canAccessSandboxSession: async ({
    userId,
    sessionId,
    callerSessionId,
  }: { userId?: string; sessionId?: string; callerSessionId?: string | null }) => {
    if (!(userId && mockDbSandbox && mockDbMembership)) return false;
    if (callerSessionId != null && callerSessionId !== sessionId) return false;
    return true;
  },
  canAccessPreviewSandbox: async ({ userId }: { userId?: string }) =>
    Boolean(userId && mockDbSandbox && mockDbMembership),
  resolvePreviewUserContext: async (sandboxId: string, userId?: string) =>
    userId && mockDbSandbox && mockDbMembership
      ? {
          userId,
          sandboxId: mockSandboxRows()[0]?.sandboxId ?? sandboxId,
          sandboxRole: 'member',
          scopes: ['*'],
        }
      : null,
  // combinedAuth is bypassed in this suite (see above), so no project-scoped
  // PAT ever reaches this — stub so the real module's shape stays satisfied
  // for anything that imports it.
  resolveSandboxProjectId: async () => null,
}));

// The path-form WebSocket upgrade authenticates its `?token=`. One token is
// valid here; the validators themselves are covered by the preview-auth suites.
const realPreviewAuth = await import('../sandbox-proxy/preview-auth');
mock.module('../sandbox-proxy/preview-auth', () => ({
  ...realPreviewAuth,
  authenticatePreviewPrincipalDetailed: async (token: string | null | undefined) =>
    token === 'ws-token' ? { userId: TEST_USER_ID, sessionId: null } : null,
}));

// Spread the real module: `mock.module` replaces it WHOLESALE, so a stub that
// lists exports by hand deletes every export it omits — the failure surfaces in
// whatever unrelated file imports the missing name next, attributed to no test.
mock.module('../platform/providers', () => ({
  ...realProviders,
  // Whole-module replacement: every export the graph touches must be present or
  // the file loads to 0 tests (see the secrets mock above).
  SandboxTemplateNotFoundError: class SandboxTemplateNotFoundError extends Error {},
  providerAutoStopBackstopMinutes: () => 0,
  WarmRuntimeUnavailableError: class WarmRuntimeUnavailableError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'WarmRuntimeUnavailableError';
    }
  },
  // Platinum is the only provider: an unknown name throws, as the real registry does.
  getProvider: (name: string) => {
    if (name !== 'platinum') throw new Error(`Unknown sandbox provider: ${name}`);
    const routeIngress = (request: { port: number; path?: string; transport?: string }) => {
      const ptyWebsocket = request.transport === 'websocket' && isPtyWebSocketPath(request.path);
      return {
        // Platinum's rule: either half of the opencode pair, and a PTY socket,
        // dial the daemon on 8000.
        effectivePort: isOpencodePort(request.port) || ptyWebsocket ? 8000 : request.port,
        websocket: ptyWebsocket ? { queryDefaults: { cursor: '0' } } : undefined,
      };
    };
    return {
      routeIngress,
      resolveIngress: async (
        _externalId: string,
        request: { port: number; path?: string; transport?: string },
      ) => {
        if (mockResolveIngressError) throw mockResolveIngressError;
        mockOnResolveIngress?.();
        const route = routeIngress(request);
        mockResolvedPreviewPorts.push(route.effectivePort);
        return {
          url: mockPreviewUrl,
          headers: mockPreviewToken ? { 'x-provider-traffic-token': mockPreviewToken } : {},
          effectivePort: route.effectivePort,
          websocket: route.websocket,
        };
      },
      ensureRunning: async (sandboxId: string) => {
        mockWakeCalls.push(sandboxId);
      },
    };
  },
}));

mock.module('../config', () => ({
  SANDBOX_VERSION: 'test-version',
  config: {
    // The preview CORS allowlist reads this. Set to the SAME value as the real
    // config default, because this file's collaborators resolve a mix of the
    // mocked and the real module — a disagreement here reads as a CORS bug.
    FRONTEND_URL: 'http://localhost:3000',
    // The origin every env push derives the gateway base URL from.
    KORTIX_URL: 'https://api.example.test',
  },
}));

mock.module('../projects/secrets', () => {
  const snapshot = (projectId: string) => ({
    env: {
      OPENROUTER_API_KEY: 'sk-live',
      SENTRY_DSN: 'https://example.test/1',
    },
    names: ['OPENROUTER_API_KEY', 'SENTRY_DSN'],
    revision: `rev-${projectId}`,
  });
  // mock.module REPLACES the module wholesale — an export omitted here is a
  // SyntaxError for anything else in the graph that imports it, which takes the
  // WHOLE FILE to 0 tests rather than failing one case. Stub the rest, and make
  // them throw so a real dependency is loud instead of silently undefined.
  return {
    AmbiguousSecretGrantError: class AmbiguousSecretGrantError extends Error {},
    resolveGrantedSecretEnv: () => ({}),
    isValidSecretName: () => true,
    intersectSecretGrants: (grant: unknown, allowlist: unknown) =>
      allowlist == null ? grant : allowlist,
    parseSessionSecretsAllowlist: () => null,
    secretKeyCollisionInAllowlist: () => null,
    canonicalizeSecretsAllowlist: (v: unknown) => v,
    secretsAllowlistPayloadConflicts: () => false,
    isValidIdentifier: () => true,
    identifierKeyConflicts: () => false,
    encryptProjectSecret: (_projectId: string, value: string) => value,
    decryptProjectSecret: (_projectId: string, value: string) => value,
    writeSharedProjectSecret: async () => ({}),
    listResolvedProjectSecrets: async () => [],
    listProjectSecrets: async (projectId: string) => snapshot(projectId).env,
    listProjectSecretsForUser: async (projectId: string) => snapshot(projectId).env,
    listProjectSecretsSnapshot: async (projectId: string) => snapshot(projectId),
    listProjectSecretNamesForConsumer: async () => [],
    listProjectSecretsSnapshotForUser: async (projectId: string) => snapshot(projectId),
    materializeSecretDelivery: async () => undefined,
    projectSecretIsConfiguredForConsumer: async () => false,
    projectSecretsRevision: (env: Record<string, string>) =>
      `rev-${Object.keys(env).sort().join('-')}`,
    getProjectSecretValue: async () => null,
    getProjectSecretValueForConsumer: async () => null,
    resolveProjectSecretForConsumer: async () => null,
    resolveProjectSecretsForConsumer: async () => ({}),
    withholdUndeliverable: () => undefined,
  };
});

// The proxy owns two of the four title hooks. Keep the REAL prompt extraction
// (that is the part the proxy actually decides) and capture only the generator
// call, whose own idempotency/CAS is covered by unit + integration tests.
let mockTitleCalls: Array<Record<string, unknown>> = [];
const realTitleGenerate = await import('../projects/session-title-generate');
mock.module('../projects/session-title-generate', () => ({
  ...realTitleGenerate,
  generateSessionTitleFromFirstPrompt: async (input: Record<string, unknown>) => {
    mockTitleCalls.push(input);
  },
}));

// Count the dead-daemon relaunch requests instead of running one: the real
// repair reads the DB and execs into a box. Spread the real module (see above).
const realProjectsSurface = await import('../projects/surface');
let mockDaemonRepairRequests: string[] = [];
mock.module('../projects/surface', () => ({
  ...realProjectsSurface,
  repairDeadDaemonOnEdgeRefusal: async (sandboxId: string) => {
    mockDaemonRepairRequests.push(sandboxId);
    return true;
  },
}));

// Override global fetch for proxy requests
const originalFetch = globalThis.fetch;
function mockFetch(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;

  // Let non-proxy URLs through (e.g. internal Hono test requests)
  if (
    !urlStr.startsWith('https://preview.') &&
    !urlStr.startsWith('http://preview.')
  ) {
    return originalFetch(url, init);
  }

  const responseConfig =
    mockFetchResponses[mockFetchCallCount] || mockFetchResponses[mockFetchResponses.length - 1];
  mockFetchCallCount++;

  mockFetchCalls.push({
    url: urlStr,
    method: (init?.method || 'GET').toUpperCase(),
    headers: Object.fromEntries(new Headers(init?.headers as any).entries()),
    body:
      typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof ArrayBuffer
          ? new TextDecoder().decode(init.body)
          : null,
    signal: init?.signal ?? null,
  });

  if (!responseConfig) {
    return Promise.resolve(new Response('OK', { status: 200 }));
  }

  if (responseConfig.error) {
    return Promise.reject(responseConfig.error);
  }

  const response = new Response(responseConfig.body, {
    status: responseConfig.status,
    headers: responseConfig.headers || {},
  });
  mockFetchReturned.push(response);
  return Promise.resolve(response);
}

// ─── Import proxy app AFTER mocks ────────────────────────────────────────────

const { sandboxProxyApp } = await import('../sandbox-proxy/index');
const { verifyKortixUserContext, KORTIX_USER_CONTEXT_HEADER } = await import(
  '../shared/kortix-user-context'
);
const { resolvePreviewWsUpstream } = await import('../sandbox-proxy/routes/preview');
const { invalidateSandbox } = await import('../sandbox-proxy/backend');
const {
  __resetDialDeadForTests,
  __setDialProbeBudgetForTests,
  __setDialProbeForTests,
  recordDialTimeout,
  clearDialDead,
  dialDeadKey,
  maybeProbeDialDeadCandidate,
  DIAL_LIVENESS_PATH,
} = await import('../sandbox-proxy/forward/dial-dead');
const { preparePreviewWsUpgrade } = await import('../sandbox-proxy/ws-proxy');
const { __resetPromptDedupe } = await import('../sandbox-proxy/prompt-dedupe');

// ─── Test app factory ────────────────────────────────────────────────────────

function createProxyTestApp() {
  const app = new Hono();

  app.use('*', async (c, next) => {
    await runWithContext(
      c.req.method,
      c.req.path,
      async () => {
        await next();
      },
      c.req.header('traceparent'),
    );
  });

  app.route('/v1/p', sandboxProxyApp);

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      const response: Record<string, unknown> = {
        error: true,
        message: err.message,
        status: err.status,
      };
      if (err.status === 503) {
        c.header('Retry-After', '10');
      }
      return c.json(response, err.status);
    }
    return c.json({ error: true, message: 'Internal server error', status: 500 }, 500);
  });

  app.notFound((c) => c.json({ error: true, message: 'Not found', status: 404 }, 404));

  return app;
}

/** The dial-dead tests' upstream + clock: a fetch that never resolves unless
 *  the attempt's connect timer aborts it (the fake clock below fires every
 *  timer synchronously, so an attempt costs exactly its connect timeout), and
 *  a setTimeout that fires instantly. Returns the restore function. */
function stubHangingUpstreamAndSyncClock(): () => void {
  const savedFetch = globalThis.fetch;
  const savedSetTimeout = globalThis.setTimeout;
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    mockFetchCallCount += 1; // the harness's dial counter: these stubs replace mockFetch
    const signal = init?.signal;
    return new Promise<Response>((_resolve, reject) => {
      const abortWith = () =>
        reject(signal?.reason ?? new DOMException('proxy attempt connect timeout', 'TimeoutError'));
      if (signal?.aborted) {
        abortWith();
        return;
      }
      signal?.addEventListener('abort', abortWith);
    });
  }) as typeof globalThis.fetch;
  globalThis.setTimeout = ((callback: TimerHandler) => {
    if (typeof callback === 'function') callback();
    return 0;
  }) as typeof globalThis.setTimeout;
  return () => {
    globalThis.fetch = savedFetch;
    globalThis.setTimeout = savedSetTimeout;
  };
}

// ─── Reset ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  __resetPromptDedupe();
  __resetProxyRetryDelaysForTests();
  __resetDialDeadForTests();
  // The harness's dead-box tests run against a mocked network; the HTTP
  // confirmation probe must not dial the real one, and the harness's stub
  // answers what a dead path answers: nothing. The slow-handler regression
  // below replaces the stub with the answer a live path gives.
  __setDialProbeForTests(async () => false);
  resetLogWindowsForTests();
  invalidateSandbox(TEST_SANDBOX_ID);
  invalidateSandbox('platinum-oc-http');
  invalidateSandbox('platinum-app-http');
  mockDbSandbox = {
    sandboxId: TEST_SESSION_SANDBOX_ID,
    externalId: TEST_SANDBOX_ID,
    sessionId: '22222222-2222-4222-8222-222222222222',
    projectId: TEST_PROJECT_ID,
    accountId: 'account-001',
    status: 'active',
    config: { serviceKey: TEST_SERVICE_KEY },
    provider: 'platinum',
    baseUrl: null,
  };
  mockDbMembership = { accountRole: 'member' };
  mockPreviewUrl = 'https://preview.platinum.test/proxy-url';
  mockPreviewToken = 'preview-token-123';
  mockWakeCalls = [];
  mockDaemonRepairRequests = [];
  mockFetchResponses = [{ status: 200, body: 'Hello from upstream' }];
  mockFetchCallCount = 0;
  mockFetchReturned = [];
  mockFetchCalls = [];
  mockDbUpdateCalls = [];
  mockResolvedPreviewPorts = [];
  mockResolveIngressError = null;
  mockOnResolveIngress = null;
  mockTitleCalls = [];
  // The per-sandbox env-push memo (`env-sync-skip-decision.ts`) would
  // otherwise carry over from the previous test on the same TEST_SANDBOX_ID
  // and skip the env-sync fetch each case queues first.
  __resetPromptModelSignatureCacheForTests();

  // Install mock fetch
  globalThis.fetch = mockFetch as any;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Preview proxy: websocket upstream resolution', () => {
  // The proxy composes the upstream URL from whatever ingress the provider
  // resolves and applies the provider's query defaults. The signed user
  // context rides the header only, never the URL (CASA ADA 2.1.1).
  test.each([
    {
      name: 'a Platinum Kortix-native PTY',
      provider: 'platinum',
      previewUrl: 'https://8000-platinum.sbx.example',
      port: 8000,
      path: '/kortix/pty/kpty_test/connect',
      expected: 'wss://8000-platinum.sbx.example/kortix/pty/kpty_test/connect',
    },
  ])('$name: the upstream URL and its signed context', async (row) => {
    mockDbSandbox = { ...mockDbSandbox, provider: row.provider };
    mockPreviewUrl = row.previewUrl;
    if (row.provider === 'platinum') mockPreviewToken = null;

    const upstream = await resolvePreviewWsUpstream({
      sandboxId: TEST_SANDBOX_ID,
      upstreamPort: row.port,
      userId: TEST_USER_ID,
      remainingPath: row.path,
      queryString: '',
      callerSessionId: null,
      boundCredentialSessionId: null,
    });

    expect(upstream.ok).toBe(true);
    if (!upstream.ok) return;
    const url = new URL(upstream.url);
    expect(`${url.origin}${url.pathname}`).toBe(row.expected);
    expect(verifyKortixUserContext(upstream.headers[KORTIX_USER_CONTEXT_HEADER]!, TEST_SERVICE_KEY).ok).toBe(true);
    expect(url.searchParams.get('__kortix_user_context')).toBeNull();
    expect(upstream.url).not.toContain(upstream.headers[KORTIX_USER_CONTEXT_HEADER]!);
    // The provider's query defaults ride along.
    expect([...url.searchParams.keys()]).toEqual(['cursor']);
  });

  test('a sandbox token may open the PTY of its OWN session', async () => {
    const upstream = await resolvePreviewWsUpstream({
      sandboxId: TEST_SANDBOX_ID,
      upstreamPort: 8000,
      userId: TEST_USER_ID,
      remainingPath: '/kortix/pty/kpty_test/connect',
      queryString: '',
      // The sandbox's own session id — the legitimate case, which must keep
      // working or the narrowing has broken the product.
      callerSessionId: mockDbSandbox?.sessionId ?? null,
      boundCredentialSessionId: mockDbSandbox?.sessionId ?? null,
    });
    expect(upstream.ok).toBe(true);
  });

  test('a sandbox token may NOT open ANOTHER end-user’s PTY', async () => {
    // The KaaB isolation property, on the WebSocket leg. Every session a wrapper
    // creates shares one `created_by`, so ownership alone cannot separate
    // end-users — the per-session gate is what does, and until now all three
    // tests here passed `callerSessionId: null`, exercising only the unbound
    // path. The leg was wired and unproven.
    const upstream = await resolvePreviewWsUpstream({
      sandboxId: TEST_SANDBOX_ID,
      upstreamPort: 8000,
      userId: TEST_USER_ID,
      remainingPath: '/kortix/pty/kpty_test/connect',
      queryString: '',
      callerSessionId: '99999999-9999-4999-8999-999999999999',
      boundCredentialSessionId: '99999999-9999-4999-8999-999999999999',
    });
    expect(upstream.ok).toBe(false);
    if (!upstream.ok) expect(upstream.status).toBe(403);
  });
});

// The upgrade entry point.
describe('Preview proxy: websocket upgrade (path form)', () => {
  const upgradeUrl = (sandboxId: string, port: number, path: string, query = '') =>
    new URL(`http://api.test/v1/p/${sandboxId}/${port}${path}${query}`);
  const bearer = new Headers({ Authorization: 'Bearer ws-token' });
  const healthReads = () => mockFetchCalls.filter((call) => call.url.endsWith('/kortix/health'));

  test('an upgrade with no token is refused', async () => {
    const res = await preparePreviewWsUpgrade(
      upgradeUrl(TEST_SANDBOX_ID, 8000, '/kortix/pty/kpty_1/connect', ''),
    );
    expect(res).toMatchObject({ ok: false, status: 401 });
  });

  test('a Kortix-native PTY keeps the port the client addressed and asks nothing', async () => {
    const res = await preparePreviewWsUpgrade(
      upgradeUrl('ws-kortix-pty', 8000, '/kortix/pty/kpty_1/connect'),
      bearer,
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.ingress?.port).toBe(8000);
    expect(healthReads()).toEqual([]);
  });

  test('our own share and wake signals never reach the upstream', async () => {
    const res = await preparePreviewWsUpgrade(
      upgradeUrl('ws-query-strip', 8000, '/kortix/pty/kpty_1/connect', '?public_share=kps_x&wake=1&cursor=5'),
      bearer,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const upstream = new URL(res.data.url);
    expect(upstream.searchParams.get('public_share')).toBeNull();
    expect(upstream.searchParams.get('wake')).toBeNull();
    expect(upstream.searchParams.get('cursor')).toBe('5');
  });
});

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('Preview proxy: port validation', () => {
  test.each([
    ['abc', 400],
    ['0', 400],
    ['65536', 400],
    ['1', 200],
    ['65535', 200],
  ])('port %s answers %p', async (port, status) => {
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${port}/path`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(status);
    if (status === 400) expect((await res.json()).message).toContain('Invalid port');
  });
});

describe('Preview proxy: ownership', () => {
  test('returns 404 when sandbox not found', async () => {
    mockDbSandbox = null;
    const app = createProxyTestApp();
    // Use unique sandbox ID to avoid cache hits from other tests
    const res = await app.request(`/v1/p/sandbox-not-found-001/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body).toEqual({ error: 'sandbox not found' });
  });

  test('returns 403 when user has no membership', async () => {
    mockDbMembership = null;
    const app = createProxyTestApp();
    // Use unique sandbox ID to avoid cache hits
    const res = await app.request(`/v1/p/sandbox-no-member-002/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(403);
  });

  test.each(['provisioning', 'stopped', 'error'])(
    'returns 503 when sandbox status is %s',
    async (status) => {
      mockDbSandbox = { ...mockDbSandbox, status };
      const app = createProxyTestApp();
      const res = await app.request(`/v1/p/sandbox-not-ready-${status}/${TEST_PORT}/`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(res.status).toBe(503);
      // `hop: control_plane` — this answer came off our own row read, so a
      // client must not count it as evidence that the box is unreachable.
      expect(res.headers.get('X-Kortix-Proxy-Hop')).toBe('control_plane');
      expect(res.headers.get('X-Kortix-Upstream-Status')).toBeNull();
      const body = await res.json();
      expect(body).toEqual({
        error: `sandbox not ready (status: ${status})`,
        port: TEST_PORT,
        status: 503,
        hop: 'control_plane',
        upstream_status: null,
        // Stable machine code + retry flag: a readiness 503 is a pending
        // state a client re-polls, never a terminal error. A parked box
        // never wakes on a read, so its retry is false (KRTX-3140).
        code: 'sandbox_not_ready',
        retry: status !== 'stopped',
      });
    },
  );

});

describe('Preview proxy: forwarding', () => {
  test('proxies GET request and returns upstream response', async () => {
    mockFetchResponses = [
      { status: 200, body: '<html>Hello</html>', headers: { 'content-type': 'text/html' } },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/api/v2/page`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe('<html>Hello</html>');
    // The path after the sandbox/port prefix is forwarded as is.
    expect(mockFetchCalls[0]?.url).toBe('https://preview.platinum.test/proxy-url/api/v2/page');
  });

  // An upstream answer the proxy does not pass through is released, not left to
  // GC: an unread undici body pins its connection until then (KRTX-2803).
  test('a daemon not-ready 503 releases the upstream body it answered from a clone', async () => {
    mockFetchResponses = [
      { status: 503, body: '{"code":"runtime_not_ready","error":"sandbox runtime not ready"}', headers: { 'content-type': 'application/json' } },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/api/v2/page`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('runtime_not_ready');
    expect(mockFetchReturned).toHaveLength(1);
    expect(mockFetchReturned[0]!.bodyUsed).toBe(true);
  });

  test('a 502 the proxy retries releases the upstream body it drops', async () => {
    mockFetchResponses = [
      { status: 502, body: 'bad gateway' },
      { status: 200, body: 'ok' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/api/v2/page`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(mockFetchReturned[0]!.status).toBe(502);
    expect(mockFetchReturned[0]!.bodyUsed).toBe(true);
  });

  // A transient 502 the very next attempt recovers from is not a page: the
  // per-attempt line is `info` on EVERY port. A provider blip (2026-11-10,
  // KRTX-4673) answered 28 sandboxes' daemon port with transient 503s for half
  // an hour while every client poll logged 1-3 warns and paged the log sweep
  // at 186x baseline — the affected requests all recovered to 200. The settled
  // give-up below is the one warn a failed request leaves behind.
  test.each([TEST_PORT, 8000] as const)('a recovered not-ready 502 on port %p retries at info, never warn', async (port) => {
    mockFetchResponses = [
      { status: 502, body: 'bad gateway' },
      { status: 200, body: 'ok' },
    ];
    const lines: Record<'warn' | 'info', string[]> = { warn: [], info: [] };
    const spies = (['warn', 'info'] as const).map((level) =>
      spyOn(logger, level).mockImplementation((message: string) => void lines[level].push(message)),
    );
    try {
      const res = await createProxyTestApp().request(`/v1/p/${TEST_SANDBOX_ID}/${port}/page`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(res.status).toBe(200);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const notReady = (l: string[]) => l.filter((x) => x.includes('port not ready'));
    expect(notReady(lines.warn)).toHaveLength(0);
    expect(notReady(lines.info)).toHaveLength(1);
  });

  // Retries exhausted on the runtime's own port: exactly ONE line per (sandbox,
  // port) window — the settled outcome of the request, not one per attempt
  // (KRTX-4673), and not one per re-failing poll either: a browser preview
  // pane polling a stopped dev server re-failed the request every ~5 s and
  // turned the per-request warn into 49 lines in 15 min from ONE sandbox
  // (KRTX-4695). The line ships through the shared log-noise throttle; every
  // response is still the real 502.
  test('a give-up on the daemon port logs one line per window, not one per attempt or per re-failing poll', async () => {
    __setProxyRetryDelaysForTests([1, 1, 1]);
    mockFetchResponses = [{ status: 502, body: 'bad gateway' }];
    const lines: Record<'warn' | 'info', string[]> = { warn: [], info: [] };
    const spies = (['warn', 'info'] as const).map((level) =>
      spyOn(logger, level).mockImplementation((message: string) => void lines[level].push(message)),
    );
    try {
      // No `Accept: text/html` → not a browser navigation → the upstream 502
      // passes through to the programmatic client after the last attempt.
      for (let i = 0; i < 3; i += 1) {
        const res = await createProxyTestApp().request(`/v1/p/${TEST_SANDBOX_ID}/8000/page`, {
          headers: { Authorization: 'Bearer test' },
        });
        expect(res.status).toBe(502);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const notReady = (l: string[]) => l.filter((x) => x.includes('port not ready'));
    const giveUp = (l: string[]) => l.filter((x) => x.includes('not answering after'));
    // Three exhausted requests inside one window ship ONE line, at info: the
    // window's first, in the churn band (KRTX-4454). The per-request accounting
    // stays in these request-completion lines and the 502 passthroughs.
    expect(giveUp(lines.info)).toHaveLength(1);
    expect(giveUp(lines.warn)).toHaveLength(0);
    expect(notReady(lines.info)).toHaveLength(PROXY_RETRY_DELAYS_MS.length * 3);
    expect(notReady(lines.warn)).toHaveLength(0);
  });

  // The window rollover and the severity band through the real app: the first
  // line after the window carries `suppressed`, and a window whose volume sat
  // above the burst band (KRTX-4454) ships its next line at warn — a preview
  // pane polling a dead port every ~5 s stays warn, a one-off give-up does not.
  test('the throttled give-up line rolls over its window with a suppressed count, severity by volume', async () => {
    __setProxyRetryDelaysForTests([1, 1, 1]);
    mockFetchResponses = [{ status: 502, body: 'bad gateway' }];
    const realNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    // Every retry delay advances the fake clock and fires at once. A timer
    // longer than a test delay is an app-internal TTL (an ingress cache, a
    // queue flush): on the real clock, detached — firing it synchronously
    // would roll the throttle's 10-minute window mid-test.
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (Number(ms ?? 0) > 10) return realSetTimeout(fn, ms);
      now += Number(ms ?? 0);
      fn();
      return 0;
    }) as any;
    const shipped: Array<{ level: 'warn' | 'info'; args: unknown[] }> = [];
    const spies = (['warn', 'info'] as const).map((level) =>
      spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        shipped.push({ level, args });
      }),
    );
    const poll = () =>
      createProxyTestApp().request(`/v1/p/${TEST_SANDBOX_ID}/8000/page`, {
        headers: { Authorization: 'Bearer test' },
      });
    try {
      // One exhausted request: the window's first line, churn band → info.
      expect((await poll()).status).toBe(502);
      // Twelve more inside the window push the suppressed count past the
      // burst band; each still answers the real 502.
      for (let i = 0; i < 12; i += 1) {
        expect((await poll()).status).toBe(502);
      }
      // Eleven minutes later: the window has rolled, the line ships again.
      now += 11 * 60_000;
      expect((await poll()).status).toBe(502);
    } finally {
      for (const spy of spies) spy.mockRestore();
      Date.now = realNow;
      globalThis.setTimeout = realSetTimeout;
    }
    const giveUp = shipped.filter(
      (line) => typeof line.args[0] === 'string' && (line.args[0] as string).includes('not answering after'),
    );
    expect(giveUp).toHaveLength(2);
    expect(giveUp[0]?.level).toBe('info');
    expect(giveUp[1]?.level).toBe('warn');
    expect((giveUp[1]?.args[1] as Record<string, unknown>).suppressed).toBe(12);
  });

  // A port the API exposed a moment ago: Platinum's routes lag the expose by up
  // to ~1.2 s, and its edge answers `404 port-not-exposed` meanwhile. The edge
  // answered itself, so the request is sent again, and a write is safe to send.
  test('an edge port-not-exposed 404 right after the expose is sent again', async () => {
    mockFetchResponses = [
      { status: 404, body: 'This sandbox URL is not active.', headers: { 'x-pt-edge-verdict': 'port-not-exposed' } },
      { status: 200, body: 'ok' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test', Accept: 'text/html' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(mockFetchReturned[0]!.bodyUsed).toBe(true);
  });

  test('a 404 the app served itself passes through, never sent again', async () => {
    mockFetchResponses = [
      { status: 404, body: 'no such page', headers: { 'x-pt-edge-served': '1' } },
      { status: 200, body: 'ok' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/missing`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('no such page');
    expect(mockFetchCalls).toHaveLength(1);
  });

  test('a browser that gets the port-unreachable page leaves no upstream body unreleased', async () => {
    __setProxyRetryDelaysForTests([1, 1, 1]);
    mockFetchResponses = [{ status: 502, body: 'bad gateway' }];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test', Accept: 'text/html' },
    });
    // The state page a browser renders, not the upstream's bare 502.
    expect(res.headers.get('content-type') ?? '').toContain('text/html');
    // MAX_RETRIES = 3 → four attempts, every answer dropped.
    expect(mockFetchReturned).toHaveLength(4);
    expect(mockFetchReturned.every((r) => r.bodyUsed)).toBe(true);
  });

  test('proxies POST request with body', async () => {
    mockFetchResponses = [{ status: 201, body: '{"id":"created"}' }];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/api/data`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'test' }),
    });
    expect(res.status).toBe(201);
    expect(mockFetchCalls).toHaveLength(1);
    expect(mockFetchCalls[0]?.method).toBe('POST');
    expect(mockFetchCalls[0]?.body).toBe('{"name":"test"}');
  });

  // The route classifies a request by the port it DIALS (the route's
  // `effectivePort`), never by the port the client addressed. Platinum serves
  // opencode's 4096 through the daemon on 8000, so a `/file/import` addressed
  // to 4096 IS the daemon's import: an ambiguous failure is never replayed, or
  // the box downloads the file twice. On an app port the route dials that port
  // itself, `/file/import` is an ordinary route, and the same failure is retried.
  test.each([
    ['the daemon (4096 → 8000)', 'platinum-oc-http', 4096, [8000], 1],
    ['an app port', 'platinum-app-http', TEST_PORT, [TEST_PORT, TEST_PORT, TEST_PORT, TEST_PORT], 4],
  ] as const)(
    '%s: a /file/import is classified by the port the route dials',
    async (_label, sandbox, port, dialledPorts, dials) => {
      const savedFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = (() => {
        calls += 1;
        return Promise.reject(new Error('socket hang up'));
      }) as any;
      const origSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: any) => fn()) as any;
      try {
        const res = await createProxyTestApp().request(`/v1/p/${sandbox}/${port}/file/import`, {
          method: 'POST',
          headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://files.test/a.pdf' }),
        });
        expect(res.status).toBe(502);
      } finally {
        globalThis.setTimeout = origSetTimeout;
        globalThis.fetch = savedFetch;
      }
      expect(mockResolvedPreviewPorts).toEqual([...dialledPorts]);
      expect(calls).toBe(dials);
    },
  );

  test('syncs latest project secrets before forwarding prompt_async', async () => {
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(
      `/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async?directory=%2Fworkspace`,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
      },
    );

    expect(res.status).toBe(204);
    expect(mockFetchCalls).toHaveLength(2);
    expect(mockFetchCalls[0].url).toBe('https://preview.platinum.test/proxy-url/kortix/env');
    expect(mockFetchCalls[0].method).toBe('POST');
    expect(mockFetchCalls[0].headers['authorization']).toBe(`Bearer ${TEST_SERVICE_KEY}`);
    expect(mockFetchCalls[0].headers['content-type']).toBe('application/json');
    expect(mockFetchCalls[0].headers['x-provider-traffic-token']).toBe('preview-token-123');
    expect(JSON.parse(mockFetchCalls[0].body ?? '{}')).toEqual({
      env: {
        OPENROUTER_API_KEY: 'sk-live',
        SENTRY_DSN: 'https://example.test/1',
      },
      // Every push carries the gateway: this is what moves a box that booted
      // in the removed native mode onto it.
      llmGatewayEnabled: true,
      llmGatewayBaseUrl: 'https://api.example.test/v1/llm',
      names: ['OPENROUTER_API_KEY', 'SENTRY_DSN'],
      runtimeEnv: {},
      refreshModels: true,
      revision: 'rev-OPENROUTER_API_KEY-SENTRY_DSN',
    });
    expect(mockFetchCalls[1].url).toBe(
      'https://preview.platinum.test/proxy-url/session/ses_123/prompt_async?directory=%2Fworkspace',
    );
  });

  // The Platinum edge marks every answer it gives itself with
  // `x-pt-edge-verdict`: it did not proxy the request, so the box never saw
  // the prompt and a replay cannot post it twice (CFG-12, revocation-unavailable).
  const sendPrompt = async () => {
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any) => fn()) as any;
    try {
      return await createProxyTestApp().request(
        `/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async?directory=%2Fworkspace`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
          body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
        },
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  };

  test('a prompt the provider edge refused itself (x-pt-edge-verdict) is sent again', async () => {
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":false,"revision":"rev"}' },
      { status: 503, body: 'Preview access denied', headers: { 'x-pt-edge-verdict': 'revocation-unavailable' } },
      { status: 204, body: '' },
    ];
    const res = await sendPrompt();
    expect(res.status).toBe(204);
    const prompts = mockFetchCalls.filter((c) => c.url.endsWith('/session/ses_123/prompt_async?directory=%2Fworkspace'));
    expect(prompts).toHaveLength(2);
  });

  test('a prompt answered 502 by the box itself is never sent twice', async () => {
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":false,"revision":"rev"}' },
      { status: 502, body: '{"error":"upstream unreachable"}', headers: { 'x-pt-edge-served': '1' } },
      { status: 204, body: '' },
    ];
    const res = await sendPrompt();
    expect(res.status).toBe(502);
    const prompts = mockFetchCalls.filter((c) => c.url.endsWith('/session/ses_123/prompt_async?directory=%2Fworkspace'));
    expect(prompts).toHaveLength(1);
  });

  test('titles from a REST prompt_async body, with the model the user picked for the turn', async () => {
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        parts: [{ type: 'text', text: 'set up the MS Graph connector' }],
        model: { providerID: 'kortix', modelID: 'codex/gpt-5.6-sol' },
      }),
    });

    expect(res.status).toBe(204);
    expect(mockTitleCalls).toEqual([
      {
        sessionId: mockDbSandbox.sessionId,
        projectId: TEST_PROJECT_ID,
        accountId: mockDbSandbox.accountId,
        userId: TEST_USER_ID,
        firstPromptText: 'set up the MS Graph connector',
        modelHint: 'codex/gpt-5.6-sol',
      },
    ]);
  });

  test('does not title a prompt body that carries no text', async () => {
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ parts: [{ type: 'image', url: 'x' }] }),
    });

    expect(res.status).toBe(204);
    expect(mockTitleCalls).toEqual([]);
  });

  test('strips legacy default agent before forwarding prompt_async to OpenCode', async () => {
    mockDbSandbox = { ...mockDbSandbox, agentName: 'default' };
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ agent: 'default', parts: [{ type: 'text', text: 'hi' }] }),
    });

    expect(res.status).toBe(204);
    expect(JSON.parse(mockFetchCalls[1].body ?? '{}')).toEqual({
      parts: [{ type: 'text', text: 'hi' }],
    });
  });

  // A concrete agent is forwarded when it matches the session's agent, when the
  // session runs the legacy default sentinel, or — since KRTX-1290 — when the
  // switch to it is authorized (the IAM gate above is held open here).
  test.each([
    ['the agent the session runs', 'reviewer', 'reviewer'],
    ['a concrete agent in a default session', 'default', 'kortix'],
  ])('prompt_async naming %s is forwarded untouched', async (_label, sessionAgent, requested) => {
    mockDbSandbox = { ...mockDbSandbox, agentName: sessionAgent };
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: requested, parts: [{ type: 'text', text: 'hi' }] }),
    });

    expect(res.status).toBe(204);
    expect(mockFetchCalls.map((call) => call.url)).toEqual([
      'https://preview.platinum.test/proxy-url/kortix/env',
      'https://preview.platinum.test/proxy-url/session/ses_123/prompt_async',
    ]);
    expect(JSON.parse(mockFetchCalls[1]?.body ?? '{}')).toEqual({
      agent: requested,
      parts: [{ type: 'text', text: 'hi' }],
    });
  });

  test('forwards an authorized switch to a different concrete agent (KRTX-1290)', async () => {
    mockDbSandbox = { ...mockDbSandbox, agentName: 'reviewer' };
    mockFetchResponses = [
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'researcher', parts: [{ type: 'text', text: 'hi' }] }),
    });

    expect(res.status).toBe(204);
    expect(mockFetchCalls.map((call) => call.url)).toEqual([
      'https://preview.platinum.test/proxy-url/kortix/env',
      'https://preview.platinum.test/proxy-url/session/ses_123/prompt_async',
    ]);
    expect(JSON.parse(mockFetchCalls[1]?.body ?? '{}')).toEqual({
      agent: 'researcher',
      parts: [{ type: 'text', text: 'hi' }],
    });
  });

  test('returns a clean proxy error when project env sync is rejected', async () => {
    mockFetchResponses = [{ status: 401, body: '{"error":"unauthorized"}' }];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
    });

    expect(res.status).toBe(502);
    const body = await res.json();
    // The 502 body is stable and termless: the upstream status stays server-side.
    expect(body.error).toContain('Project env sync failed. Retry the request or check the sandbox logs.');
    expect(mockFetchCalls).toHaveLength(1);
    expect(mockFetchCalls[0].url).toBe('https://preview.platinum.test/proxy-url/kortix/env');
  });

  test('does not retry non-transient project env sync HTTP errors that mention network failures', async () => {
    mockFetchResponses = [
      { status: 500, body: '{"error":"connection refused to metadata store"}' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
    });

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toContain('Project env sync failed. Retry the request or check the sandbox logs.');
    expect(mockWakeCalls).toEqual([]);
    expect(mockFetchCalls).toHaveLength(1);
    expect(mockFetchCalls[0].url).toBe('https://preview.platinum.test/proxy-url/kortix/env');
  });

  // The turn start also fires a detached `/kortix/health` read (asset
  // convergence, `scheduleAssetConvergence`). It lands before, between or after
  // these calls depending on module-load timing, so the retry contract leaves it out.
  const envSyncAndForwardCalls = () =>
    mockFetchCalls.map((call) => call.url).filter((url) => !url.endsWith('/kortix/health'));

  test('retries transient project env sync failures before forwarding prompt_async', async () => {
    mockFetchResponses = [
      { status: 502, body: 'Bad Gateway' },
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
    });

    expect(res.status).toBe(204);
    expect(mockWakeCalls).toEqual([TEST_SANDBOX_ID]);
    expect(envSyncAndForwardCalls()).toEqual([
      'https://preview.platinum.test/proxy-url/kortix/env',
      'https://preview.platinum.test/proxy-url/kortix/env',
      'https://preview.platinum.test/proxy-url/session/ses_123/prompt_async',
    ]);
  });

  test('retries fetch-level project env sync connection failures before forwarding prompt_async', async () => {
    mockFetchResponses = [
      {
        status: 0,
        body: '',
        // Bun's real shape for a refused connection: a TypeError with a code.
        error: Object.assign(new TypeError('Unable to connect. Is the computer able to access the url?'), {
          code: 'ConnectionRefused',
        }),
      },
      { status: 200, body: '{"ok":true,"changed":true,"revision":"rev"}' },
      { status: 204, body: '' },
    ];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/8000/session/ses_123/prompt_async`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hi' }] }),
    });

    expect(res.status).toBe(204);
    expect(mockWakeCalls).toEqual([TEST_SANDBOX_ID]);
    expect(envSyncAndForwardCalls()).toEqual([
      'https://preview.platinum.test/proxy-url/kortix/env',
      'https://preview.platinum.test/proxy-url/kortix/env',
      'https://preview.platinum.test/proxy-url/session/ses_123/prompt_async',
    ]);
  });

  test('strips hop, auth, trace, and forces identity compression for forwarded request', async () => {
    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const app = createProxyTestApp();
    await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: {
        Authorization: 'Bearer test',
        Host: 'myapp.com',
        traceparent: '00-11111111111111111111111111111111-2222222222222222-01',
        'X-Request-Id': 'caller-controlled',
        'Accept-Encoding': 'gzip, br',
        'X-Custom': 'keep-me',
        // The daemon tells a direct platform call from a proxied one by this
        // header. A caller that could set it would open the daemon's gate.
        'X-Kortix-Service-Call': '1',
      },
    });
    expect(mockFetchCalls.length).toBe(1);
    expect(mockFetchCalls[0].headers['x-kortix-service-call']).toBeUndefined();
    expect(mockFetchCalls[0].headers['host']).toBeUndefined();
    expect(mockFetchCalls[0].headers['authorization']).toBe(`Bearer ${TEST_SERVICE_KEY}`);
    expect(mockFetchCalls[0].headers['accept-encoding']).toBe('identity');
    expect(mockFetchCalls[0].headers['x-custom']).toBe('keep-me');
    expect(mockFetchCalls[0].headers['traceparent']).toMatch(
      /^00-11111111111111111111111111111111-[0-9a-f]{16}-01$/,
    );
    expect(mockFetchCalls[0].headers['traceparent']).not.toBe(
      '00-11111111111111111111111111111111-2222222222222222-01',
    );
    expect(mockFetchCalls[0].headers['x-request-id']).toMatch(/^[a-z0-9]+-[a-z0-9]+$/);
    expect(mockFetchCalls[0].headers['x-request-id']).not.toBe('caller-controlled');
  });

  // Provider headers are forwarded verbatim, and none is invented: the proxy
  // has no provider-specific branch.
  test.each([
    {
      name: 'a resolved traffic token',
      sandbox: 'provider-headers-token',
      token: 'platinum-traffic-token',
      present: { 'x-provider-traffic-token': 'platinum-traffic-token' },
      absent: [] as string[],
    },
    {
      name: 'no resolved token',
      sandbox: 'provider-headers-none',
      token: null,
      present: {},
      absent: ['x-provider-traffic-token'],
    },
  ])('$name: ingress headers are forwarded as the provider resolved them', async (row) => {
    mockPreviewToken = row.token;
    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const app = createProxyTestApp();

    await app.request(`/v1/p/${row.sandbox}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });

    expect(mockFetchCalls[0]?.headers).toMatchObject(row.present);
    for (const name of row.absent) expect(mockFetchCalls[0]?.headers[name]).toBeUndefined();
  });

  test('forwards signed user context for session sandbox access', async () => {
    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const app = createProxyTestApp();
    await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/kortix/health`, {
      headers: { Authorization: 'Bearer test' },
    });

    const signedContext = mockFetchCalls[0].headers[KORTIX_USER_CONTEXT_HEADER.toLowerCase()];
    expect(signedContext).toBeTruthy();
    const verified = verifyKortixUserContext(signedContext, TEST_SERVICE_KEY);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.context).toMatchObject({
        userId: TEST_USER_ID,
        sandboxId: TEST_SESSION_SANDBOX_ID,
        sandboxRole: 'member',
        scopes: ['*'],
      });
    }
  });

  test('creates trace headers when caller does not provide traceparent', async () => {
    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const app = createProxyTestApp();
    await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(mockFetchCalls[0].headers['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(mockFetchCalls[0].headers['x-request-id']).toMatch(/^[a-z0-9]+-[a-z0-9]+$/);
  });

  test('does not forward arbitrary caller cookies upstream', async () => {
    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const app = createProxyTestApp();
    await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: {
        Cookie: 'tracking=abc; __preview_session=secret; prefs=dark',
        Authorization: 'Bearer test',
      },
    });
    expect(mockFetchCalls[0].headers['cookie']).toBeUndefined();
  });

  test('strips token query param from upstream URL', async () => {
    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const app = createProxyTestApp();
    await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/page?token=secret&other=keep`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(mockFetchCalls[0].url).toContain('other=keep');
    expect(mockFetchCalls[0].url).not.toContain('token=secret');
  });

});

// A provider never answers for the box with a login redirect any more: an
// upstream redirect is the app's own, and it reaches the client unchanged.
describe('Preview proxy: upstream redirects', () => {
  test('preserves application OAuth redirects', async () => {
    mockFetchResponses = [{ status: 307, body: '', headers: { location: 'https://accounts.example.com/login' } }];
    const response = await createProxyTestApp().request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('https://accounts.example.com/login');
    expect(mockFetchCallCount).toBe(1);
  });
});

describe('Preview proxy: CORS', () => {
  test('sets CORS headers for the web app, and for nobody else', async () => {
    // A preview's credential is an ambient SameSite=None cookie, so echoing an
    // arbitrary Origin back with Allow-Credentials would let ANY site read a
    // signed-in user's preview. Only the configured frontend is answered.
    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const app = createProxyTestApp();
    const allowed = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test', Origin: 'http://localhost:3000' },
    });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect(allowed.headers.get('access-control-allow-credentials')).toBe('true');

    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const stranger = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test', Origin: 'https://evil.example' },
    });
    expect(stranger.headers.get('access-control-allow-origin')).toBeNull();
    expect(stranger.headers.get('access-control-allow-credentials')).toBeNull();

    mockFetchResponses = [{ status: 200, body: 'OK' }];
    const noOrigin = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(noOrigin.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('sets CORS headers on proxy-generated sandbox auth errors', async () => {
    mockFetchResponses = [{ status: 401, body: 'bad signed context' }];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/global/event`, {
      headers: { Authorization: 'Bearer test', Origin: 'http://localhost:3000' },
    });

    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'sandbox proxy authentication rejected' });
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });

});

// Every upstream 400 is the box's own answer: it passes through once and never
// wakes the box. The last two bodies were a provider's sandbox-down signal
// (Daytona, since removed); they are an ordinary 400 now.
describe('Preview proxy: upstream 400', () => {
  test.each([
    'Bad request: invalid input',
    'no IP address found for sandbox',
    'failed to get runner info: 404 Not Found',
  ])('passes through a 400 "%s" without a wake or a retry', async (body) => {
    mockFetchResponses = [{ status: 400, body }];
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/${TEST_SANDBOX_ID}/${TEST_PORT}/api`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ bad: 'data' }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(body);
    expect(mockFetchCallCount).toBe(1);
    expect(mockWakeCalls).toEqual([]);
  });
});

describe('Preview proxy: retry exhaustion', () => {
  test('returns 502 when all retries fail with connection errors', async () => {
    // Simulate connection errors (fetch throws) for all attempts
    // To do this, make all fetch calls throw
    const savedFetch = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = ((url: any) => {
      callCount++;
      return Promise.reject(new Error('Connection refused'));
    }) as any;

    const app = createProxyTestApp();
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any) => fn()) as any;

    const res = await app.request(`/v1/p/sandbox-retry-exhaust-001/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });

    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = savedFetch;

    expect(res.status).toBe(502);
    // Every attempt resolved an ingress address and then had its connection
    // refused, on an ordinary app port — so this is the user's own process, and
    // a probe must not read it as "the runtime is gone".
    expect(res.headers.get('X-Kortix-Proxy-Hop')).toBe('upstream_port');
    const body = await res.json();
    expect(body).toEqual({
      error: 'sandbox upstream unreachable',
      port: TEST_PORT,
      status: 502,
      hop: 'upstream_port',
      upstream_status: null,
    });
    // Should have made 4 attempts (0, 1, 2, 3)
    expect(callCount).toBe(4);
  });

  // Same failure, session-data port: now it IS the runtime, and the probe must
  // count it. The two cases differ ONLY by the port, which is the whole point of
  // the hop.
  test('the same connection failure on the daemon port is attributed to the daemon', async () => {
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error('Connection refused'))) as any;

    const app = createProxyTestApp();
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any) => fn()) as any;

    const res = await app.request('/v1/p/sandbox-retry-exhaust-daemon-001/8000/kortix/health', {
      headers: { Authorization: 'Bearer test' },
    });

    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = savedFetch;

    expect(res.status).toBe(502);
    expect(res.headers.get('X-Kortix-Proxy-Hop')).toBe('daemon');
    expect(await res.json()).toMatchObject({ hop: 'daemon' });
  });

  // Both halves of the opencode pair carry the conversation (Platinum dials
  // them on the daemon), so a dead one is the runtime, reported under the port
  // the client addressed. 3211
  // needs the session gate, but it serves static files only: a dead file
  // listener is not "the sandbox is gone", and the SDK probe must not count it.
  test.each([
    [4096, 'daemon'],
    [4097, 'daemon'],
    [3211, 'upstream_port'],
  ] as const)('a connection failure on port %p is attributed to %s', async (port, hop) => {
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error('Connection refused'))) as any;
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any) => fn()) as any;
    try {
      const res = await createProxyTestApp().request(`/v1/p/sandbox-retry-exhaust-${port}/${port}/`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(res.status).toBe(502);
      expect(res.headers.get('X-Kortix-Proxy-Hop')).toBe(hop);
      expect(await res.json()).toMatchObject({ port, hop });
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.fetch = savedFetch;
    }
  });

  // The AWS ALB severs an idle connection at 60 s and answers with a bare 502.
  // The loop must give its own answer first, even when every upstream hangs.
  // A fake clock: each timer advances it by its delay and fires at once, so an
  // attempt costs exactly its connect timeout (its abort fires before the dial)
  // and a retry costs its delay.
  describe('when every upstream hangs', () => {
    async function hangingRun(path: string, method = 'GET', ingressMs = 0) {
      const realNow = Date.now;
      const realSetTimeout = globalThis.setTimeout;
      const savedFetch = globalThis.fetch;
      const start = realNow();
      let now = start;
      let dials = 0;
      Date.now = () => now;
      mockOnResolveIngress = () => {
        now += ingressMs;
      };
      globalThis.setTimeout = ((fn: () => void, ms?: number) => {
        now += Number(ms ?? 0);
        fn();
        return 0;
      }) as any;
      globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
        dials += 1;
        const signal = init?.signal;
        if (signal?.aborted) return Promise.reject(signal.reason);
        return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
      }) as any;
      try {
        const res = await createProxyTestApp().request(`/v1/p/sandbox-hang-${method}/${TEST_PORT}${path}`, {
          method,
          headers: { Authorization: 'Bearer test' },
          ...(method === 'POST' ? { body: 'x' } : {}),
        });
        return { status: res.status, dials, elapsedMs: now - start };
      } finally {
        Date.now = realNow;
        globalThis.setTimeout = realSetTimeout;
        globalThis.fetch = savedFetch;
      }
    }

    // Two consecutive connect timeouts mark the box dial-dead (dial-dead.ts):
    // attempt 1 (stale-ingress chance) still retries, attempt 2 proves the box
    // never answers TCP, and the ladder stops instead of dialling a third and
    // fourth time (KRTX-4459). The 50 s budget still bounds any request whose
    // attempts don't time out — the response-path give-up below covers that.
    test('an ordinary request answers before the ALB idle cut; the second connect timeout stops the ladder', async () => {
      const run = await hangingRun('/');
      expect(run.status).toBe(502);
      expect(run.dials).toBe(2);
      expect(run.elapsedMs).toBeLessThan(60_000);
    });

    // The mark holds regardless of how much budget is left: once the box has
    // proven dial-dead, no attempt starts, budget or not (the 1 s ingress
    // resolutions would otherwise buy the ladder two more full dials).
    test('no attempt starts once the box is marked dial-dead', async () => {
      const run = await hangingRun('/', 'GET', 1_000);
      expect(run.status).toBe(502);
      expect(run.dials).toBe(2);
      expect(run.elapsedMs).toBeLessThan(60_000);
    });
  });

  test('returns last 400 when all retries get sandbox-down (HTTP 400 path)', async () => {
    // On the last attempt (attempt 3), the code does NOT retry the 400 —
    // it passes it through because attempt < MAX_RETRIES is false.
    // So with 4 sandbox-down 400s, we get 400 on the 4th attempt.
    mockFetchResponses = [
      { status: 400, body: 'no IP address found' },
      { status: 400, body: 'no IP address found' },
      { status: 400, body: 'no IP address found' },
      { status: 400, body: 'no IP address found' },
    ];
    const app = createProxyTestApp();
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any) => fn()) as any;

    const res = await app.request(`/v1/p/sandbox-retry-400-001/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });

    globalThis.setTimeout = origSetTimeout;

    // On the 4th attempt, attempt=3, condition is attempt < MAX_RETRIES (3 < 3 = false)
    // So the 400 passes through to the "Got an HTTP response" section
    expect(res.status).toBe(400);
  });

  test('wake is triggered only once across retries', async () => {
    const savedFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error('Connection refused'))) as any;

    const app = createProxyTestApp();
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any) => fn()) as any;

    await app.request(`/v1/p/sandbox-retry-wake-001/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });

    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = savedFetch;

    // Wake should be called only once (not once per retry)
    expect(mockWakeCalls.length).toBe(1);
  });
});

// A blocking session turn (`POST /session/:id/message`) can legitimately run
// long (reasoning + tool calls) — the upstream never sends response headers
// until it's fully done. That must NOT be treated like a stalled connection:
// no wake, no resend of the (non-idempotent) message, and a distinct,
// honest signal instead of the generic "sandbox unreachable" 502. See
// preview-retry-budget.ts (proxyAttemptTimeoutMs) and forwardToSandbox's
// catch block in forward/retry.ts.
describe('Preview proxy: long-turn completion timeout', () => {
  test('a connect-timer abort on POST /session/:id/message returns 504 LONG_TURN_PROXY_TIMEOUT — no wake, no resend', async () => {
    const savedFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;
    let callCount = 0;

    // Simulate a healthy upstream that is still computing: fetch never
    // resolves on its own, only rejects once the connect-timer aborts it —
    // exactly what a real long reasoning/tool turn looks like from the
    // proxy's perspective (TCP alive, no bytes yet).
    globalThis.fetch = ((_url: any, init?: RequestInit) => {
      callCount++;
      const signal = init?.signal;
      return new Promise((_resolve, reject) => {
        const abortWith = () =>
          reject((signal as any)?.reason ?? new DOMException('aborted', 'TimeoutError'));
        if (signal?.aborted) {
          abortWith();
          return;
        }
        signal?.addEventListener('abort', abortWith);
      });
    }) as any;
    // Fire the connect-timer (and any retry delay) synchronously instead of
    // waiting out the real ~49.5s budget.
    globalThis.setTimeout = ((fn: any) => {
      fn();
      return 0 as any;
    }) as any;

    const app = createProxyTestApp();
    const res = await app.request(
      `/v1/p/sandbox-long-turn-001/${TEST_PORT}/session/sess-1/message`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'do a long thing' }] }),
      },
    );

    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = savedFetch;

    expect(res.status).toBe(504);
    // A retry must re-evaluate the upstream, never replay a cached verdict.
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.code).toBe('LONG_TURN_PROXY_TIMEOUT');
    // The answer names the way out: the async endpoint and its event stream.
    expect(body.error).toContain('prompt_async');
    // Exactly one attempt: the exempted class gets ~the whole budget on
    // attempt 0, and a timeout there must NOT resend the (non-idempotent)
    // message — resending would duplicate the user's turn.
    expect(callCount).toBe(1);
    // The sandbox is healthy and still working — waking it is both wrong
    // and wasted (an extra provider call to an already-running box).
    expect(mockWakeCalls.length).toBe(0);
  });

  // The daemon replies to `/file/import` only after the download, fsync and
  // rename, and it does not observe a client disconnect. A replay downloads the
  // same attachment a second time, and a wake is wasted on a healthy box.
  test('a connect-timer abort on POST /file/import is not replayed and does not wake', async () => {
    const savedFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;
    let callCount = 0;
    globalThis.fetch = ((_url: any, init?: RequestInit) => {
      callCount++;
      const signal = init?.signal;
      return new Promise((_resolve, reject) => {
        const abortWith = () =>
          reject((signal as any)?.reason ?? new DOMException('aborted', 'TimeoutError'));
        if (signal?.aborted) {
          abortWith();
          return;
        }
        signal?.addEventListener('abort', abortWith);
      });
    }) as any;
    globalThis.setTimeout = ((fn: any) => {
      fn();
      return 0 as any;
    }) as any;

    const app = createProxyTestApp();
    // Only the daemon port serves `/file/import`; on another port it is the user's own route.
    const res = await app.request(`/v1/p/sandbox-file-import-001/8000/file/import`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ command_id: 'c', attachment_id: 'a', part_index: 0 }),
    });

    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = savedFetch;

    expect(res.status).toBe(502);
    expect(res.headers.get('X-Kortix-Proxy-Hop')).toBe('daemon');
    expect(callCount).toBe(1);
    expect(mockWakeCalls.length).toBe(0);
  });

  test('an ordinary connect-timer abort (non-message path) wakes, then stops dialling after the second timeout', async () => {
    const savedFetch = globalThis.fetch;
    const origSetTimeout = globalThis.setTimeout;
    let callCount = 0;
    globalThis.fetch = ((_url: any, init?: RequestInit) => {
      callCount++;
      const signal = init?.signal;
      return new Promise((_resolve, reject) => {
        const abortWith = () =>
          reject(signal?.reason ?? new DOMException('proxy attempt connect timeout', 'TimeoutError'));
        if (signal?.aborted) {
          abortWith();
          return;
        }
        signal?.addEventListener('abort', abortWith);
      });
    }) as any;
    globalThis.setTimeout = ((fn: any) => {
      fn();
      return 0 as any;
    }) as any;

    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/sandbox-long-turn-002/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test' },
    });

    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = savedFetch;

    // Unchanged prior behavior: a plain GET that never gets bytes is a real
    // stall, not a long-turn completion. The FIRST timeout still wakes +
    // retries (one timeout is the stale-ingress case a re-resolve recovers
    // from); the SECOND consecutive timeout marks the box dial-dead and the
    // ladder stops dialling a box that never answers TCP (KRTX-4459) — two
    // dials, then the give-up 502, instead of four dials against a dead box.
    expect(res.status).toBe(502);
    expect(callCount).toBe(2);
    expect(mockWakeCalls.length).toBe(1);
  });

  // The dial-dead mark (KRTX-4459): once a box PROVES dial-dead at the HTTP
  // layer (two connect timeouts AND an HTTP probe through the ingress that got
  // no answer), the requests that follow fail fast WITHOUT dialling — the
  // observed dead-box cadence was ~7-request bursts every ~2-3 min, each
  // request burning the full ~50 s ladder before the give-up 502, which put
  // the route's p95 at 15-45 s while its p50 stayed at ~90 ms. Two timeouts
  // alone are only a CANDIDATE: the connect timer bounds the header phase too,
  // so a healthy-but-slow handler must never mark (the next request must still
  // dial). The probe is detached, so the confirming request keeps today's
  // ladder; the probe's verdict fast-fails the requests after it.
  describe('Preview proxy: dial-dead fast-fail', () => {
    // Marks key on the EXTERNAL id the proxy resolves the request to (the DB
    // row's), which is TEST_SANDBOX_ID here — not the URL's spelling.
    const deadSandbox = TEST_SANDBOX_ID;

    test('the candidate request keeps the ladder; the confirmed mark fails the next request fast', async () => {
      // A deferred probe: the verdict arrives only when the test releases it,
      // like the real 30 s probe arrives after the confirming request gave up.
      let settleProbe!: (answered: boolean) => void;
      __setDialProbeForTests(
        () =>
          new Promise<boolean>((resolve) => {
            settleProbe = resolve;
          }),
      );
      recordDialTimeout(dialDeadKey(deadSandbox, 8000));
      recordDialTimeout(dialDeadKey(deadSandbox, 8000));
      const restoreClock = stubHangingUpstreamAndSyncClock();
      try {
        const app = createProxyTestApp();
        const res = await app.request(`/v1/p/${deadSandbox}/8000/kortix/runtime/pending`, {
          headers: { Authorization: 'Bearer test' },
        });
        // Unconfirmed candidate: the request still dialled once (attempt 0
        // always does), then the ladder stopped — a further dial buys another
        // 15 s hang — and the give-up 502 arrived as before.
        expect(res.status).toBe(502);
        expect(mockFetchCallCount).toBe(1);
        expect(mockWakeCalls.length).toBe(1);
        // The probe settles unanswered: the box proved its HTTP path dead.
        settleProbe(false);
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Every request AFTER the confirmation fails fast with zero dials.
        const res2 = await app.request(`/v1/p/${deadSandbox}/8000/kortix/runtime/pending`, {
          headers: { Authorization: 'Bearer test' },
        });
        expect(res2.status).toBe(502);
        expect(mockFetchCallCount).toBe(1);
        expect(mockWakeCalls.length).toBe(1);
        // The answer attributes the hop it never reached (the port's own).
        expect(res2.headers.get('X-Kortix-Proxy-Hop')).toBe('daemon');
      } finally {
        restoreClock();
        __setDialProbeForTests(async () => false);
      }
    });

    test('a revival clears the mark and the next request dials again', async () => {
      recordDialTimeout(dialDeadKey(deadSandbox, 8000));
      recordDialTimeout(dialDeadKey(deadSandbox, 8000));
      clearDialDead(dialDeadKey(deadSandbox, 8000));
      const app = createProxyTestApp();
      const res = await app.request(`/v1/p/${deadSandbox}/8000/kortix/runtime/pending`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(res.status).toBe(200);
      expect(mockFetchCallCount).toBe(1);
    });

    test('a replayable POST fast-fails like a GET (only prompt deliveries and uploads keep the ladder)', async () => {
      // A plain POST is replayable — nothing reached the box, so the same
      // zero-dial give-up is safe. The non-replayable classes (prompt
      // delivery, upload, env-rpc) skip this gate entirely and keep today's
      // ladder and their own ambiguity guards.
      recordDialTimeout(dialDeadKey(deadSandbox, TEST_PORT));
      recordDialTimeout(dialDeadKey(deadSandbox, TEST_PORT));
      const restoreClock = stubHangingUpstreamAndSyncClock();
      try {
        const app = createProxyTestApp();
        // The GET confirms the mark (the harness probe stub answers
        // unreachable); the ladder ran to its give-up first.
        const get = await app.request(`/v1/p/${deadSandbox}/${TEST_PORT}/api/x`, {
          headers: { Authorization: 'Bearer test' },
        });
        expect(get.status).toBe(502);
        const dialsAfterGet = mockFetchCallCount;
        expect(dialsAfterGet).toBeGreaterThan(0);
        const res = await app.request(`/v1/p/${deadSandbox}/${TEST_PORT}/api/x`, {
          method: 'POST',
          headers: { Authorization: 'Bearer test' },
        });
        expect(res.status).toBe(502);
        expect(mockFetchCallCount).toBe(dialsAfterGet);
      } finally {
        restoreClock();
        __setDialProbeForTests(async () => false);
      }
    });

    // The reviewer's regression (2026-11-11): the connect timer bounds the
    // HEADER phase too, so a healthy-but-slow handler (a busy box answering
    // headers in >15 s) produces the same TimeoutError as a dead dial. Two of
    // those must NOT mark the port — the probe receives an answer from the
    // path (the one observable the provider edge passes through) and clears
    // the streak, so the next request dials normally.
    test('a healthy-but-slow handler never marks the port: the probe answers and clears the streak', async () => {
      // The e2e harness's beforeEach stubs the probe; this test needs the
      // probe to answer what the box's HTTP layer answers for a LIVE port.
      // A real fetch against a real Bun.serve would work, but the proxy's
      // fake clock replaces globalThis.setTimeout with a synchronous fake for
      // the whole test, which fires the real probe's budget timer instantly
      // and answers "no answer" for every target. So the probe stub here IS
      // the backend's answer: true = the path served a response.
      __setDialProbeForTests(async () => true);
      const restoreClock = stubHangingUpstreamAndSyncClock();
      try {
        const app = createProxyTestApp();
        const res = await app.request(`/v1/p/${deadSandbox}/${TEST_PORT}/`, {
          headers: { Authorization: 'Bearer test' },
        });
        // The probe proved the path answers; the streak cleared; the request
        // stopped after its second dial instead of a third against the
        // slow-but-alive upstream, and nothing was marked.
        expect(res.status).toBe(502);
        expect(mockFetchCallCount).toBe(2);
        // The next request dials normally: no fast-fail mark.
        const res2 = await app.request(`/v1/p/${deadSandbox}/${TEST_PORT}/`, {
          headers: { Authorization: 'Bearer test' },
        });
        expect(res2.status).toBe(502);
        expect(mockFetchCallCount).toBe(4);
      } finally {
        restoreClock();
        __setDialProbeForTests(async () => false);
      }
    });

    // The reviewer's regression (2026-11-12): the probe must not dial the
    // request's own route. Probing a hung route hangs WITH it, confirms the
    // mark, and every later read on the port — healthy or not — fails fast
    // with zero dials (a real server hung only /slow; /health served 200;
    // reads were still suppressed). The wiring dials the LIVENESS path with
    // the REAL probe, so a live box answers it (a fast 404 is an answer) and
    // its siblings keep being served; a box whose whole HTTP path is dead
    // hangs there too and still confirms (dial-dead.test.ts pins that one).
    test('one hung route never marks the port: the real probe dials the liveness path, siblings keep being served', async () => {
      __setDialProbeForTests(null); // the REAL probe — its target wiring is what's under test
      __setDialProbeBudgetForTests(1_000);
      const savedFetch = globalThis.fetch;
      const savedSetTimeout = globalThis.setTimeout;
      const answeredPaths: string[] = [];
      // The box's HTTP layer: /slow hangs forever; every other path — a
      // healthy sibling AND the liveness probe — answers from the same server.
      globalThis.fetch = ((url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        mockFetchCallCount += 1;
        const pathname = new URL(String(url)).pathname;
        if (pathname.endsWith('/slow')) {
          const signal = init?.signal;
          return new Promise<Response>((_resolve, reject) => {
            const abortWith = () =>
              reject(signal?.reason ?? new DOMException('proxy attempt connect timeout', 'TimeoutError'));
            if (signal?.aborted) {
              abortWith();
              return;
            }
            signal?.addEventListener('abort', abortWith);
          });
        }
        answeredPaths.push(pathname);
        return Promise.resolve(new Response('ok', { status: 200 }));
      }) as typeof globalThis.fetch;
      globalThis.setTimeout = ((callback: TimerHandler) => {
        if (typeof callback === 'function') callback();
        return 0;
      }) as typeof globalThis.setTimeout;
      try {
        const app = createProxyTestApp();
        // Two /slow connect timeouts form the candidate; the detached probe
        // settles while the ladder runs, then the give-up 502 arrives.
        const res = await app.request(`/v1/p/${deadSandbox}/${TEST_PORT}/slow`, {
          headers: { Authorization: 'Bearer test' },
        });
        expect(res.status).toBe(502);
        // Await the detached probe's verdict through the shared in-flight
        // handle (a no-op once settled): the confirmation must be in before
        // the sibling request reads the mark.
        await maybeProbeDialDeadCandidate(dialDeadKey(deadSandbox, TEST_PORT), { url: '', headers: {} });
        // The probe asked the liveness path — never the hung route.
        expect(answeredPaths.some((p) => p.endsWith(DIAL_LIVENESS_PATH))).toBe(true);
        // The healthy sibling is served: dialled, answered, no fast-fail mark.
        const healthy = await app.request(`/v1/p/${deadSandbox}/${TEST_PORT}/health`, {
          headers: { Authorization: 'Bearer test' },
        });
        expect(healthy.status).toBe(200);
      } finally {
        globalThis.fetch = savedFetch;
        globalThis.setTimeout = savedSetTimeout;
        __resetDialDeadForTests();
      }
    });
  });
});

describe('Preview proxy: no-trailing-slash', () => {
  test('/:sandboxId/:port without a trailing slash is proxied like the root', async () => {
    const app = createProxyTestApp();
    const res = await app.request(`/v1/p/sandbox-redirect-001/${TEST_PORT}`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(200);
    expect(mockFetchCalls[0]?.url).toBe('https://preview.platinum.test/proxy-url/');
  });
});

// A browser's /global/event stream that answers 200 and then never writes a
// byte is the signature of a stale cached ingress: no error status, so nothing
// invalidated it. The proxy counts the stream's bytes, and the next connect
// after a silent one re-resolves ingress instead of re-dialling the same dead
// address for the rest of the cache TTL.
describe('Preview proxy: SSE stall bypass', () => {
  async function connectAndDrain(sandbox: string): Promise<void> {
    const res = await createProxyTestApp().request(`/v1/p/${sandbox}/8000/global/event`, {
      headers: { Authorization: 'Bearer test' },
    });
    expect(res.status).toBe(200);
    await res.text();
  }

  test.each([
    ['a silent stream re-resolves ingress on the next connect', '', 2],
    ['a stream that delivered bytes keeps the cached ingress', 'data: {}\n\n', 1],
  ])('%s', async (_label, firstBody, resolutions) => {
    const sandbox = `sse-stall-${resolutions}`;
    mockFetchResponses = [
      { status: 200, body: firstBody, headers: { 'content-type': 'text/event-stream' } },
      { status: 200, body: 'data: {}\n\n', headers: { 'content-type': 'text/event-stream' } },
    ];
    await connectAndDrain(sandbox);
    await connectAndDrain(sandbox);
    expect(mockResolvedPreviewPorts).toHaveLength(resolutions);
  });
});

// The daemon's /kortix/runtime/* namespace negotiates compression with the
// client. The proxy fetches upstream with `decompress: false`, so it holds the
// raw compressed bytes: the daemon's `content-encoding` and `content-length`
// must reach the client with them, or no client can read the body.
describe('Preview proxy: upstream encoding on the daemon namespace', () => {
  test('the client negotiation reaches the daemon, and its encoded answer passes through labelled', async () => {
    mockFetchResponses = [
      {
        status: 200,
        body: 'gzip-bytes!!',
        headers: { 'content-encoding': 'gzip', 'content-length': '12' },
      },
    ];
    const res = await createProxyTestApp().request(
      `/v1/p/${TEST_SANDBOX_ID}/8000/kortix/runtime/messages/ses_root`,
      { headers: { Authorization: 'Bearer test', 'Accept-Encoding': 'gzip' } },
    );

    expect(mockFetchCalls[0]?.headers['accept-encoding']).toBe('gzip');
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-length')).toBe('12');
    expect(res.headers.get('x-kortix-upstream-encoding')).toBeNull();
  });
});

describe('Preview proxy: hop attribution when the provider never resolves', () => {
  test('an ingress that never resolved is the provider edge, not the box', async () => {
    mockResolveIngressError = new Error('provider API unavailable');
    const origSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: any) => fn()) as any;
    try {
      const res = await createProxyTestApp().request(`/v1/p/ingress-down-001/8000/kortix/health`, {
        headers: { Authorization: 'Bearer test' },
      });
      expect(res.status).toBe(502);
      expect(res.headers.get('X-Kortix-Proxy-Hop')).toBe('provider_ingress');
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
    expect(mockFetchCalls).toEqual([]);
  });
});

// A session-bound caller (a sandbox token) may reach only its OWN session's
// conversation. Every port that carries it is gated: the daemon (8000), both
// halves of opencode's port pair (4096/4097), and
// the static-file listener (3211), which reads that session's workspace.
// Ownership alone cannot separate end-users when every session of a wrapper
// shares one created_by.
describe('Preview proxy: per-session gate on every port', () => {
  const FOREIGN_SESSION = '99999999-9999-4999-8999-999999999999';

  // Pentest M-2: an app port serves that session's workspace too.
  test.each([8000, 4096, 4097, 3211, TEST_PORT])(
    'another session\'s caller is refused on port %p',
    async (port) => {
      const res = await createProxyTestApp().request(`/v1/p/session-gate-${port}/${port}/`, {
        headers: { Authorization: 'Bearer test', 'X-Test-Caller-Session': FOREIGN_SESSION },
      });
      expect(res.status).toBe(403);
      expect(mockFetchCalls).toEqual([]);
    },
  );

  test('the session\'s own caller is forwarded on the daemon port and an app port', async () => {
    const app = createProxyTestApp();
    const own = await app.request(`/v1/p/session-gate-own/8000/kortix/health`, {
      headers: { Authorization: 'Bearer test', 'X-Test-Caller-Session': mockDbSandbox.sessionId },
    });
    expect(own.status).toBe(200);

    const appPort = await app.request(`/v1/p/session-gate-app/${TEST_PORT}/`, {
      headers: { Authorization: 'Bearer test', 'X-Test-Caller-Session': mockDbSandbox.sessionId },
    });
    expect(appPort.status).toBe(200);
  });
});

describe('Preview proxy: dead daemon on a running box', () => {
  // KRTX-4438: a dead daemon on a running Platinum box answers every daemon-port
  // request with the edge's own 502. The first one starts the relaunch; it must
  // not wait for the next `/start` or reaper tick.
  const sendUpload = async (port: number) => {
    const res = await createProxyTestApp().request(`/v1/p/${TEST_SANDBOX_ID}/${port}/file/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test' },
      body: 'file-bytes',
    });
    // The relaunch request is fire-and-forget behind a dynamic import.
    await new Promise((r) => setTimeout(r, 20));
    return res;
  };

  test('an edge 502 on the daemon port asks for the dead-daemon relaunch', async () => {
    mockFetchResponses = [{ status: 502, body: 'bad gateway', headers: { 'x-pt-edge-verdict': 'port-refused' } }];
    await sendUpload(8000);
    expect(mockDaemonRepairRequests).toContain(mockDbSandbox.sandboxId);
  });

  test('a 502 the box served itself does not ask for a relaunch', async () => {
    mockFetchResponses = [{ status: 502, body: 'bad gateway', headers: { 'x-pt-edge-served': '1' } }];
    const res = await sendUpload(8000);
    expect(res.status).toBe(502);
    expect(mockDaemonRepairRequests).toEqual([]);
  });

  test("an edge 502 on a user's own app port does not ask for a relaunch", async () => {
    mockFetchResponses = [{ status: 502, body: 'bad gateway', headers: { 'x-pt-edge-verdict': 'port-refused' } }];
    await sendUpload(TEST_PORT);
    expect(mockDaemonRepairRequests).toEqual([]);
  });
});
