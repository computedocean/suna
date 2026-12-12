import { afterAll, expect } from 'bun:test';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const upstream = createLocalGitUpstream('matrix-needs-you', { 'kortix.yaml': 'kortix_version: 3\nagents:\n  fixture-agent:\n    prompt: Synthetic fixture agent\n' });
afterAll(() => upstream.remove());

registerAuthorizationMatrix('channels-needs-you', {
  'needs_you.list': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('needs_you.list', { query: { tz: 'UTC' } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation: 'needs_you.list' });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, 'needs_you.list');
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } });
      }
    } else {
      const allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const body = await response.json();
      if (allowed) expect(body).toEqual({ items: [], resolved_today: [], by_bot: {}, failed_sources: [] });
      else expect(body.message ?? body.error).toBe('You do not have access to this workspace');
    }
  },
}, { metadata: { experimental: { kortix_bot: true } }, repoUrl: upstream.repoUrl });
