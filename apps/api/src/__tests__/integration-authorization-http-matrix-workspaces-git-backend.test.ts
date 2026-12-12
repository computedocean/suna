import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { env as instanceEnvironment } from 'node:process';
import { platformUserRoles } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const operation = 'workspaces.git_backend.repositories.list';
const owner = 'synthetic-instance-owner';
const token = 'synthetic-instance-token';
const repo = {
  id: 17,
  name: 'fixture',
  full_name: `${owner}/fixture`,
  private: true,
  html_url: `https://github.com/${owner}/fixture`,
  clone_url: `https://github.com/${owner}/fixture.git`,
  ssh_url: `git@github.com:${owner}/fixture.git`,
  default_branch: 'main',
  description: null,
};
const operatorOnly = { error: 'The instance git backend is only browsable by a self-host operator' };
// The instance backend and operator resolvers read these directly at request time.
const settings = {
  KORTIX_PLATFORM_ADMIN_EMAILS: '',
  MANAGED_GIT_GITHUB_OWNER: owner,
  MANAGED_GIT_GITHUB_TOKEN: token,
  MANAGED_GIT_GITHUB_INSTALL_ID: '',
};
const saved = Object.keys(settings).map(key => ({ key, value: instanceEnvironment[key] }));
const transport = spyOn(globalThis, 'fetch');

beforeAll(() => {
  Object.assign(instanceEnvironment, settings);
  // Substitute the GitHub transport only. Never fall through to a network fetch.
  transport.mockImplementation(Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.github.com');
    expect(init?.method ?? 'GET').toBe('GET');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
    if (url.pathname === `/users/${owner}`) return Response.json({ type: 'Organization' });
    expect(url.pathname).toBe(`/orgs/${owner}/repos`);
    expect(url.searchParams.get('per_page')).toBe('3');
    return Response.json([repo]);
  }, { preconnect: globalThis.fetch.preconnect }));
});

afterAll(() => {
  transport.mockRestore();
  for (const { key, value } of saved) {
    if (value === undefined) delete instanceEnvironment[key];
    else instanceEnvironment[key] = value;
  }
});

registerAuthorizationMatrix('workspaces-git-backend', {
  [operation]: async cell => {
    const input = { query: { limit: '3' } };
    const callCount = transport.mock.calls.length;
    const anonymous = await cell.request(operation, { ...input, credential: '' });
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ message: 'Unsupported Authorization scheme: expected "Bearer <token>"' });

    if (cell.caller === 'person') {
      const ordinary = await cell.request(operation, input);
      expect(ordinary.status).toBe(403);
      expect(await ordinary.json()).toEqual(operatorOnly);

      // A platform role alone is not the self-host operator allowlist.
      await db.insert(platformUserRoles).values({ accountId: cell.userId, role: 'admin' });
      try {
        const admin = await cell.request(operation, input);
        expect(admin.status).toBe(403);
        expect(await admin.json()).toEqual(operatorOnly);
      } finally {
        await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, cell.userId));
      }
    }
    expect(transport.mock.calls).toHaveLength(callCount);

    // The real operator check reads the synthetic person's email from auth.users.
    instanceEnvironment.KORTIX_PLATFORM_ADMIN_EMAILS = `${cell.userId}@example.test`;
    try {
      const response = await cell.request(operation, input);
      if (cell.caller === 'person') {
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toEqual({ owner, repositories: [{ ...repo, id: '17' }] });
        const calls = transport.mock.calls.slice(callCount);
        // The owner-type lookup is cached by the real provider adapter.
        const paths = calls.map(([url, init]) => {
          expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
          return new URL(String(url)).pathname;
        });
        expect(paths).toEqual(calls.length === 2
          ? [`/users/${owner}`, `/orgs/${owner}/repos`]
          : [`/orgs/${owner}/repos`]);
      } else {
        expect(response.status).toBe(403);
        if (cell.sessionCaller) {
          // The workspace-scoped credential fence runs before the instance route.
          expect(await response.json()).toMatchObject({
            code: 'credential_fence_refused',
            message: expect.stringContaining('check=token-project-scope:cross-workspace'),
          });
        } else {
          expect(await response.json()).toEqual(operatorOnly);
        }
        expect(transport.mock.calls).toHaveLength(callCount);
      }
    } finally {
      instanceEnvironment.KORTIX_PLATFORM_ADMIN_EMAILS = '';
    }
  },
});
