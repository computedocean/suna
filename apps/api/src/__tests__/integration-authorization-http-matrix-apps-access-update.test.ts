import { expect, mock } from 'bun:test';
import { apps, oauthAccessTokens, oauthClients, sessionLifecycleCommands } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';

// Keep approval settlement real; never deliver its resume command to a worker.
mock.module('../projects/session-lifecycle/drain', () => ({
  drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }),
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const operation = 'apps.access.update';
registerAuthorizationMatrix('apps-access-update', {
  [operation]: async cell => {
    const appId = crypto.randomUUID();
    const clientId = crypto.randomUUID();
    const tokenId = crypto.randomUUID();
    await db.insert(apps).values({ appId, accountId: cell.accountId, projectId: cell.projectId, slug: `matrix-${appId}`, name: 'Local policy fixture', routeKey: appId.replaceAll('-', '').slice(0, 16), accessMode: 'project', externalUrl: 'https://fixture.example.test', createdBy: cell.userId });
    await db.insert(oauthClients).values({ clientId, accountId: cell.accountId, appId, name: 'Synthetic viewer client', clientSecretHash: 'synthetic-fixture-hash' });
    // Only a stored synthetic row, never a usable bearer or a real App login.
    await db.insert(oauthAccessTokens).values({ id: tokenId, clientId, tokenHash: crypto.randomUUID(), userId: cell.userId, accountId: cell.accountId, expiresAt: new Date('2099-01-01') });
    const readPolicy = () => db.select({ mode: apps.accessMode, revision: apps.accessRevision, viewerTokenScope: apps.viewerTokenScope }).from(apps).where(eq(apps.appId, appId));
    const readToken = () => db.select({ revokedAt: oauthAccessTokens.revokedAt }).from(oauthAccessTokens).where(eq(oauthAccessTokens.id, tokenId));
    const unchanged = async () => {
      expect(await readPolicy()).toEqual([{ mode: 'project', revision: 1, viewerTokenScope: 'identity' }]);
      expect(await readToken()).toEqual([{ revokedAt: null }]);
    };
    const response = await cell.request(operation, { params: { appId }, body: { mode: 'private', viewer_token_scope: 'off' } });
    const allowed = cell.caller !== 'service-account' && cell.role !== 'none'
      && (cell.role !== 'member' || (cell.sessionCaller && cell.caller !== 'my-kortix'));
    let changed = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      await unchanged();
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        changed = cell.decision === 'approve' && allowed;
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : changed ? { state: 'ok', outcome: { upstream_status: 200 } }
            : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        expect(await db.select({ sessionId: sessionLifecycleCommands.sessionId, status: sessionLifecycleCommands.status, attempts: sessionLifecycleCommands.attempts }).from(sessionLifecycleCommands).where(eq(sessionLifecycleCommands.idempotencyKey, `approval-run:${id}`)))
          .toEqual(cell.decision === 'approve' ? [{ sessionId: cell.sessionId, status: 'queued', attempts: 0 }] : []);
      }
    } else {
      expect(response.status, `${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
      const body = await response.json();
      if (allowed) {
        changed = true;
        expect(body).toEqual({ mode: 'private', revision: 2, member_ids: [], group_ids: [], password_configured: false, viewer_token_scope: 'off' });
      } else expect(body.message ?? body.error).toEqual(expect.any(String));
    }
    if (changed) {
      expect(await readPolicy()).toEqual([{ mode: 'private', revision: 2, viewerTokenScope: 'off' }]);
      expect(await readToken()).toEqual([{ revokedAt: expect.any(Date) }]);
    } else await unchanged();
  },
});
