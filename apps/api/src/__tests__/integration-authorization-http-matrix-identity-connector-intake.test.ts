import { expect, mock } from 'bun:test';
import { connectorConnections, connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import type { ConnectorRouterDeps } from '../connectors/router-contract';
import { mintSetupLink, resolveSetupLink } from '../setup-links/token';
import { db } from '../shared/db';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// The connector catalog and hosted transport are synthetic, never external.
const provider = await import('../connectors/composio');
mock.module('../connectors/composio', () => ({ ...provider, composioConfigured: () => true, composioToolkitLogo: async () => null }));
const deps = await import('../connectors/db-deps');
const slug = 'synthetic-intake';
const name = 'Synthetic setup connector';
const label = 'Synthetic member account';
const app = 'synthetic_mail';
const icon = 'https://example.test/icon.png';
const connectedAs = 'synthetic@example.test';
const create = 'connect_requests.create';
const read = 'setup_links.connector.get';
const start = 'setup_links.connector.start';
const finalize = 'setup_links.connector.finalize';
let nextClient = 0;
// Independent synthetic clients model separate callers in the in-process app.
const headers = () => {
  const index = nextClient++;
  return { 'x-real-ip': `198.18.${Math.floor(index / 254)}.${index % 254 + 1}` };
};
const started: Parameters<NonNullable<ConnectorRouterDeps['connectorConnect']>>[] = [];
const finalized: Parameters<NonNullable<ConnectorRouterDeps['connectorFinalize']>>[] = [];
mock.module('../connectors/db-deps', () => ({ ...deps, dbConnectorRouterDeps: { ...deps.dbConnectorRouterDeps,
  connectorConnect: async (...args: Parameters<NonNullable<ConnectorRouterDeps['connectorConnect']>>) => {
    started.push(args);
    // Normal no-auth provider response: no detached provider poll is scheduled.
    return { connected: true, isNoAuth: true, provider: 'composio' };
  },
  connectorFinalize: async (...args: Parameters<NonNullable<ConnectorRouterDeps['connectorFinalize']>>) => {
    finalized.push(args);
    return { connected: true, connectedAs, provider: 'composio' };
  },
} }));
// replica-local: the real HTTP executor's decoded synthetic metadata stays in this test process.
// Approved response previews intentionally omit the opaque link.
const approvedLinks = new Map<string, ReturnType<typeof resolveSetupLink>>();
const inProcess = await import('../shared/in-process-caller');
const { runInProcess } = inProcess;
mock.module('../shared/in-process-caller', () => ({ ...inProcess,
  runInProcess: async (...args: Parameters<typeof runInProcess>) => {
    const response = await runInProcess(...args);
    const [request, caller] = args;
    if (caller.approvedExecutionId && response.ok && new URL(request.url).pathname.endsWith('/connect-requests')) {
      const { url } = await response.clone().json();
      approvedLinks.set(caller.approvedExecutionId, resolveSetupLink(linkToken(url)));
    }
    return response;
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

function linkToken(url: unknown) {
  const path = typeof url === 'string' ? URL.parse(url)?.pathname : undefined;
  return path?.startsWith('/connect/') ? path.split('/').at(-1) : undefined;
}

async function connector(cell: AuthorizationMatrixCell) {
  const [existing] = await db.select({ id: connectors.connectorId }).from(connectors)
    .where(and(eq(connectors.projectId, cell.projectId), eq(connectors.slug, slug)));
  if (existing) return existing.id;
  const [row] = await db.insert(connectors).values({
    accountId: cell.accountId, projectId: cell.projectId, slug, name,
    providerType: 'composio', config: { app, icon_url: icon },
  }).returning({ id: connectors.connectorId });
  if (!row) throw new Error('Expected the synthetic connector');
  return row.id;
}

const issue = (cell: AuthorizationMatrixCell, uid: string | null = cell.userId) => mintSetupLink(cell.projectId, {
  kind: 'connector', slug, app, owner: 'me', label, uid,
});

registerAuthorizationMatrix('identity-connector-intake', {
  [create]: async cell => {
    await connector(cell);
    const response = await cell.request(create, { body: { slug, label, owner: 'me' } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: create });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, create);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const link = approvedLinks.get(id);
        approvedLinks.delete(id);
        if (cell.decision === 'deny') {
          expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
          expect(link).toBeUndefined();
        } else {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
          expect(link).toMatchObject({ ok: true, projectId: cell.projectId, payload: { kind: 'connector', slug, app, label, owner: 'me', uid: cell.userId, sid: cell.sessionId } });
        }
      }
    } else {
      const allowed = cell.caller !== 'service-account' && cell.role !== 'none';
      expect(response.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        const body = await response.json();
        expect(body).toMatchObject({ kind: 'connector', slug, app, label, owner: 'me' });
        const href = new URL(body.url);
        expect(href.pathname.startsWith('/connect/')).toBe(true);
        expect(resolveSetupLink(linkToken(body.url))).toMatchObject({
          ok: true, projectId: cell.projectId,
          payload: { kind: 'connector', slug, app, label, owner: 'me', uid: cell.userId, sid: cell.sessionId },
        });
        const resolved = await cell.request(read, { params: { token: href.pathname.split('/').at(-1) ?? '' }, headers: headers() });
        expect(resolved.status).toBe(200);
        expect(await resolved.json()).toMatchObject({ project_id: cell.projectId, slug, app, label, owner: 'me' });
      }
    }
  },
  [read]: async cell => {
    const issued = issue(cell);
    const response = await cell.request(read, { params: { token: issued.token }, headers: headers() });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      kind: 'connector', project_id: cell.projectId, label, owner: 'me', slug, app, name,
      icon_url: icon, connected: false, expires_at: new Date(issued.expiresAt).toISOString(),
    });
  },
  [start]: async cell => {
    const before = started.length;
    const client = headers();
    const denied = await cell.request(start, { params: { token: issue(cell, null).token }, headers: client });
    expect(denied.status).toBe(409);
    expect(started).toHaveLength(before);
    const response = await cell.request(start, { params: { token: issue(cell).token }, headers: client });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connect_url: null, connected: true, already_connected: false });
    expect(started.slice(before)).toEqual([[cell.projectId, slug, cell.userId, undefined, null, 'me']]);
  },
  [finalize]: async cell => {
    const connectorId = await connector(cell);
    const base = { accountId: cell.accountId, projectId: cell.projectId, connectorId, ownerType: 'member' as const, label };
    const [own, other] = await db.insert(connectorConnections).values([
      { ...base, ownerId: cell.userId }, { ...base, ownerId: crypto.randomUUID() },
    ]).returning({ id: connectorConnections.connectionId });
    if (!own || !other) throw new Error('Expected isolated connector accounts');
    const params = { token: issue(cell).token };
    const before = finalized.length;
    const client = headers();
    expect((await cell.request(finalize, { params, headers: client, body: { connection_id: other.id } })).status).toBe(403);
    expect(finalized).toHaveLength(before);
    const response = await cell.request(finalize, { params, headers: client, body: { connection_id: own.id } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ connected: true, connected_as: connectedAs, connection_id: own.id, label });
    expect(finalized.slice(before)).toEqual([[cell.projectId, slug, cell.userId, { connectionId: own.id }, 'me']]);
  },
});
