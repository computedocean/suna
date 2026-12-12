import { expect } from 'bun:test';
import { accountSessionActivity } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { accountAdmin, assertIamOperation } from './helpers/authorization-http-matrix-iam';

registerAuthorizationMatrix('iam-session-revoke', { 'iam.sessions.revoke': async (cell) => {
  const sessionId = crypto.randomUUID();
  const time = new Date('2026-01-01T00:00:00.000Z');
  await db.insert(accountSessionActivity).values({ accountId: cell.accountId, userId: cell.userId,
    sessionId, firstSeenAt: time, lastSeenAt: time });
  try {
    const applied = await assertIamOperation(cell, 'iam.sessions.revoke', { params: { sessionId }, body: {} }, {
      allowed: accountAdmin(cell), output: { revoked: true },
    });
    const [stored] = await db.select({ revokedAt: accountSessionActivity.revokedAt, reason: accountSessionActivity.revokedReason,
      actor: accountSessionActivity.revokedBy, firstSeen: accountSessionActivity.firstSeenAt, lastSeen: accountSessionActivity.lastSeenAt })
      .from(accountSessionActivity).where(eq(accountSessionActivity.sessionId, sessionId));
    expect(stored).toEqual({ firstSeen: time, lastSeen: time, ...(applied
      ? { revokedAt: expect.any(Date), reason: 'admin', actor: cell.userId }
      : { revokedAt: null, reason: null, actor: null }) });
  } finally {
    await db.delete(accountSessionActivity).where(eq(accountSessionActivity.sessionId, sessionId));
  }
} });
