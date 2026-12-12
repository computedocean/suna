import { expect } from 'bun:test';
import { projectSessionPublicShares, sessionSandboxes } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { publicShareToken, publicShareTokenHash } from '../shared/session-public-shares';
import { seedSession } from './helpers/integration-fixtures';

import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// A share's metadata is public by token, not by the visitor's account role.
// Seed only local rows: never publish a link, start a box or proxy content.
registerAuthorizationMatrix('apps-preview', {
  'preview.public_shares.get': async cell => {
    const sessionId = await seedSession({ account_id: cell.accountId, project_id: cell.projectId }, cell.userId);
    await db.insert(sessionSandboxes).values({ sandboxId: sessionId, sessionId, projectId: cell.projectId, accountId: cell.accountId, externalId: `fixture-${sessionId}`, status: 'active' });
    const shareId = crypto.randomUUID();
    const token = publicShareToken(shareId);
    await db.insert(projectSessionPublicShares).values({ shareId, tokenHash: publicShareTokenHash(token), sessionId, projectId: cell.projectId, accountId: cell.accountId, resourceType: 'preview', label: 'Local fixture', port: 3000, path: '/', mode: 'view' });
    const response = await cell.request('preview.public_shares.get', { params: { token } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ share: { share_id: shareId, session_id: sessionId, project_id: cell.projectId, resource_type: 'preview', label: 'Local fixture', port: 3000, mode: 'view', allow_websocket: false } });
    const stored = () => db.select({ revoked: projectSessionPublicShares.revokedAt, lastUsed: projectSessionPublicShares.lastUsedAt }).from(projectSessionPublicShares).where(eq(projectSessionPublicShares.shareId, shareId));
    expect(await stored()).toEqual([{ revoked: null, lastUsed: null }]);
    await db.update(projectSessionPublicShares).set({ revokedAt: new Date('2026-01-01') }).where(eq(projectSessionPublicShares.shareId, shareId));
    const revoked = await cell.request('preview.public_shares.get', { params: { token } });
    expect(revoked.status).toBe(410);
    expect(await revoked.json()).toEqual({ error: 'Share link revoked' });
    const absent = await cell.request('preview.public_shares.get', { params: { token: publicShareToken(crypto.randomUUID()) } });
    expect(absent.status).toBe(404);
    expect(await absent.json()).toEqual({ error: 'Share link not found' });
  },
});
