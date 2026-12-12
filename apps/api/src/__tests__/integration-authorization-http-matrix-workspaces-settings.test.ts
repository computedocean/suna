import { expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { metadataMerge, projectsView, updateProjectRows } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Each callback sends valid input and checks durable state, including the
// no-write interval before approval. Here `allow` means no workspace rule:
// administration still asks by default. Governed agents use their own default
// ceiling, while My Kortix inherits the person. A standalone service account has only
// its own member grant, irrespective of its creator's role.
async function writeSetting(
  cell: AuthorizationMatrixCell,
  operation: string,
  body: object,
  expected: object,
) {
  const { projectId, request, sessionCaller, role, caller, policy, decision, approvalId, held, resolve, runHeldCall } = cell;
  const stored = async () => (await db.select({ metadata: projectsView.metadata, secretDefaultStrategy: projectsView.secretDefaultStrategy })
    .from(projectsView).where(eq(projectsView.projectId, projectId)))[0];
  const before = await stored();
  const response = await request(operation, { body });
  const mayWrite = ['named-agent', 'child', 'cron'].includes(caller) || (caller !== 'service-account' && (role === 'owner' || role === 'manager'));
  if (sessionCaller && policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (sessionCaller) {
    const id = await approvalId(response, operation);
    expect(await held(id)).toMatchObject({ state: 'held' });
    expect(await stored()).toEqual(before);
    expect((await resolve(id, decision, cell.token)).status).toBe(403);
    expect((await resolve(id, decision)).status).toBe(role === 'none' ? 403 : 200);
    if (role !== 'none') {
      await runHeldCall(id);
      if (decision === 'deny') expect(await held(id)).toMatchObject({ state: 'cancelled' });
      else expect(await held(id)).toMatchObject(mayWrite
        ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }
        : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      expect((await resolve(id, 'approve')).status).toBe(409);
      const final = await stored();
      await runHeldCall(id);
      expect(await stored()).toEqual(final);
    }
  } else {
    expect(response.status).toBe(mayWrite ? 200 : 403);
    if (mayWrite) expect(await response.json()).toBeObject();
    else {
      const denied = await response.json();
      if (role === 'none' && caller === 'person') expect(denied.message ?? denied.error).toBe('You do not have access to this workspace');
      else expect(denied).toMatchObject({ message: expect.any(String) });
    }
  }
  const changed = mayWrite && (!sessionCaller || (role !== 'none' && (policy === 'allow' || policy === 'ask-approve')));
  if (changed) expect(await stored()).toMatchObject(expected);
  else expect(await stored()).toEqual(before);
}

registerAuthorizationMatrix('workspaces-settings', {
  'projects.update': async cell => {
    await writeSetting(cell, 'projects.update', { secret_default_strategy: 'denied' }, { secretDefaultStrategy: 'denied' });
  },
  'workspaces.update': async cell => {
    await writeSetting(cell, 'workspaces.update', { icon: '🚀' }, { metadata: { icon: '🚀' } });
  },
  'features.set': async cell => {
    await writeSetting(cell, 'features.set', { feature: 'reminders', enabled: false }, { metadata: { experimental: { reminders: false } } });
  },
  'settings.region.set': async cell => {
    await writeSetting(cell, 'settings.region.set', { region: 'eu' }, { metadata: { region: 'eu', experimental: { us_region: false } } });
  },
  'settings.default_reasoning_effort.set': async cell => {
    await writeSetting(cell, 'settings.default_reasoning_effort.set', { effort: 'medium' }, { metadata: { default_reasoning_effort: 'medium' } });
  },
  'sandbox_provider.update': async cell => {
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { metadata: metadataMerge({ default_sandbox_provider: 'platinum' }) });
    await writeSetting(cell, 'sandbox_provider.update', { provider: null }, { metadata: {} });
    if ((['named-agent', 'child', 'cron'].includes(cell.caller) || (cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager'))) && (!cell.sessionCaller || (cell.role !== 'none' && ['allow', 'ask-approve'].includes(cell.policy)))) {
      const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId));
      expect(row?.metadata).not.toHaveProperty('default_sandbox_provider');
    }
  },
});
