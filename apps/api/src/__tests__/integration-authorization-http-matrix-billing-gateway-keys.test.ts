import { expect } from 'bun:test';
import { gatewayApiKeys } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('billing-gateway-keys', Object.fromEntries(['gateway.keys.create', 'gateway.keys.list', 'gateway.keys.delete'].map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const [key] = await db.insert(gatewayApiKeys).values({ accountId: cell.accountId, projectId: cell.projectId, name: 'Synthetic key', keyPrefix: 'fixture', secretKeyHash: 'inert-nonmatching-hash', createdBy: cell.userId }).returning({ id: gatewayApiKeys.keyId });
    if (!key) throw new Error('Missing local key fixture');
    const stored = () => db.select({ id: gatewayApiKeys.keyId, status: gatewayApiKeys.status, name: gatewayApiKeys.name }).from(gatewayApiKeys).where(eq(gatewayApiKeys.projectId, cell.projectId));
    try {
      const response = await cell.request(operation, operation.endsWith('.create') ? { body: { name: 'Matrix new key' } } : operation.endsWith('.delete') ? { params: { keyId: key.id } } : {});
      if (cell.sessionCaller && operation.endsWith('.create')) {
        expect(response.status).toBe(403);
        const body = await response.json();
        if (cell.caller === 'my-kortix' && cell.role === 'none') expect(body).toMatchObject({ code: 'workspace_access_denied' });
        else expect(JSON.stringify(body)).toContain('agent_human_only_action');
        expect(await stored()).toEqual([{ id: key.id, status: 'active', name: 'Synthetic key' }]);
        return;
      }
      let ran = false;
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      } else if (cell.sessionCaller) {
        const id = await cell.approvalId(response, operation);
        expect(await stored()).toEqual([{ id: key.id, status: 'active', name: 'Synthetic key' }]);
        expect((await cell.resolve(id, 'approve', cell.token)).status).toBe(403);
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          ran = ['owner', 'manager'].includes(cell.role) && cell.decision === 'approve';
          expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : ran
            ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }
            : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
          await cell.runHeldCall(id);
        }
      } else {
        ran = cell.caller === 'person' && ['owner', 'manager'].includes(cell.role);
        expect(response.status).toBe(ran ? 200 : 403);
        if (ran) {
          const body = await response.json();
          if (operation.endsWith('.create')) {
            expect(body).toMatchObject({ name: 'Matrix new key', key_id: expect.any(String), key_prefix: expect.any(String) });
            // Assert only shape, never print the local minted secret into evidence.
            expect(typeof body.secret_key === 'string').toBe(true);
          } else if (operation.endsWith('.list')) expect(body).toMatchObject({ keys: [expect.objectContaining({ key_id: key.id, name: 'Synthetic key' })] });
          else expect(body).toEqual({ ok: true });
        }
      }
      const rows = await stored();
      if (ran && operation.endsWith('.create')) expect(rows.map(row => row.name).sort()).toEqual(['Matrix new key', 'Synthetic key']);
      else expect(rows).toEqual([{ id: key.id, status: ran && operation.endsWith('.delete') ? 'revoked' : 'active', name: 'Synthetic key' }]);
    } finally { await db.delete(gatewayApiKeys).where(eq(gatewayApiKeys.projectId, cell.projectId)); }
  },
])));
