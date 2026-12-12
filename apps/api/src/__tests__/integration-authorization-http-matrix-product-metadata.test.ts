import { afterAll, expect, mock } from 'bun:test';
import { projectGitConnections, projectGitCredentials } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { validateServiceAccountToken } from '../repositories/service-accounts';
import { db } from '../shared/db';
import { config } from '../config';
import { projectsView } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only the outbound link read is replaced. No URL is fetched or resolved.
// eslint-disable-next-line kortix-api/projects-surface -- Replace the inspected edge dependency, not its route or authorization.
const unfurl = await import('../projects/lib/link-unfurl');
const fetched: string[] = [];
mock.module('../projects/lib/link-unfurl', () => ({ ...unfurl, fetchLinkMeta: async (url: string) => {
  fetched.push(url);
  return { title: 'Synthetic page', description: 'Local fixture', siteName: 'Fixture', imageUrl: null };
} }));
const previousManaged = config.KORTIX_MANAGED_PROVIDER_ENABLED;
config.KORTIX_MANAGED_PROVIDER_ENABLED = false;
afterAll(() => { config.KORTIX_MANAGED_PROVIDER_ENABLED = previousManaged; });
const url = 'https://page.example.test/synthetic';
const operations = ['dictation.get', 'link_preview.get', 'experimental.set', 'git_credential.set'];
registerAuthorizationMatrix('product-metadata', Object.fromEntries(operations.map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const writing = operation === 'experimental.set' || operation === 'git_credential.set';
    const input = operation === 'link_preview.get' ? { query: { url } }
      : operation === 'experimental.set' ? { body: { feature: 'channels', enabled: false } }
      : operation === 'git_credential.set' ? { body: { provider: 'generic', token: 'synthetic-inert-git-value' } } : {};
    const member = cell.role !== 'none' || cell.caller === 'service-account';
    const governed = cell.caller === 'named-agent' || cell.caller === 'child' || cell.caller === 'cron';
    const manager = governed || ((cell.caller === 'person' || cell.caller === 'my-kortix') && (cell.role === 'owner' || cell.role === 'manager'));
    const allowed = member && (!writing || manager);
    const userId = cell.caller === 'service-account' ? (await validateServiceAccountToken(cell.token)).serviceAccountId : cell.userId;
    const credentials = () => db.select().from(projectGitCredentials).where(eq(projectGitCredentials.projectId, cell.projectId));
    const state = async () => ({
      credentials: await credentials(),
      connections: await db.select().from(projectGitConnections).where(eq(projectGitConnections.projectId, cell.projectId)),
      metadata: (await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId)))[0]?.metadata,
      fetched: [...fetched],
    });
    const before = await state();
    const changed = async () => {
      if (operation === 'link_preview.get') expect(fetched).toEqual([...before.fetched, url]);
      else if (operation === 'experimental.set') expect((await state()).metadata).toMatchObject({ experimental: { channels: false } });
      else if (operation === 'git_credential.set') {
        expect(await credentials()).toEqual([expect.objectContaining({ provider: 'generic', createdBy: userId, authMethod: 'token' })]);
        expect((await credentials())[0]?.valueEnc).not.toContain('synthetic-inert-git-value');
        expect((await state()).connections).toEqual([expect.objectContaining({ provider: 'generic', authMethod: 'project_credential', status: 'connected' })]);
      } else expect(await state()).toEqual(before);
    };
    const response = await cell.request(operation, input);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(await state()).toEqual(before);
    } else if (cell.sessionCaller && (cell.policy.startsWith('ask') || operation === 'experimental.set')) {
      const id = await cell.approvalId(response, operation);
      expect(await state()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'deny') {
          expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
          expect(await state()).toEqual(before);
        } else if (allowed) {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } });
          await changed();
        } else {
          expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
          expect(await state()).toEqual(before);
        }
      }
    } else if (allowed) {
      expect(response.status, operation).toBe(200);
      const body = await response.json();
      if (operation === 'dictation.get') expect(body).toMatchObject({ available: false, max_seconds: 600, max_bytes: 25 * 1024 * 1024, credits_per_minute: expect.any(Number) });
      else if (operation === 'link_preview.get') expect(body).toEqual({ url, title: 'Synthetic page', description: 'Local fixture', site_name: 'Fixture', image_url: null });
      else if (operation === 'git_credential.set') expect(body).toMatchObject({ configured: true, provider: 'generic' });
      else expect(body).toMatchObject({ metadata: { experimental: { channels: false } } });
      await changed();
    } else {
      expect(response.status, operation).toBe(403);
      expect(await state()).toEqual(before);
    }
  },
])));
