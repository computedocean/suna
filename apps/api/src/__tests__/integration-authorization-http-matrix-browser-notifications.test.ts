import { expect } from 'bun:test';
import { pushDeviceTokens } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const operation = 'notifications.device_tokens.create';

registerAuthorizationMatrix('browser-notifications', {
  [operation]: async (cell) => {
    const token = `ExpoPushToken[${crypto.randomUUID()}]`;
    const body = { device_token: token, device_type: 'ios', preferences: { play_sound: false } };
    const rows = () => db.select().from(pushDeviceTokens).where(eq(pushDeviceTokens.token, token));
    const refused = await cell.request(operation, { body });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: true, status: 403 });
    expect(await rows()).toEqual([]);
    if (cell.caller !== 'person') return;

    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected a local browser sign-in');
    const response = await cell.request(operation, { body, credential: signIn.token });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, message: 'Device token registered' });
    expect(await rows()).toMatchObject([{
      token, userId: cell.userId, platform: 'ios', provider: 'expo', playSound: false, authSessionId: signIn.sessionId,
    }]);
  },
}, { browserAuth: true });
