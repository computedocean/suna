import { afterAll, beforeAll, expect } from 'bun:test';
import { chromeConnections } from '@kortix/db';
import { eq, inArray } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const previous = config.KORTIX_CHROME_ENABLED;
beforeAll(() => { config.KORTIX_CHROME_ENABLED = true; });
afterAll(() => { config.KORTIX_CHROME_ENABLED = previous; });

type Operation = 'chrome.connections.list' | 'chrome.connections.update' | 'chrome.connections.delete';

async function check(cell: AuthorizationMatrixCell, operation: Operation) {
  const id = crypto.randomUUID();
  const otherId = crypto.randomUUID();
  const rows = (chromeId: string) => db.select().from(chromeConnections).where(eq(chromeConnections.chromeId, chromeId));
  await db.insert(chromeConnections).values([
    { chromeId: id, userId: cell.userId, accountId: cell.accountId, name: 'My offline browser', brand: 'chrome', os: 'linux', tabScope: 'own', updatedAt: new Date('2000-01-01T00:00:00Z') },
    { chromeId: otherId, userId: crypto.randomUUID(), accountId: cell.accountId, name: 'Another offline browser', brand: 'chrome', os: 'linux' },
  ]);
  const list = operation === 'chrome.connections.list';
  const update = operation === 'chrome.connections.update';
  const input = list ? {} : { params: { id }, ...(update ? { body: { name: 'Renamed browser', accessMode: 'ask' } } : {}) };
  try {
    const [before] = await rows(id);
    const [otherBefore] = await rows(otherId);
    if (!before || !otherBefore) throw new Error('Missing seeded offline browser');
    const unauthenticated = await cell.request(operation, { ...input, credential: '' });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });
    expect(await rows(id)).toEqual([before]);
    expect(await rows(otherId)).toEqual([otherBefore]);
    const response = await cell.request(operation, input);
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject(list ? { code: 'operation_not_for_agents', operation } : { code: 'credential_fence_refused' });
    } else if (cell.caller === 'service-account') {
      expect(response.status).toBe(list ? 200 : 404);
      if (list) expect(await response.json()).toEqual([]);
      else expect(await response.json()).toMatchObject({ code: 'chrome_not_found' });
    } else if (list) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([expect.objectContaining({ id, name: 'My offline browser', online: false, activeSessions: [] })]);
    } else if (update) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id, name: 'Renamed browser', accessMode: 'ask', tabScope: before.tabScope, online: false });
      const after = await rows(id);
      expect(after).toEqual([{ ...before, name: 'Renamed browser', accessMode: 'ask', updatedAt: expect.any(Date) }]);
      expect(after[0]?.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    } else {
      expect(response.status).toBe(204);
      expect(await response.text()).toBe('');
      expect(await rows(id)).toEqual([expect.objectContaining({ chromeId: id, revokedAt: expect.any(Date) })]);
    }
    if (list || cell.caller !== 'person') expect(await rows(id)).toEqual([before]);
    expect(await rows(otherId)).toEqual([otherBefore]);
  } finally {
    await db.delete(chromeConnections).where(inArray(chromeConnections.chromeId, [id, otherId]));
  }
}

registerAuthorizationMatrix('platform-chrome-owned', {
  'chrome.connections.list': cell => check(cell, 'chrome.connections.list'),
  'chrome.connections.update': cell => check(cell, 'chrome.connections.update'),
  'chrome.connections.delete': cell => check(cell, 'chrome.connections.delete'),
});
