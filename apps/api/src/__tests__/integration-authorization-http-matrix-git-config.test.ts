import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import * as archiveStore from '../config-releases/store';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import { configGitExports, configVolumes, connectorProjectPolicies, serviceAccounts } from '@kortix/db';
import { metadataReplace, projectsView, updateProjectRows } from '../workspaces/rows';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { invalidateIamCacheForUser } from '../iam/cache-invalidation';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { fakePlatinum } from './helpers/fake-config-volume';
import { allowAgentsToConfigureOthers, KORTIX_AGENTS_RULE_ENTRY } from './helpers/agent-boundary-rule';

type Cell = AuthorizationMatrixCell;
const fake = fakePlatinum();
const V1 = 'vc_00000000000000000000000001';
const V2 = 'vc_00000000000000000000000002';
const operations = ['config.versions.list', 'config.versions.get', 'config.changes.create', 'config.restore', 'config.versions.revert', 'config.export.get', 'config.export.set', 'config.export.run'];
function manifest(cell: Cell) {
  const rules = cell.policy === 'allow' ? '' : 'policies:\n' + operations.map(id => `  - match: kortix.${id}\n    action: ${cell.policy === 'deny' ? 'block' : 'require_approval'}\n`).join('');
  return `kortix_version: 3\nagents:\n  helper:\n    prompt: Help.\nconnectors:\n${KORTIX_AGENTS_RULE_ENTRY}\n${rules}`;
}
const archives = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
beforeAll(() => fake.install());
afterAll(() => { fake.uninstall(); archives.mockRestore(); });
const governed = (cell: Cell) => ['named-agent', 'child', 'cron'].includes(cell.caller);
const manager = (cell: Cell) => cell.role === 'owner' || cell.role === 'manager';
// replica-local: one test process seeds each synthetic workspace once.
const prepared = new Set<string>();

