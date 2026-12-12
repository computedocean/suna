import { expect } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { webPushSubscriptions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const operation = 'notifications.web_push.subscriptions.create';
const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const point = publicKey.export({ format: 'der', type: 'spki' }).subarray(-65).toString('base64url');

registerAuthorizationMatrix('browser-web-push', {
  [operation]: async (cell) => {
    // A provider-shaped address and valid synthetic keys; registration only
    // persists the subscription and never sends a push or contacts this URL.
    const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;
    const body = { endpoint, keys: { p256dh: point, auth: Buffer.alloc(16, 7).toString('base64url') } };
    const rows = () => db.select().from(webPushSubscriptions).where(eq(webPushSubscriptions.endpoint, endpoint));
    const refused = await cell.request(operation, { body });
    expect(refused.status).toBe(403);
    const refusal = await refused.json();
    expect(refusal).toMatchObject({ error: true, status: 403 });
    if (cell.sessionCaller) expect(refusal).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
    else expect(refusal.message).toMatch(cell.caller === 'person' ? /browser sign-in/ : /signed-in user/);
    expect(await rows()).toEqual([]);
    if (cell.caller !== 'person') return;

    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected a local browser sign-in');
    const invalid = await cell.request(operation, { body: { ...body, keys: { ...body.keys, p256dh: 'invalid' } }, credential: signIn.token });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ code: 'invalid_keys' });
    expect(await rows()).toEqual([]);
    const response = await cell.request(operation, { body, credential: signIn.token });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(await rows()).toMatchObject([{
      endpoint, userId: cell.userId, authSessionId: signIn.sessionId,
      p256dh: body.keys.p256dh, auth: body.keys.auth, aal: 'aal1',
    }]);
    // The same browser may refresh the registration without creating a
    // duplicate or dropping its sign-in binding.
    expect((await cell.request(operation, { body, credential: signIn.token })).status).toBe(200);
    expect(await rows()).toHaveLength(1);
  },
}, { browserAuth: true });
