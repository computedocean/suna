import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { sandboxTemplates, serviceAccounts } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { invalidateTemplateCache } from '../snapshots/templates';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import * as delivery from '../projects/surface';
import * as inProcess from '../shared/in-process-caller';

// Approval queues a durable resume; do not start a cloud daemon in this suite.
const resume = spyOn(delivery, 'drainSessionLifecycleQueue').mockResolvedValue({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 });

const git = createLocalGitUpstream('workspace-provider-templates', { 'kortix.yaml': 'kortix_version: 3\nagents: {}\n' });
const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY, ALLOWED_SANDBOX_PROVIDERS: config.ALLOWED_SANDBOX_PROVIDERS };
const observations: string[] = [];
// The requested content-addressed image already exists on the local provider.
// This proves successful build/cache-hit publication, not a container build.
const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
  const url = new URL(request.url);
  if (request.method === 'HEAD' && url.pathname === '/') return new Response(null);
  if (request.method === 'GET' && url.pathname === '/v1/templates') {
    const name = url.searchParams.get('name');
    if (!name) return Response.json({ error: 'Exact image name required' }, { status: 400 });
    observations.push(name);
    return Response.json([{ id: `local-${name}`, name, state: 'ready' }]);
  }
  return Response.json({ error: 'Local template fixture refuses allocation or writes' }, { status: 501 });
} });
beforeAll(() => { config.PLATINUM_API_URL = `http://127.0.0.1:${provider.port}`; config.PLATINUM_API_KEY = 'pt_synthetic_template_matrix'; config.ALLOWED_SANDBOX_PROVIDERS = ['platinum']; });
afterAll(() => { Object.assign(config, original); resume.mockRestore(); provider.stop(true); git.remove(); });

async function template(cell: AuthorizationMatrixCell, operation: string) {
  const create = operation === 'sandbox_templates.create';
  const reconcile = operation === 'sandbox_templates.reconcile';
  const slug = create ? 'local-create' : reconcile ? 'local-reconcile' : 'local-build';
  const templateId = crypto.randomUUID();
  if (!create) await db.insert(sandboxTemplates).values({ templateId, projectId: cell.projectId, accountId: cell.accountId, slug, name: slug, image: 'alpine:3.21', source: 'ui', provider: 'platinum', isShared: false });
  invalidateTemplateCache(cell.projectId);
  const stored = async () => (await db.select({ id: sandboxTemplates.templateId, state: sandboxTemplates.providerState, image: sandboxTemplates.image, snapshot: sandboxTemplates.providerSnapshotName, contentHash: sandboxTemplates.contentHash })
    .from(sandboxTemplates).where(and(eq(sandboxTemplates.projectId, cell.projectId), eq(sandboxTemplates.slug, slug))))[0];
  const before = await stored();
  const start = observations.length;
  const input = create ? { body: { slug, image: 'alpine:3.21' } } : reconcile ? {} : { params: { templateId } };
  if (cell.caller === 'service-account') {
    const [service] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts)
      .where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
    if (!service) throw new Error('Missing independent template service account');
    await db.execute(sql`delete from kortix.role_assignments a using kortix.roles r
      where a.role_id = r.role_id and a.principal_id = ${service.id} and r.key = 'manager' and r.scope_type = 'project'`);
    invalidateIamCacheForUser(service.id);
    const denied = await cell.request(operation, input);
    expect(denied.status).toBe(403);
    expect(await stored()).toEqual(before);
    expect(observations).toHaveLength(start);
    await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${service.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = 'manager' and scope_type = 'project' on conflict do nothing`);
    invalidateIamCacheForUser(service.id);
  }
  const response = await cell.request(operation, input);
  const allowed = cell.caller === 'service-account' || ['named-agent', 'child', 'cron'].includes(cell.caller) || cell.role === 'owner' || cell.role === 'manager';
  const status = create ? 201 : reconcile ? 200 : 202;
  let ran = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect(await stored()).toEqual(before);
    expect(observations).toHaveLength(start);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      // Observe the actual replay response before its nested data is redacted
      // for storage; do not substitute a new request as the approving person.
      const run = inProcess.runInProcess;
      let replay: { status: number; body: unknown } | undefined;
      const observe = spyOn(inProcess, 'runInProcess').mockImplementation(async (request, caller) => {
        const result = await run(request, caller);
        if (caller.approvedExecutionId === id) replay = { status: result.status, body: await result.clone().json() };
        return result;
      });
      try { await cell.runHeldCall(id); } finally { observe.mockRestore(); }
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : allowed
        ? { state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${status}`) } }
        : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      ran = cell.decision === 'approve' && allowed;
      if (ran) {
        expect(replay?.status).toBe(status);
        expect(replay?.body).toMatchObject(reconcile
          ? { started: 0, templates: expect.arrayContaining([expect.objectContaining({ slug, state: 'ready', providers: [{ provider: 'platinum', state: 'active', started: false }] })]) }
          : { slug, template_id: create ? expect.any(String) : templateId, ...(create ? {} : { status: 'started', providers: ['platinum'] }) });
      } else if (cell.decision === 'deny') expect(replay).toBeUndefined();
      else expect(replay?.status).toBe(403);
    }
  } else {
    expect(response.status).toBe(allowed ? status : 403);
    if (allowed) {
      const output = await response.json();
      expect(output).toMatchObject(reconcile
        ? { started: 0, templates: expect.arrayContaining([expect.objectContaining({ slug, state: 'ready', providers: [{ provider: 'platinum', state: 'active', started: false }] })]) }
        : { slug, template_id: create ? expect.any(String) : templateId, ...(create ? {} : { status: 'started', providers: ['platinum'] }) });
    }
    ran = allowed;
  }
  if (!ran) {
    expect(await stored()).toEqual(before);
    expect(observations).toHaveLength(start);
  } else if (reconcile) {
    expect(observations.length).toBeGreaterThan(start);
  } else {
    // Drain the route's unawaited publication before the next cell or teardown.
    let row = await stored();
    const deadline = performance.now() + 5_000;
    while (row?.state !== 'active' && performance.now() < deadline) {
      await Bun.sleep(10);
      row = await stored();
    }
    if (!row?.snapshot) throw new Error('Missing published local template snapshot');
    const snapshot = row.snapshot;
    expect(row).toMatchObject({ state: 'active', image: 'alpine:3.21', snapshot: expect.any(String), contentHash: expect.any(String) });
    expect(observations.slice(start)).toContain(snapshot);
  }
  await db.delete(sandboxTemplates).where(and(eq(sandboxTemplates.projectId, cell.projectId), eq(sandboxTemplates.slug, slug)));
  invalidateTemplateCache(cell.projectId);
}

registerAuthorizationMatrix('workspaces-provider-templates', {
  'sandbox_templates.create': async cell => { await template(cell, 'sandbox_templates.create'); },
  'sandbox_templates.build': async cell => { await template(cell, 'sandbox_templates.build'); },
  'sandbox_templates.reconcile': async cell => { await template(cell, 'sandbox_templates.reconcile'); },
}, { repoUrl: git.repoUrl, metadata: { region: 'eu' } });
