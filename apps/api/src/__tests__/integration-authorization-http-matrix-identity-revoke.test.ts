import { expect } from 'bun:test';
import { accountTokens } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { createAccountToken } from '../repositories/account-tokens';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('identity-revoke', Object.fromEntries(['accounts.tokens.delete', 'tokens.delete', 'cli_tokens.delete', 'keys.delete'].map(operation => [operation,
  async (cell: AuthorizationMatrixCell) => {
    const serviceAccountId = operation === 'keys.delete' ? await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'revoke-target-agent' }) : undefined;
    const target = await createAccountToken({ accountId: cell.accountId, userId: serviceAccountId ?? cell.userId,
      ...(serviceAccountId ? { serviceAccountId } : {}), projectId: cell.projectId, name: 'synthetic-revoke-target' });
    const params: Record<string, string> = operation === 'keys.delete' ? { keyId: target.tokenId } : { tokenId: target.tokenId };
    const response = await cell.request(operation, { params, query: operation === 'accounts.tokens.delete' ? { account_id: cell.accountId } : {} });
    let revoked = false;
    if (cell.sessionCaller && operation === 'keys.delete' && cell.policy !== 'deny') {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      const [before] = await db.select({ status: accountTokens.status }).from(accountTokens).where(eq(accountTokens.tokenId, target.tokenId));
      expect(before).toEqual({ status: 'active' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        const allowed = cell.caller !== 'my-kortix' || cell.role === 'owner';
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
          : allowed ? { state: 'ok', outcome: { status: 'ok' } }
            : { state: 'error', outcome: { status: 'error', message: expect.stringContaining('account_role_insufficient') } });
        revoked = cell.decision === 'approve' && allowed;
      }
    } else {
      const allowed = cell.caller === 'person' && cell.role !== 'none'
        && (operation !== 'cli_tokens.delete' || cell.role === 'owner' || cell.role === 'manager')
        && (operation !== 'keys.delete' || cell.role === 'owner');
      expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(allowed ? 200 : 403);
      const body = await response.json();
      if (allowed) expect(body).toEqual({ ok: true });
      else if (cell.sessionCaller && operation === 'accounts.tokens.delete') expect(body).toMatchObject({ code: 'credential_fence_refused', check: 'person-route' });
      else if (cell.sessionCaller && operation === 'tokens.delete') expect(body).toMatchObject({ code: 'operation_not_for_agents', operation });
      else if (cell.sessionCaller && operation === 'keys.delete') expect(body).toMatchObject({ code: 'policy_block', operation });
      else expect(body).toMatchObject({ error: expect.anything() });
      revoked = allowed;
    }
    const [row] = await db.select({ status: accountTokens.status }).from(accountTokens).where(eq(accountTokens.tokenId, target.tokenId));
    expect(row).toEqual({ status: revoked ? 'revoked' : 'active' });
  },
])));
