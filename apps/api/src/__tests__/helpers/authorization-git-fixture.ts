import { afterAll, expect, spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeRequests, connectorProjectPolicies, serviceAccounts } from '@kortix/db';
import { projectsView, updateProjectRows } from '../../workspaces/rows';
import { and, eq, sql } from 'drizzle-orm';
import { invalidateIamCacheForUser } from '../../iam/cache-invalidation';
import * as delivery from '../../projects/surface';
import * as archiveStore from '../../config-releases/store';
import { MemoryConfigArchiveStore } from '../../config-releases/__tests__/fakes';
import { db } from '../../shared/db';
import { operationById } from '../../shared/operation-registry';
import { registerAuthorizationMatrix } from './authorization-http-matrix';
import { createLocalGitUpstream } from './local-git-upstream';

type Cell = Parameters<Parameters<typeof registerAuthorizationMatrix>[1][string]>[0];
type Input = NonNullable<Parameters<Cell['request']>[1]>;

// The merge-by-number HTTP fixture's real branch ancestry: no remote provider,
// no invalid paths, and no unrelated-history merge failures.
const raw = 'kortix_version: 3\nagents:\n  helper:\n    prompt: Help.\n';
const upstream = createLocalGitUpstream('authorization-git', { 'kortix.yaml': raw });
const base = upstream.tip();
const work = mkdtempSync(join(tmpdir(), 'kortix-authorization-git-'));
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Kortix Test', '-c', 'user.email=test@kortix.invalid', ...args], { cwd: work, stdio: 'pipe' }).toString().trim();
git('clone', '-q', '--branch', 'main', upstream.repoUrl, '.');
writeFileSync(join(work, 'feature.txt'), 'matrix feature\n');
git('add', '.');
git('commit', '-q', '-m', 'matrix feature');
git('push', '-q', 'origin', 'HEAD:refs/heads/matrix-feature');
const head = git('rev-parse', 'HEAD');
// A merge publishes a derived archive in the background. Keep that provider
// inert too; the route, Git merge and persisted change request remain real.
const archives = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
// Keep the durable resume row, but never start a cloud daemon from this local suite.
const resume = spyOn(delivery, 'drainSessionLifecycleQueue').mockResolvedValue({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 });
afterAll(() => { archives.mockRestore(); resume.mockRestore(); upstream.remove(); rmSync(work, { recursive: true, force: true }); });

const sessionCaller = (cell: Cell) => cell.caller !== 'person' && cell.caller !== 'service-account';
const governed = (cell: Cell) => ['named-agent', 'child', 'cron'].includes(cell.caller);
const reader = (cell: Cell) => cell.caller === 'service-account' || cell.role !== 'none';
const writer = (cell: Cell) => cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager');
// replica-local: one test process seeds each synthetic workspace once.
const prepared = new Set<string>();

async function repository(cell: Cell) {
  if (prepared.has(cell.projectId)) return;
  prepared.add(cell.projectId);
  await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl, defaultBranch: 'main' });
  if (governed(cell)) {
    const [agent] = await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId));
    if (!agent) throw new Error('No governed identity');
    // These are assigned agent roles, not inherited launcher roles. The two
    // role groups deliberately exercise a read-only member and a manager.
    const role = writer(cell) ? 'manager' : 'member';
    const assigned = await db.execute(sql`insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, source)
      select ${cell.accountId}, 'service_account', ${agent.id}, role_id, 'project', ${cell.projectId}::uuid, 'system'
      from kortix.roles where account_id is null and key = ${role} and scope_type = 'project' returning assignment_id`);
    expect(assigned).toHaveLength(1);
    invalidateIamCacheForUser(agent.id);
  }
}

/** Policy is independent of route IAM: a held call still has to pass IAM when run. */
async function check(cell: Cell, id: string, input: Input, allowed: boolean, positive: (body: unknown) => void | Promise<void>, unchanged: () => Promise<void> = async () => {}) {
  const operation = operationById(id);
  expect(operation?.operation.exposure, id).toBe('agent');
  // A preceding merge reconciles rules from kortix.yaml. Restore this cell's
  // declared rule before each independent operation, not the preceding result.
  await db.delete(connectorProjectPolicies).where(and(eq(connectorProjectPolicies.projectId, cell.projectId), eq(connectorProjectPolicies.match, `kortix.${id}`)));
  if (cell.policy !== 'allow') await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: `kortix.${id}`, action: cell.policy === 'deny' ? 'block' : 'require_approval', position: 0 });
  const response = await cell.request(id, input);
  if (sessionCaller(cell) && cell.policy === 'deny') {
    expect(response.status, id).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation: id });
    await unchanged();
    return;
  }
  if (sessionCaller(cell) && cell.policy.startsWith('ask')) {
    const execution = await cell.approvalId(response, id);
    expect(await cell.held(execution)).toMatchObject({ state: 'held' });
    await unchanged();
    const resolution = await cell.resolve(execution, cell.decision);
    expect(resolution.status, id).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role === 'none') { await unchanged(); return; }
    await cell.runHeldCall(execution);
    const final = await cell.held(execution);
    if (cell.decision === 'deny') {
      expect(final).toMatchObject({ state: 'cancelled' });
      await unchanged();
    } else if (!allowed) {
      expect(final).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      await unchanged();
    } else {
      expect(final).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      if (typeof final?.outcome?.output_preview !== 'string') throw new Error(`No result for ${id}`);
      const output: unknown = JSON.parse(final.outcome.output_preview);
      expect(output).toMatchObject({ status: id === 'change_requests.create' ? 201 : 200 });
      if (!output || typeof output !== 'object' || !('data' in output)) throw new Error(`No route data for ${id}`);
      // The persisted preview redacts nested arrays and objects. Check its
      // scalar result, then read the same resource through the person's route.
      if (operation?.method === 'GET' || id === 'manifest.validate') {
        const readback = await cell.request(id, { ...input, credential: cell.person });
        expect(readback.status, id).toBe(200);
        const body: unknown = await readback.json();
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          const scalars = Object.fromEntries(Object.entries(body).filter(([, value]) => value === null || typeof value !== 'object'));
          expect(output.data).toMatchObject(scalars);
        }
        await positive(body);
      } else {
        await positive(output.data);
      }
    }
    return;
  }
  expect(response.status, `${id}: ${await response.clone().text()}`).toBe(allowed ? (id === 'change_requests.create' ? 201 : 200) : 403);
  const body: unknown = await response.json();
  if (allowed) await positive(body);
  else {
    expect(body).toMatchObject({ error: expect.anything() });
    await unchanged();
  }
}

async function cr(cell: Cell, status: 'open' | 'closed' = 'open') {
  await repository(cell);
  await db.delete(changeRequests).where(eq(changeRequests.projectId, cell.projectId));
  const creator = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : cell.userId;
  if (!creator) throw new Error('No fixture creator');
  const [row] = await db.insert(changeRequests).values({ accountId: cell.accountId, projectId: cell.projectId, number: 233,
    title: 'Matrix change', baseRef: 'main', headRef: 'matrix-feature', status, createdBy: creator,
    headCommitSha: head, baseCommitSha: base,
  }).returning();
  if (!row) throw new Error('No seeded change request');
  return row;
}


export { repository, check, cr, git, raw, head, base, upstream, reader, writer };
export type { Cell };
