import { expect } from 'bun:test';
import { notifications, notificationPreferences, pushDeviceTokens, webPushSubscriptions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { resetRateLimiters } from '../middleware/rate-limit';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const operations = ['notifications.list', 'notifications.mark_read', 'notifications.preferences.get', 'notifications.preferences.update', 'notifications.device_tokens.delete', 'notifications.device_tokens.release', 'notifications.web_push.key.get', 'notifications.web_push.subscriptions.delete'];

registerAuthorizationMatrix('channels-notifications', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  // Each cell is an independent caller, not one IP exhausting the public
  // sign-out bucket. The route's limiter is tested in notifications/routes.test.ts.
  resetRateLimiters();
  const notificationId = crypto.randomUUID();
  const token = `ExponentPushToken[${crypto.randomUUID()}]`;
  const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;
  await db.insert(notifications).values({ notificationId, userId: cell.userId, accountId: cell.accountId, projectId: cell.projectId, kind: 'channel_failed', title: 'Synthetic delivery', body: 'Fixture only' });
  await db.insert(notificationPreferences).values({ userId: cell.userId, settings: { kinds: { question: { push: false, email: false } } } });
  await db.insert(pushDeviceTokens).values({ token, userId: cell.userId, platform: 'ios', provider: 'expo' });
  await db.insert(webPushSubscriptions).values({ endpoint, userId: cell.userId, p256dh: 'fixture-key', auth: 'fixture-auth', authSessionId: crypto.randomUUID(), aal: 'aal1' });
  const input = operation === 'notifications.mark_read' ? { body: { ids: [notificationId] } }
    : operation === 'notifications.preferences.update' ? { body: { kinds: { question: { push: true } } } }
    : operation === 'notifications.device_tokens.delete' ? { params: { token } }
    : operation === 'notifications.device_tokens.release' ? { body: { device_token: token } }
    : operation === 'notifications.web_push.subscriptions.delete' ? { query: { endpoint } } : {};
  const response = await cell.request(operation, input);
  const allowed = operation === 'notifications.device_tokens.release' || cell.caller === 'person';
  expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(allowed ? 200 : 403);
  const output = await response.json();
  if (!allowed) {
    if (cell.sessionCaller) expect(output).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    else expect(output.message).toMatch(/signed-in user/);
  } else {
    if (operation === 'notifications.list') expect(output).toMatchObject(cell.role === 'none'
      ? { notifications: [], unread_count: 0, next_before: null }
      : { notifications: [expect.objectContaining({ id: notificationId, title: 'Synthetic delivery', body: 'Fixture only', project_id: cell.projectId, read: false })], unread_count: 1, next_before: null });
    if (operation === 'notifications.mark_read') expect(output).toMatchObject({ updated: cell.role === 'none' ? 0 : 1, unread_count: 0 });
    if (operation.startsWith('notifications.preferences.')) expect(output).toMatchObject({ kinds: { question: { push: operation.endsWith('update'), email: false } }, hidden_kinds: [] });
    if (operation === 'notifications.device_tokens.delete') expect(output).toEqual({ success: true, deleted: true });
    if (operation === 'notifications.device_tokens.release') expect(output).toEqual({ ok: true });
    if (operation === 'notifications.web_push.subscriptions.delete') expect(output).toEqual({ deleted: true });
    if (operation === 'notifications.web_push.key.get') expect(output).toEqual({ public_key: expect.stringMatching(/^[A-Za-z0-9_-]{87}$/) });
  }
  const [storedNotification] = await db.select().from(notifications).where(eq(notifications.notificationId, notificationId));
  expect(storedNotification?.readAt !== null).toBe(operation === 'notifications.mark_read' && allowed);
  const [preferences] = await db.select().from(notificationPreferences).where(eq(notificationPreferences.userId, cell.userId));
  expect(preferences?.settings).toEqual({ kinds: { question: { push: operation === 'notifications.preferences.update' && allowed, email: false } } });
  expect(await db.select().from(pushDeviceTokens).where(eq(pushDeviceTokens.token, token))).toHaveLength(allowed && operation.startsWith('notifications.device_tokens.') ? 0 : 1);
  expect(await db.select().from(webPushSubscriptions).where(eq(webPushSubscriptions.endpoint, endpoint))).toHaveLength(allowed && operation === 'notifications.web_push.subscriptions.delete' ? 0 : 1);
  await db.delete(notifications).where(eq(notifications.notificationId, notificationId));
  await db.delete(notificationPreferences).where(eq(notificationPreferences.userId, cell.userId));
  await db.delete(pushDeviceTokens).where(eq(pushDeviceTokens.token, token));
  await db.delete(webPushSubscriptions).where(eq(webPushSubscriptions.endpoint, endpoint));
}])));
