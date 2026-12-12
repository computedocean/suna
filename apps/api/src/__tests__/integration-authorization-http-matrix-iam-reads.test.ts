import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { accountAdmin, accountRead, assertIamOperation } from './helpers/authorization-http-matrix-iam';

// The registry selects the real route. These expectations come from the public
// workspace defaults and role contracts, not from its input or output schema.
const contracts = {
  'iam.session_policy.get': { ownerOnly: false, output: { max_lifetime_minutes: null, idle_timeout_minutes: null } },
  'iam.pat_policy.get': { ownerOnly: false, output: {
    max_lifetime_days: null, require_expiry: false, idle_revoke_days: null,
    allow_no_expiry: false, default_lifetime_days: 90, effective_max_lifetime_days: 365,
  } },
  'iam.mfa_required.get': { ownerOnly: false, output: { enabled: false } },
  'iam.enterprise_demo.get': { ownerOnly: false, output: { enabled: false, state: 'off' } },
  'iam.sso.provider.get': { ownerOnly: false, output: { provider: null } },
  'iam.sso.mappings.list': { ownerOnly: false, output: { mappings: [] } },
  'iam.actions.list': { ownerOnly: true, output: { actions: expect.arrayContaining([
    expect.objectContaining({ action: 'account.read', workspace_action: 'workspace.account.read' }),
    expect.objectContaining({ action: 'member.super_admin.grant' }),
  ]) } },
  'iam.permissions.list': { ownerOnly: true, output: { permissions: expect.arrayContaining([
    expect.objectContaining({ action: 'member.super_admin.grant', delegable: false, scope: 'workspace' }),
    expect.objectContaining({ action: 'project.read', delegable: true, scope: 'workspace' }),
  ]) } },
  'iam.roles.list': { ownerOnly: true, output: { roles: expect.arrayContaining([
    expect.objectContaining({ key: 'owner', ladder: true, scope: 'workspace' }),
    expect.objectContaining({ key: 'manager', ladder: true, scope: 'workspace' }),
    expect.objectContaining({ key: 'member', ladder: true, scope: 'workspace' }),
  ]) } },
};

registerAuthorizationMatrix('iam-reads', Object.fromEntries(Object.entries(contracts).map(([operation, contract]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    await assertIamOperation(cell, operation, {}, {
      allowed: contract.ownerOnly ? accountAdmin(cell) : accountRead(cell),
      output: contract.output,
      ...(operation === 'iam.sso.mappings.list' ? { preview: { mappings: '[array]' } } : {}),
      ...(operation === 'iam.actions.list' ? { preview: { actions: '[array]' } } : {}),
      ...(operation === 'iam.permissions.list' ? { preview: { permissions: '[array]' } } : {}),
      ...(operation === 'iam.roles.list' ? { preview: { roles: '[array]' } } : {}),
    });
  },
])));
