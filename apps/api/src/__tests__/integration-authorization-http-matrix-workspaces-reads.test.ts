import { afterAll, expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('workspace-auth-reads', {
  'kortix.yaml': 'kortix_version: 3\ndefault_agent: fixture-agent\nagents:\n  fixture-agent:\n    description: Synthetic authorization fixture\n    prompt: Only test local authorization\nenvironments:\n  local:\n    name: Local fixture\n    repos: []\n    setup: []\ndefault_environment: local\n',
});
afterAll(() => upstream.remove());

async function read(cell: AuthorizationMatrixCell, operation: string, expected: object) {
  const { request, caller, role, policy, sessionCaller, approvalId, held, resolve, decision, runHeldCall } = cell;
  const response = await request(operation);
  const accessible = role !== 'none' || caller === 'service-account';
  if (sessionCaller && policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (sessionCaller && policy.startsWith('ask')) {
    const id = await approvalId(response, operation);
    expect(await held(id)).toMatchObject({ state: 'held' });
    expect((await resolve(id, decision)).status).toBe(role === 'none' ? 403 : 200);
    if (role !== 'none') {
      await runHeldCall(id);
      if (decision === 'deny') expect(await held(id)).toMatchObject({ state: 'cancelled' });
      else {
        const receipt = await held(id);
        expect(receipt).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
        // The receipt redacts nested arrays. Read the actual handler output
        // with the approving person's independent credential instead.
        const replayRead = await request(operation, { credential: cell.person });
        expect(replayRead.status).toBe(200);
        expect(await replayRead.json()).toMatchObject(expected);
      }
    }
  } else {
    expect(response.status).toBe(accessible ? 200 : 403);
    if (accessible) expect(await response.json()).toMatchObject(expected);
    else {
      const denied = await response.json();
      expect(denied.message ?? denied.error).toBe('You do not have access to this workspace');
    }
  }
}

registerAuthorizationMatrix('workspaces-extra-reads', {
  'projects.get': async cell => {
    await read(cell, 'projects.get', { project_id: cell.projectId, account_id: cell.accountId, status: 'active' });
  },
  'environments.list': async cell => {
    await read(cell, 'environments.list', { default_environment: 'local', environments: [{ name: 'local', display_name: 'Local fixture', builds_image: false, network: { mode: 'open', allow: null, deny: null, residential_proxy: false }, repos: 0, setup: 0 }] });
  },
  'model_picker.list': async cell => {
    await read(cell, 'model_picker.list', { models: { 'matrix/local-model': expect.objectContaining({ enabled: true }) }, modelOverrides: {}, usingDefaults: true });
  },
  'model_defaults.get': async cell => {
    await read(cell, 'model_defaults.get', { accountDefault: null, agentDefaults: {}, projectDefault: null, freeTier: false });
  },
  'sandbox_templates.list': async cell => {
    await read(cell, 'sandbox_templates.list', { items: expect.arrayContaining([expect.objectContaining({ slug: 'default' })]), default_slug: 'default', provider_mode: 'automatic', selected_provider: null });
  },
  'sandboxes.list': async cell => {
    await read(cell, 'sandboxes.list', { items: expect.arrayContaining([expect.objectContaining({ slug: 'default' })]), default_slug: 'default', provider_mode: 'automatic', selected_provider: null });
  },
  'sandbox_health.get': async cell => {
    await read(cell, 'sandbox_health.get', { primary_slug: 'default', primary_template: expect.objectContaining({ slug: 'default' }), ready: false, building: false, latest_build: null, latest_failure: null, provider_mode: 'automatic', selected_provider: null });
  },
  'snapshots.list': async cell => {
    await read(cell, 'snapshots.list', { templates: expect.arrayContaining([expect.objectContaining({ slug: 'default' })]), templates_error: null, builds: [], provider_mode: 'automatic', selected_provider: null });
  },
}, { repoUrl: upstream.repoUrl, metadata: { custom_llm_providers: [{ id: 'matrix', name: 'Local matrix', base_url: 'http://127.0.0.1:1/v1', models: [{ id: 'local-model', name: 'Local model', context: 4096, output: 1024 }] }] } });
