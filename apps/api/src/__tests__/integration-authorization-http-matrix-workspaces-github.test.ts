import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { accountGithubInstallations, accountGithubInstallationStates, accountGithubUserTokens, iamRoles, iamRoleActions, roleAssignments, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { clearAppIdentity, writeAppIdentity } from '../platform/services/github-app-identity';
import { db } from '../shared/db';
// eslint-disable-next-line kortix-api/projects-surface -- Observe the real account credential store, not a replacement implementation.
import { resolveGitHubUserToken } from '../projects/lib/github-user-token';
// eslint-disable-next-line kortix-api/projects-surface -- Generate a real one-use GitHub installation state for the callback contract.
import { createGitHubInstallationInstallUrl } from '../projects/lib/git';
// eslint-disable-next-line kortix-api/projects-surface -- Decode the signed callback state to check its exact persisted nonce.
import { verifyGitHubAppInstallStatePayload } from '../projects/github';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const installation = { id: 77001, account: { login: 'matrix-owner', type: 'User' }, target_type: 'User', repository_selection: 'all', permissions: { contents: 'write' }, html_url: 'https://github.com/settings/installations/77001' };
const repository = { id: 88001, name: 'synthetic-repo', full_name: 'matrix-owner/synthetic-repo', private: true, html_url: 'https://github.com/matrix-owner/synthetic-repo', clone_url: 'https://github.com/matrix-owner/synthetic-repo.git', ssh_url: 'git@github.com:matrix-owner/synthetic-repo.git', default_branch: 'trunk', description: 'Synthetic local fixture' };
const branches = [{ name: 'trunk', protected: true }, { name: 'feature/synthetic', protected: false }];
const userToken = 'synthetic-github-user-proof';
const calls: Array<{ method: string; path: string; query: string }> = [];
const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const url = new URL(request.url);
  calls.push({ method: request.method, path: url.pathname, query: url.search });
  expect(request.headers.get('authorization')).toStartWith('Bearer ');
  if (url.pathname === '/app') return Response.json({ slug: 'matrix-app', permissions: { administration: 'write', contents: 'write', metadata: 'read', members: 'read' } });
  if (url.pathname === '/user') return Response.json({ login: 'matrix-owner' });
  if (url.pathname === '/app/installations') return Response.json([installation]);
  if (url.pathname === '/user/memberships/orgs') return Response.json([]);
  if (url.pathname === '/app/installations/77001') return Response.json(installation);
  if (url.pathname === '/app/installations/77001/access_tokens' && request.method === 'POST') return Response.json({ token: 'synthetic-installation-proof', expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  if (url.pathname === '/installation/repositories') return Response.json({ repositories: [repository] });
  if (url.pathname === '/repos/matrix-owner/synthetic-repo') return Response.json(repository);
  if (url.pathname === '/repos/matrix-owner/synthetic-repo/branches') return Response.json(branches);
  return Response.json({ message: 'Unexpected local GitHub route' }, { status: 501 });
} });
const nativeFetch = globalThis.fetch;
const transport = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.origin === 'https://api.github.com') {
    url.protocol = 'http:';
    url.host = `127.0.0.1:${upstream.port}`;
    return nativeFetch(input instanceof Request ? new Request(url, input) : url, init);
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Workspace GitHub fixture refuses external transport');
  return nativeFetch(input, init);
}, { preconnect: nativeFetch.preconnect }));
beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  await writeAppIdentity({ appId: '77000', privateKey, stateSecret: 'synthetic-installation-state-key', slug: 'matrix-app' });
});
afterAll(async () => { await clearAppIdentity(); transport.mockRestore(); upstream.stop(true); });

async function browse(cell: AuthorizationMatrixCell, operation: string) {
  await db.insert(accountGithubInstallations).values({ accountId: cell.accountId, installationId: '77001', ownerLogin: 'matrix-owner', ownerType: 'User' }).onConflictDoNothing();
  const start = calls.length;
  const response = await cell.request(operation, operation.endsWith('branches.list')
    ? { query: { account_id: cell.accountId, installation_id: '77001', repo_full_name: repository.full_name } }
    : {});
  const allowed = cell.caller === 'person' && cell.role === 'owner';
  let ran = false;
  // These account GitHub URLs hit the workspace credential fence before
  // agent policy; a person's account credential supplies the positive control.
  if (cell.sessionCaller) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'cross-workspace' });
  } else {
    expect(response.status).toBe(allowed ? 200 : cell.caller === 'person' && cell.role === 'none' && operation === 'workspaces.github.repositories.list' ? 409 : 403);
    if (allowed) expect(await response.json()).toEqual({ account_id: cell.accountId, installation_id: '77001', owner_login: 'matrix-owner', ...(operation.endsWith('branches.list')
      ? { repo_full_name: repository.full_name, default_branch: 'trunk', branches }
      : { repositories: [{ ...repository, id: '88001' }] }) });
    ran = allowed;
  }
  const effects = calls.slice(start).filter(call => call.path !== '/app');
  if (!ran) expect(effects).toEqual([]);
  else if (operation.endsWith('branches.list')) expect(effects).toEqual(expect.arrayContaining([
    { method: 'GET', path: '/repos/matrix-owner/synthetic-repo', query: '' },
    { method: 'GET', path: '/repos/matrix-owner/synthetic-repo/branches', query: '?per_page=100&page=1' },
  ]));
  else expect(effects).toContainEqual({ method: 'GET', path: '/installation/repositories', query: '?per_page=100&page=1' });
  if (cell.caller === 'service-account') {
    const [service] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
      .where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
    if (!service) throw new Error('Missing independent GitHub service account');
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: cell.accountId, key: 'github_browse_control', name: 'GitHub browse control', scopeType: 'account' });
    await db.insert(iamRoleActions).values({ roleId, action: 'project.create' });
    await db.insert(roleAssignments).values({ accountId: cell.accountId, principalType: 'service_account', principalId: service.id, roleId, scopeType: 'account', source: 'manual' });
    invalidateIamCacheForUser(service.id);
    try {
      const granted = await cell.request(operation, operation.endsWith('branches.list')
        ? { query: { account_id: cell.accountId, installation_id: '77001', repo_full_name: repository.full_name } } : {});
      expect(granted.status).toBe(200);
      expect(await granted.json()).toMatchObject({ account_id: cell.accountId, installation_id: '77001', owner_login: 'matrix-owner', ...(operation.endsWith('branches.list') ? { branches } : { repositories: [{ ...repository, id: '88001' }] }) });
    } finally {
      await db.delete(iamRoles).where(eq(iamRoles.roleId, roleId));
      invalidateIamCacheForUser(service.id);
    }
  }
  if (allowed && operation.endsWith('branches.list')) {
    const count = calls.length;
    const wrongOwner = await cell.request(operation, { query: { account_id: cell.accountId, installation_id: '77001', repo_full_name: 'other-owner/synthetic-repo' } });
    expect(wrongOwner.status).toBe(400);
    expect(await wrongOwner.json()).toMatchObject({ error: 'GitHub installation 77001 belongs to matrix-owner' });
    expect(calls).toHaveLength(count);
  }
}

