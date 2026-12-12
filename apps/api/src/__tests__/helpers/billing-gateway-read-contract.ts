import { expect } from 'bun:test';
import type { AuthorizationMatrixCell } from './authorization-http-matrix';

export async function assertBillingGatewayRead(cell: AuthorizationMatrixCell, operation: string, output: object) {
  const response = await cell.request(operation);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny'
        ? { state: 'cancelled' } : { state: 'ok', outcome: { upstream_status: 200 } });
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account' || (operation === 'llm_catalog.get' && ['named-agent', 'child', 'cron'].includes(cell.caller));
    expect(response.status, `${operation}/${cell.caller}/${cell.role}`).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject(output);
  }
}
