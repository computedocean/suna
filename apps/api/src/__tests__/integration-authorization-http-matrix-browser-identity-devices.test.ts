import { expect } from 'bun:test';
import { sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('browser-identity-devices', {
  'me.devices.list': async (cell: AuthorizationMatrixCell) => {
    const refused = await cell.request('me.devices.list');
    expect(refused.status).toBe(403);
    if (cell.caller !== 'person') return;
    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected local browser sign-in');
    const response = await cell.request('me.devices.list', { credential: signIn.token });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]).toMatchObject({ session_id: signIn.sessionId, current: true, user_agent: null, ip: null });
    expect(Number.isNaN(Date.parse(body.devices[0].signed_in_at))).toBe(false);
  },
  'me.devices.delete': async (cell: AuthorizationMatrixCell) => {
    const target = crypto.randomUUID();
    await db.execute(sql`insert into auth.sessions (id, user_id, created_at, updated_at) values (${target}::uuid, ${cell.userId}::uuid, now(), now())`);
    const rows = () => db.execute(sql`select id from auth.sessions where id = ${target}::uuid`);
    const refused = await cell.request('me.devices.delete', { params: { sessionId: target } });
    expect(refused.status).toBe(403);
    expect(await rows()).toHaveLength(1);
    if (cell.caller !== 'person') return;
    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected local browser sign-in');
    const response = await cell.request('me.devices.delete', { params: { sessionId: target }, credential: signIn.token });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(await rows()).toHaveLength(0);
    const current = await db.execute(sql`select id from auth.sessions where id = ${signIn.sessionId}::uuid`);
    expect(current).toHaveLength(1);
  },
}, { browserAuth: true });