async function connect(cell: AuthorizationMatrixCell, operation: string) {
  await db.delete(accountGithubInstallations).where(eq(accountGithubInstallations.accountId, cell.accountId));
  const before = await db.select().from(accountGithubInstallations).where(eq(accountGithubInstallations.accountId, cell.accountId));
  let state: string | undefined;
  if (operation === 'workspaces.github.installation.create') {
    const installUrl = await createGitHubInstallationInstallUrl(cell.accountId, cell.userId);
    if (!installUrl) throw new Error('Missing local GitHub installation URL');
    state = new URL(installUrl).searchParams.get('state') ?? undefined;
    expect(state).toBeString();
  }
  const start = calls.length;
  const response = await cell.request(operation, { body: { account_id: cell.accountId, installation_id: '77001', github_user_token: userToken, ...(state ? { state } : {}) } });
  const allowed = cell.caller === 'person' && cell.role === 'owner';
  const output = await response.clone().json();
  expect(response.status, JSON.stringify(output)).toBe(allowed ? 200 : 403);
  if (allowed) {
    const body = await response.json();
    if (operation.endsWith('list_linkable')) expect(body).toMatchObject({ account_id: cell.accountId, github_login: 'matrix-owner', installations: [{ installation_id: '77001', owner_login: 'matrix-owner', linked: before.length > 0 }] });
    else if (operation.endsWith('user_token.set')) {
      expect(body).toEqual({ ok: true, github_login: 'matrix-owner' });
      expect(await resolveGitHubUserToken({ accountId: cell.accountId, userId: cell.userId, ownerLogin: 'matrix-owner' })).toMatchObject({ token: userToken, githubLogin: 'matrix-owner' });
      const [stored] = await db.select().from(accountGithubUserTokens).where(eq(accountGithubUserTokens.accountId, cell.accountId));
      expect(stored?.valueEnc).not.toContain(userToken);
    } else {
      if (state) {
        const nonce = verifyGitHubAppInstallStatePayload(state)?.nonce;
        if (!nonce) throw new Error('Missing signed installation nonce');
        const states = await db.select({ consumedAt: accountGithubInstallationStates.consumedAt, installationId: accountGithubInstallationStates.installationId })
          .from(accountGithubInstallationStates).where(eq(accountGithubInstallationStates.stateNonce, nonce));
        expect(states).toEqual([{ consumedAt: expect.any(Date), installationId: '77001' }]);
        const repeat = await cell.request(operation, { body: { state, installation_id: '77001', github_user_token: userToken } });
        expect(repeat.status).toBe(200);
      }
      expect(body).toMatchObject({ account_id: cell.accountId, installation_id: '77001', owner_login: 'matrix-owner' });
      const rows = await db.select().from(accountGithubInstallations).where(eq(accountGithubInstallations.accountId, cell.accountId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ installationId: '77001', ownerLogin: 'matrix-owner', ownerType: 'User' });
    }
    expect(JSON.stringify(body)).not.toContain(userToken);
    expect(calls.length).toBeGreaterThan(start);
  } else {
    expect(calls).toHaveLength(start);
    expect(await db.select().from(accountGithubInstallations).where(eq(accountGithubInstallations.accountId, cell.accountId))).toEqual(before);
    expect(await db.select().from(accountGithubUserTokens).where(eq(accountGithubUserTokens.accountId, cell.accountId))).toEqual([]);
  }
}

registerAuthorizationMatrix('workspaces-github-provider', {
  'workspaces.github.repositories.list': async cell => { await browse(cell, 'workspaces.github.repositories.list'); },
  'workspaces.github.repository_branches.list': async cell => { await browse(cell, 'workspaces.github.repository_branches.list'); },
  'workspaces.github.installations.list_linkable': async cell => { await connect(cell, 'workspaces.github.installations.list_linkable'); },
  'workspaces.github.installations.link': async cell => { await connect(cell, 'workspaces.github.installations.link'); },
  'workspaces.github.installation.create': async cell => { await connect(cell, 'workspaces.github.installation.create'); },
  'workspaces.github.user_token.set': async cell => { await connect(cell, 'workspaces.github.user_token.set'); },
});
