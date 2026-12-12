import { afterAll, beforeAll, expect } from 'bun:test';
import { chromeAttachments, chromeConnections } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const previous = config.KORTIX_CHROME_ENABLED;
beforeAll(() => { config.KORTIX_CHROME_ENABLED = true; });
afterAll(() => { config.KORTIX_CHROME_ENABLED = previous; });

registerAuthorizationMatrix('platform-chrome-release', {
  'chrome.release': async (cell) => {
    const operation = 'chrome.release';
    const chromeId = crypto.randomUUID();
    const attachmentId = crypto.randomUUID();
    const sessionId = cell.sessionId ?? crypto.randomUUID();
    const rows = () => db.select().from(chromeAttachments).where(eq(chromeAttachments.attachmentId, attachmentId));
    const browser = () => db.select().from(chromeConnections).where(eq(chromeConnections.chromeId, chromeId));
    const input = { body: { attachmentId } };
    await db.insert(chromeConnections).values({ chromeId, userId: cell.userId, accountId: cell.accountId, name: 'Offline fixture', brand: 'chrome', os: 'linux' });
    try {
      await db.insert(chromeAttachments).values({ attachmentId, chromeId, userId: cell.userId, projectId: cell.projectId, sessionId,
        status: 'granted', updatedAt: new Date('2000-01-01T00:00:00Z') });
      const browserBefore = await browser();
      const [before] = await rows();
      if (!before) throw new Error('Missing fixture attachment');
      const anonymous = await cell.request(operation, { ...input, credential: '' });
      expect(anonymous.status).toBe(401);
      expect(await anonymous.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });
      expect(await rows()).toEqual([before]);
      const result = await cell.request(operation, input);
      if (cell.sessionCaller) {
        expect(result.status).toBe(204);
        expect(await result.text()).toBe('');
        const after = await rows();
        expect(after).toEqual([{ ...before, status: 'ended', endReason: 'released', updatedAt: expect.any(Date) }]);
        expect(after[0]?.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
      } else {
        expect(result.status).toBe(403);
        expect(await result.json()).toEqual({ error: 'browser release requires a session sandbox token' });
        expect(await rows()).toEqual([before]);
      }
      expect(await browser()).toEqual(browserBefore);
    } finally {
      // The local browser row owns its single synthetic attachment by FK cascade.
      await db.delete(chromeConnections).where(eq(chromeConnections.chromeId, chromeId));
    }
  },
});
