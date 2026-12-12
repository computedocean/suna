import { afterAll, expect } from 'bun:test';
import { installOperationExecutor } from '../shared/in-process-caller';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// eslint-disable-next-line kortix-api/layers -- Integration test observes the assembled app's original held response.
const { app } = await import('../app');

const upstream = createLocalGitUpstream('workspace-auth-catalog', {
  'kortix.yaml': 'kortix_version: 3\ndefault_agent: fixture-agent\nagents:\n  fixture-agent:\n    description: Synthetic catalog fixture\n    prompt: Only test local authorization\n',
});
afterAll(() => upstream.remove());

async function checkRead(cell: AuthorizationMatrixCell, operation: string, expected: object, allowed: boolean) {
  const { request, role, policy, sessionCaller, approvalId, held, resolve, decision, runHeldCall } = cell;
  const response = await request(operation);
  // These legacy static routes are refused by the credential fence before
  // the agent rule gate: their path segment is not the bound workspace ID.
  if (sessionCaller && ['projects.quota.get', 'workspaces.git_backend.get', 'workspaces.managed_git.status.get'].includes(operation)) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'credential_fence_refused', check: 'cross-workspace' });
  } else if (sessionCaller && policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (sessionCaller && policy.startsWith('ask')) {
    const id = await approvalId(response, operation);
    expect((await resolve(id, decision)).status).toBe(role === 'none' ? 403 : 200);
    if (role !== 'none') {
      const replay: Response[] = [];
      // Observe the native response, not the redacted preview or a different person's request.
      installOperationExecutor(async (request, env) => {
        const result = await app.fetch(request, env);
        if (request.method === 'GET') replay.push(result.clone());
        return result;
      });
      try {
        await runHeldCall(id);
      } finally {
        installOperationExecutor(async (request, env) => app.fetch(request, env));
      }
      expect(await held(id)).toMatchObject(decision === 'deny' ? { state: 'cancelled' } : allowed
        ? { state: 'ok', outcome: { upstream_status: 200 } }
        : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      expect(replay).toHaveLength(decision === 'deny' ? 0 : 1);
      if (decision === 'approve') {
        const [actual] = replay;
        if (!actual) throw new Error('Missing held workspace catalog response');
        expect(actual.status).toBe(allowed ? 200 : 403);
        if (allowed) expect(await actual.json()).toMatchObject(expected);
        else expect(await actual.json()).toBeObject();
      }
    }
  } else if (operation === 'projects.quota.get' && cell.caller === 'person' && role === 'none') {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ message: 'Create or join a workspace first.' });
  } else {
    expect(response.status).toBe(allowed ? 200 : 403);
    if (allowed) expect(await response.json()).toMatchObject(expected);
    else expect(await response.json()).toBeObject();
  }
}

registerAuthorizationMatrix('workspaces-catalog', {
  'projects.list': async cell => {
    const noMembership = cell.role === 'none' && cell.caller === 'person';
    await checkRead(cell, 'projects.list', noMembership ? [] : [expect.objectContaining({ project_id: cell.projectId, account_id: cell.accountId, status: 'active' })], noMembership || cell.role !== 'none' || cell.caller === 'service-account');
  },
  'workspaces.list': async cell => {
    const expected = (cell.role === 'none' && cell.caller === 'person') || ['named-agent', 'child', 'cron'].includes(cell.caller) ? [] : [expect.objectContaining({ workspace_id: cell.projectId, state: 'active' })];
    await checkRead(cell, 'workspaces.list', expected, cell.role !== 'none' || ['person', 'service-account'].includes(cell.caller));
  },
  'projects.quota.get': async cell => {
    await checkRead(cell, 'projects.quota.get', { capped: true, limit: 1, count: 1, message: 'This workspace already has its project. A workspace holds one project: create a new workspace instead (new_workspace: true).' }, cell.role !== 'none' && cell.caller !== 'service-account');
  },
  'workspaces.detail.get': async cell => {
    const summary = { project: { project_id: cell.projectId, account_id: cell.accountId }, config: { default_agent: 'fixture-agent' } };
    const files = expect.arrayContaining([expect.objectContaining({ path: 'kortix.yaml' })]);
    const personFiles = cell.role === 'owner' || cell.role === 'manager' ? files : [];
    const callerFiles = ['named-agent', 'child', 'cron'].includes(cell.caller) ? files : cell.caller === 'service-account' ? [] : personFiles;
    await checkRead(cell, 'workspaces.detail.get', { ...summary, files: callerFiles }, cell.role !== 'none' || cell.caller === 'service-account');
  },
  'workspaces.data_boundary.get': async cell => {
    const summary = { boundary: null, complete: false, parts: expect.arrayContaining([expect.objectContaining({ id: 'models' })]) };
    await checkRead(cell, 'workspaces.data_boundary.get', { ...summary, can_change: cell.caller === 'person' && cell.role === 'owner' }, cell.caller !== 'service-account' && (cell.role !== 'none' || ['named-agent', 'child', 'cron'].includes(cell.caller)));
  },
  'workspaces.git_backend.get': async cell => {
    await checkRead(cell, 'workspaces.git_backend.get', { configured: false, kind: null, owner: null, operator: false }, true);
  },
  'workspaces.managed_git.status.get': async cell => {
    await checkRead(cell, 'workspaces.managed_git.status.get', { configured: false, provider: 'github' }, true);
  },
}, { repoUrl: upstream.repoUrl });
