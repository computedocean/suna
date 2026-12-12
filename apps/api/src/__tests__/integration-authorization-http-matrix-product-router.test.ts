import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('product-router', {
  'router.health.get': async (cell: AuthorizationMatrixCell) => {
    // This internal readiness route is intentionally public. There is no fabricated forbidden principal.
    for (const credential of [cell.token, '']) {
      const response = await cell.request('router.health.get', { credential });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(Number.isFinite(Date.parse(body.timestamp))).toBe(true);
      expect(body).toMatchObject({ status: 'ok', service: 'kortix-router', timestamp: expect.any(String) });
    }
  },
});
