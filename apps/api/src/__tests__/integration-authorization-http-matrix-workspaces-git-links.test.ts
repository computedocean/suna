import { expect } from 'bun:test';
import { accountGithubInstallations } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Connection metadata only. No GitHub token is configured or requested.
async function connection(cell: AuthorizationMatrixCell, operation: string, remove: boolean) {
  const installationId = `local-${crypto.randomUUID()}`;
  const [seeded] = await db.insert(accountGithubInstallations).values({ accountId: cell.accountId, installationId, ownerLogin: 'matrix-local-org', ownerType: 'Organization', repositorySelection: 'selected', permissions: { contents: 'read' } }).returning();
  expect(seeded).toBeDefined();
  const stored = () => db.select({ id: accountGithubInstallations.installationId }).from(accountGithubInstallations).where(eq(accountGithubInstallations.accountId, cell.accountId));
  const response = await cell.request(operation, operation === 'workspaces.github.installations.delete' ? { params: { installationId } } : {});
  const allowed = cell.caller === 'person' && cell.role === 'owner';
  if (cell.sessionCaller) {
    // These legacy static routes meet the workspace credential fence first.
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'cross-workspace' });
  } else if (cell.caller === 'person' && cell.role === 'none') {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ message: 'Create or join a workspace first.' });
  } else {
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject(remove ? { ok: true } : {
      account_id: cell.accountId, installed: true, configured: false, requires_installation: false, install_url: null,
      installation_id: installationId, owner_login: 'matrix-local-org', owner_type: 'Organization', repository_selection: 'selected', permissions: { contents: 'read' },
      installations: [expect.objectContaining({ installation_id: installationId, owner_login: 'matrix-local-org' })],
    });
    else expect(await response.json()).toBeObject();
  }
  expect(await stored()).toEqual(allowed && remove ? [] : [{ id: installationId }]);
  // Each operation starts with a distinct real row, not an already-removed one.
  await db.delete(accountGithubInstallations).where(eq(accountGithubInstallations.accountId, cell.accountId));
}

registerAuthorizationMatrix('workspaces-git-links', {
  'workspaces.github.installation.get': async cell => { await connection(cell, 'workspaces.github.installation.get', false); },
  'workspaces.github.installations.list': async cell => { await connection(cell, 'workspaces.github.installations.list', false); },
  'workspaces.github.installation.delete': async cell => { await connection(cell, 'workspaces.github.installation.delete', true); },
  'workspaces.github.installations.delete': async cell => { await connection(cell, 'workspaces.github.installations.delete', true); },
});
