import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('browser-identity-profile', {
  'auth.user.get': async (cell: AuthorizationMatrixCell) => {
    const refused = await cell.request('auth.user.get');
    expect(refused.status).toBe(cell.sessionCaller ? 403 : 401);
    if (cell.caller !== 'person') return;
    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected local browser sign-in');
    const response = await cell.request('auth.user.get', { credential: signIn.token });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.user.id).toBe(cell.userId);
    expect(body.user.email).toBe(signIn.email);
    expect(body.user.aud).toBe('authenticated');
    expect(body).not.toHaveProperty('access_token');
  },
  'auth.user.update': async (cell: AuthorizationMatrixCell) => {
    const data = { display_name: `Synthetic ${cell.role}`, language: 'en' };
    const refused = await cell.request('auth.user.update', { body: { data } });
    expect(refused.status).toBe(cell.sessionCaller ? 403 : 401);
    if (cell.caller !== 'person') return;
    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected local browser sign-in');
    const response = await cell.request('auth.user.update', { body: { data }, credential: signIn.token });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.user.id).toBe(cell.userId);
    expect(body.user.user_metadata).toMatchObject(data);
    const read = await cell.request('auth.user.get', { credential: signIn.token });
    expect(read.status).toBe(200);
    expect((await read.json()).user.user_metadata).toMatchObject(data);
  },
}, { browserAuth: true });