async function volume(cell: Cell) {
  if (prepared.has(cell.projectId)) return;
  prepared.add(cell.projectId);
  await allowAgentsToConfigureOthers(cell.projectId, cell.accountId);
  const volumeId = `vol_${cell.projectId.replaceAll('-', '')}`;
  fake.volumes.set(volumeId, new Map([
    [V1, new Map([['kortix.yaml', manifest(cell)], ['notes.md', 'First version.\n']])],
    [V2, new Map([['kortix.yaml', manifest(cell)], ['notes.md', 'Second version.\n']])],
  ]));
  await db.insert(configVolumes).values({ projectId: cell.projectId, volumeId, headVersionId: V2 });
  await updateProjectRows(eq(projectsView.projectId, cell.projectId), { metadata: metadataReplace({ experimental: { config_volume: true, path_access: false, change_request_automerge: true } }) });
  if (governed(cell)) {
    const [agent] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!agent) throw new Error('No governed identity');
    const role = manager(cell) ? 'manager' : 'member';
    const assigned = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${agent.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = ${role} and scope_type = 'project' returning assignment_id`);
    expect(assigned).toHaveLength(1);
    invalidateIamCacheForUser(agent.id);
  }
}

// Nested preview values are redacted; assert a scalar route result and the
// exact durable state for writes, and read back version content for reads.
async function call(cell: Cell, id: string, input: NonNullable<Parameters<Cell['request']>[1]>, permitted: boolean, positive: (body: unknown) => void | Promise<void>, unchanged: () => Promise<void> = async () => {}) {
  // Config saves reconcile the manifest's rules. Each operation starts with
  // the cell's declared policy, not the previous save's reconciled policy.
  await db.delete(connectorProjectPolicies).where(and(eq(connectorProjectPolicies.projectId, cell.projectId), eq(connectorProjectPolicies.match, `kortix.${id}`)));
  if (cell.policy !== 'allow') await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: `kortix.${id}`, action: cell.policy === 'deny' ? 'block' : 'require_approval', position: 0 });
  await allowAgentsToConfigureOthers(cell.projectId, cell.accountId);
  const response = await cell.request(id, input);
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation: id });
    await unchanged();
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const execution = await cell.approvalId(response, id);
    await unchanged();
    expect(await cell.held(execution)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(execution, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') { await unchanged(); return; }
    await cell.runHeldCall(execution);
    const final = await cell.held(execution);
    if (cell.decision === 'deny') { expect(final).toMatchObject({ state: 'cancelled' }); await unchanged(); }
    else if (!permitted) { expect(final).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } }); await unchanged(); }
    else {
      expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      if (typeof final?.outcome?.output_preview !== 'string') throw new Error('No held output');
      const output: unknown = JSON.parse(final.outcome.output_preview);
      expect(output).toMatchObject({ status: id === 'config.export.run' ? 202 : 200 });
      if (!output || typeof output !== 'object' || !('data' in output)) throw new Error('No route data');
      await positive(output.data);
    }
  } else {
    expect(response.status, await response.clone().text()).toBe(permitted ? (id === 'config.export.run' ? 202 : 200) : 403);
    if (permitted) await positive(await response.json());
    else { expect(await response.json()).toMatchObject({ error: expect.anything() }); await unchanged(); }
  }
}

registerAuthorizationMatrix('git-config-versions-export', {
  'config.versions.list': async cell => {
    await volume(cell);
    await call(cell, 'config.versions.list', {}, manager(cell) && cell.caller !== 'service-account', async body => {
      expect(body).toMatchObject({ head: V2 });
      // The replay's envelope proves a successful read; use the person's
      // unredacted positive control for the same seeded version list.
      const readback = await cell.request('config.versions.list', { credential: cell.person });
      expect(readback.status).toBe(200);
      expect(await readback.json()).toMatchObject({ head: V2, versions: [expect.objectContaining({ id: V2 }), expect.objectContaining({ id: V1 })] });
    });
  },
  'config.versions.get': async cell => {
    await volume(cell);
    await call(cell, 'config.versions.get', { params: { versionId: V2 } }, manager(cell) && cell.caller !== 'service-account', async () => {
      const readback = await cell.request('config.versions.get', { params: { versionId: V2 }, credential: cell.person });
      expect(readback.status).toBe(200);
      expect(await readback.json()).toMatchObject({ version: { id: V2 }, files: expect.arrayContaining([expect.objectContaining({ path: 'notes.md', size: 16 })]), diff: expect.arrayContaining([expect.objectContaining({ path: 'notes.md', status: 'changed', patch: expect.stringContaining('+Second version.') })]) });
    });
  },
  'config.changes.create': async cell => { await configWrite(cell, 'config.changes.create'); },
  'config.restore': async cell => { await configWrite(cell, 'config.restore'); },
  'config.versions.revert': async cell => { await configWrite(cell, 'config.versions.revert'); },
  'config.export.get': async cell => {
    await volume(cell);
    await db.update(configVolumes).set({ headVersionId: V2 }).where(eq(configVolumes.projectId, cell.projectId));
    await call(cell, 'config.export.get', {}, cell.caller === 'service-account' || cell.role !== 'none', body => {
      expect(body).toMatchObject({ status: null, code: null, paused: false, head_version_id: V2, last_version_id: null, up_to_date: false, branch: 'kortix' });
    });
  },
  'config.export.set': async cell => {
    await volume(cell);
    const stored = async () => (await db.select().from(configGitExports).where(eq(configGitExports.projectId, cell.projectId)))[0];
    const before = await stored();
    await db.update(configVolumes).set({ headVersionId: V2 }).where(eq(configVolumes.projectId, cell.projectId));
    const response = await cell.request('config.export.set', { body: { paused: true } });
    if (cell.sessionCaller) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation: 'config.export.set' });
      expect(await stored()).toEqual(before);
    } else if (cell.caller === 'person' && manager(cell)) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ paused: true, head_version_id: V2 });
      expect(await stored()).toMatchObject({ pausedBy: cell.userId, pausedAt: expect.any(Date) });
      const resumed = await cell.request('config.export.set', { body: { paused: false } });
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toMatchObject({ paused: false, paused_at: null });
      expect(await stored()).toMatchObject({ pausedBy: null, pausedAt: null });
    } else {
      expect(response.status).toBe(403);
      expect(await stored()).toEqual(before);
    }
  },
  'config.export.run': async cell => {
    await volume(cell);
    const old = new Date('2026-01-01T00:00:00Z');
    await db.insert(configGitExports).values({ projectId: cell.projectId, status: 'failed', failedHeadVersionId: V2, nextAttemptAt: old }).onConflictDoNothing();
    const stored = async () => (await db.select().from(configGitExports).where(eq(configGitExports.projectId, cell.projectId)))[0];
    const before = await stored();
    await call(cell, 'config.export.run', {}, manager(cell) && cell.caller !== 'service-account', async body => {
      expect(body).toMatchObject({ status: 'due' });
      expect((await stored())?.failedHeadVersionId).toBeNull();
      expect((await stored())?.nextAttemptAt?.getTime()).toBeGreaterThan(old.getTime());
    }, async () => { expect(await stored()).toEqual(before); });
  },
}, { metadata: { experimental: { config_volume: true, path_access: false, change_request_automerge: true } } });

async function configWrite(cell: Cell, id: string) {
  await volume(cell);
  const volumeId = `vol_${cell.projectId.replaceAll('-', '')}`;
  const versions = fake.volumes.get(volumeId);
  if (!versions) throw new Error('No seeded volume');
  // Each operation starts on the same valid two-version history, rather
  // than borrowing a mutation from the preceding operation in this cell.
  for (const version of versions.keys()) if (version !== V1 && version !== V2) versions.delete(version);
  await db.update(configVolumes).set({ headVersionId: V2 }).where(eq(configVolumes.projectId, cell.projectId));
  const expected = id === 'config.changes.create' ? 'Saved by matrix.\n' : 'First version.\n';
  const input = id === 'config.changes.create'
    ? { body: { files: [{ path: 'notes.md', content: expected }], removes: [], base: V2, message: 'Matrix config save' } }
    : id === 'config.restore' ? { body: { version: V1, paths: ['notes.md'] } } : { params: { versionId: V2 }, body: {} };
  const stored = async () => (await db.select({ head: configVolumes.headVersionId }).from(configVolumes).where(eq(configVolumes.projectId, cell.projectId)))[0]?.head;
  const unchanged = async () => { expect(await stored()).toBe(V2); expect(versions.size).toBe(2); };
  await call(cell, id, input, manager(cell) && cell.caller !== 'service-account', async body => {
    expect(body).toMatchObject({ status: 'applied', noop: false });
    const head = await stored();
    if (!head) throw new Error('No head after save');
    expect(head).not.toBe(V2);
    const content = versions.get(head)?.get('notes.md');
    expect(typeof content === 'string' ? content : new TextDecoder().decode(content)).toBe(expected);
  }, unchanged);
}
