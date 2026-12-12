import { afterAll, beforeAll, expect } from 'bun:test';
import { sandboxTemplates } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const upstream = createLocalGitUpstream('workspace-auth-templates', { 'kortix.yaml': 'kortix_version: 3\nagents: {}\n' });
const allowedProviders = config.ALLOWED_SANDBOX_PROVIDERS;
// Metadata-only CRUD still runs the real handler and SQL. No build provider is
// enabled, so its follow-up build cannot allocate any infrastructure.
beforeAll(() => { config.ALLOWED_SANDBOX_PROVIDERS = []; });
afterAll(() => { config.ALLOWED_SANDBOX_PROVIDERS = allowedProviders; upstream.remove(); });

async function mutate(cell: AuthorizationMatrixCell, operation: string, remove: boolean) {
  const templateId = crypto.randomUUID();
  const slug = remove ? 'matrix-delete' : 'matrix-update';
  await db.insert(sandboxTemplates).values({ templateId, projectId: cell.projectId, accountId: cell.accountId, slug, name: 'Before', image: 'alpine:3.21', source: 'ui', provider: 'platinum', isShared: false });
  const stored = () => db.select({ name: sandboxTemplates.name }).from(sandboxTemplates).where(eq(sandboxTemplates.templateId, templateId));
  const { caller, role, policy, sessionCaller, request, approvalId, held, resolve, decision, runHeldCall } = cell;
  const allowed = ['named-agent', 'child', 'cron'].includes(caller) || (caller !== 'service-account' && (role === 'owner' || role === 'manager'));
  const response = await request(operation, { params: { templateId }, ...(remove ? {} : { body: { name: 'After' } }) });
  let changed = false;
  if (sessionCaller && policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (sessionCaller) {
    const id = await approvalId(response, operation);
    expect(await stored()).toEqual([{ name: 'Before' }]);
    expect((await resolve(id, decision)).status).toBe(role === 'none' ? 403 : 200);
    if (role !== 'none') {
      await runHeldCall(id);
      if (decision === 'deny') expect(await held(id)).toMatchObject({ state: 'cancelled' });
      else {
        expect(await held(id)).toMatchObject(allowed
          ? { state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${remove ? 204 : 200}`) } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        changed = allowed;
      }
    }
  } else {
    expect(response.status).toBe(allowed ? remove ? 204 : 200 : 403);
    if (allowed && !remove) expect(await response.json()).toEqual({ template_id: templateId, slug, build_status: 'started', providers: [] });
    changed = allowed;
  }
  expect(await stored()).toEqual(changed ? remove ? [] : [{ name: 'After' }] : [{ name: 'Before' }]);
}

registerAuthorizationMatrix('workspaces-template-crud', {
  'sandbox_templates.update': async cell => { await mutate(cell, 'sandbox_templates.update', false); },
  'sandbox_templates.delete': async cell => { await mutate(cell, 'sandbox_templates.delete', true); },
}, { repoUrl: upstream.repoUrl });
