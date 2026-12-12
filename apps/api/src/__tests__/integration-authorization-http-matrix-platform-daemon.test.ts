import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('platform-daemon', {
  'platform.egress_pin.set': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('platform.egress_pin.set');
    expect(response.status).toBe(cell.sessionCaller ? 204 : 403);
    if (!cell.sessionCaller) expect(await response.json()).toEqual({ error: 'egress-pin requires a sandbox token' });
    else expect(await response.text()).toBe(''); // No forwarded address: an authorized inert call.
  },
  'platform.boot_timeline.relay': async (cell: AuthorizationMatrixCell) => {
    // An initial-prompt-delivered mark makes the fixture a completed boot; it
    // never asks the delivery recovery path to send a prompt or start a box.
    const response = await cell.request('platform.boot_timeline.relay', {
      body: { session_id: cell.sessionId ?? crypto.randomUUID(), timeline: [{ label: 'initial-prompt-delivered', atMs: 1 }] },
    });
    expect(response.status).toBe(cell.sessionCaller ? 200 : 403);
    expect(await response.json()).toEqual(cell.sessionCaller ? { ok: true } : { error: 'boot-timeline requires a sandbox token' });
  },
});
