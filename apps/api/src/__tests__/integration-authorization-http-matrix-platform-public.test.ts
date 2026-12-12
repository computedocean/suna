import { expect } from 'bun:test';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// These deployment facts are intentionally public, not workspace data. Agent
// policies cannot turn their unauthenticated reads into workspace operations.
async function publicRead(cell: AuthorizationMatrixCell, operation: string, expected: object) {
  for (const credential of [undefined, '']) {
    const response = await cell.request(operation, { credential });
    expect(response.status, `${operation}/${cell.caller}/${cell.policy}`).toBe(200);
    expect(await response.json()).toMatchObject(expected);
  }
}

registerAuthorizationMatrix('platform-public', {
  'platform.get': async (cell: AuthorizationMatrixCell) => {
    await publicRead(cell, 'platform.get', { ok: true, message: 'platform' });
  },
  'platform.regions.list': async (cell: AuthorizationMatrixCell) => {
    await publicRead(cell, 'platform.regions.list', {
      regions: expect.arrayContaining([expect.objectContaining({ id: 'eu', name: expect.any(String) })]),
      default: expect.stringMatching(/^(eu|us)$/),
    });
  },
  'platform.sandbox_version.get': async (cell: AuthorizationMatrixCell) => {
    const version = config.SANDBOX_VERSION_OVERRIDE || 'none';
    await publicRead(cell, 'platform.sandbox_version.get', { version, channel: version === 'none' ? 'none' : expect.stringMatching(/^(stable|dev)$/) });
  },
  'system.status.get': async (cell: AuthorizationMatrixCell) => {
    await publicRead(cell, 'system.status.get', { maintenanceNotice: { enabled: false }, technicalIssue: { enabled: false }, updatedAt: expect.any(String) });
  },
  'system.maintenance.get': async (cell: AuthorizationMatrixCell) => {
    await publicRead(cell, 'system.maintenance.get', { level: 'none', title: '', message: '', affectedServices: [] });
    const response = await cell.request('system.maintenance.get');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('etag')).toBeTruthy();
  },
  'system.health.get': async (cell: AuthorizationMatrixCell) => {
    await publicRead(cell, 'system.health.get', { status: 'ok', service: 'kortix-api', timestamp: expect.any(String) });
  },
  'system.health.get_unversioned': async (cell: AuthorizationMatrixCell) => {
    await publicRead(cell, 'system.health.get_unversioned', { status: 'ok', service: 'kortix-api', timestamp: expect.any(String) });
  },
  'system.health.live': async (cell: AuthorizationMatrixCell) => {
    await publicRead(cell, 'system.health.live', { status: 'ok', event_loop_lag_ms: expect.any(Number) });
  },
});
