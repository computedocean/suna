import { afterAll, beforeAll, expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { drives, evalJobs, evalTrials } from '@kortix/db';
import { EvalJobConfigSchema } from '@kortix/api-contract';
import { db } from '../shared/db';
import { ensureProjectDrive } from '../drives/service';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { fakePlatinum } from './helpers/fake-config-volume';

// Existing volume-protocol fake; every file request is intercepted before it can leave the process.
const fake = fakePlatinum();
beforeAll(() => fake.install());
afterAll(() => {
  fake.uninstall();
});
const operations = ['evals.jobs.trials.get', 'evals.jobs.trials.files.get', 'evals.jobs.rerun'];
registerAuthorizationMatrix('product-eval-trial-content', Object.fromEntries(operations.map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const upstream = createLocalGitUpstream('matrix-eval-trial', {
      'kortix.yaml': 'agents:\n  fixture-agent:\n    tools: "*"\n',
      'tasks/synthetic/task.toml': 'version = "1.0"\n',
      'tasks/synthetic/instruction.md': 'A synthetic trial instruction.\n',
      'tasks/synthetic/tests/test.sh': '#!/bin/sh\necho 1\n',
    });
    try {
      await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl, defaultBranch: 'main' });
      const drive = await ensureProjectDrive(cell.accountId, cell.projectId);
      await db.update(drives).set({ platinumVolumeId: drive.platinumVolumeName }).where(eq(drives.driveId, drive.driveId));
      const files = new Map<string, string>([['Evals/synthetic/synthetic-trial/result.json', '{"synthetic":true}\n']]);
      fake.volumes.set(drive.platinumVolumeName, new Map([['', files]]));
      const [job] = await db.insert(evalJobs).values({ projectId: cell.projectId, accountId: cell.accountId, jobName: 'synthetic', commitSha: upstream.tip(), config: EvalJobConfigSchema.parse({}), folder: '/Evals/synthetic', status: 'completed', driveId: drive.driveId }).returning();
      if (!job) throw new Error('Missing synthetic eval job');
      const [trial] = await db.insert(evalTrials).values({ jobId: job.jobId, projectId: cell.projectId, trialName: 'synthetic-trial', taskName: 'synthetic', taskRef: { kind: 'repo', path: 'tasks/synthetic' }, agent: 'oracle', attempt: 1, status: 'completed' }).returning();
      if (!trial) throw new Error('Missing synthetic eval trial');
      const rerun = operation === 'evals.jobs.rerun';
      const input: Parameters<AuthorizationMatrixCell['request']>[1] = rerun ? { params: { jobId: job.jobId }, body: { scope: 'all' } }
        : { params: { jobId: job.jobId, trialId: trial.trialId }, ...(operation.endsWith('.files.get') ? { query: { path: 'result.json' } } : {}) };
      const state = async () => ({ jobs: await db.select().from(evalJobs).where(eq(evalJobs.projectId, cell.projectId)), trials: await db.select().from(evalTrials).where(eq(evalTrials.projectId, cell.projectId)), files: new Map(files), writes: fake.writes.length });
      const before = await state();
      const allowed = (cell.role !== 'none' || cell.caller === 'service-account') && !(rerun && cell.caller === 'cron');
      const changed = async () => {
        if (rerun) {
          const after = await state();
          expect(after.jobs).toHaveLength(2);
          expect(after.jobs.find(row => row.rerunOf === job.jobId)).toMatchObject({ status: 'queued', commitSha: upstream.tip() });
          expect(after.trials).toHaveLength(2);
          expect(after.trials.filter(row => row.trialId !== trial.trialId)).toEqual([expect.objectContaining({ status: 'queued', sessionId: null })]);
        } else expect(await state()).toEqual(before);
      };
      const response = await cell.request(operation, input);
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
        expect(await state()).toEqual(before);
      } else if (cell.sessionCaller && rerun && cell.caller === 'cron') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'agent_boundary', operation });
        expect(await state()).toEqual(before);
      } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
        const id = await cell.approvalId(response, operation);
        expect(await state()).toEqual(before);
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : allowed ? { state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${rerun ? 201 : 200}`) } } : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
          if (cell.decision === 'approve' && allowed) await changed();
          else expect(await state()).toEqual(before);
        }
      } else if (allowed) {
        expect(response.status, operation).toBe(rerun ? 201 : 200);
        if (operation.endsWith('.files.get')) expect(await response.text()).toBe('{"synthetic":true}\n');
        else if (rerun) expect(await response.json()).toMatchObject({ job: { rerun_of: job.jobId, status: 'queued' } });
        else expect(await response.json()).toMatchObject({ trial: { trial_id: trial.trialId, session_id: null }, instruction: cell.caller === 'service-account' || ((cell.caller === 'person' || cell.caller === 'my-kortix') && cell.role === 'member') ? null : 'A synthetic trial instruction.', files: [{ path: 'result.json', size: Buffer.byteLength('{"synthetic":true}\n') }] });
        await changed();
      } else {
        expect(response.status, operation).toBe(403);
        expect(await state()).toEqual(before);
      }
      await db.delete(evalJobs).where(eq(evalJobs.projectId, cell.projectId));
      fake.volumes.delete(drive.platinumVolumeName);
    } finally { upstream.remove(); }
  },
])), { metadata: { experimental: { evals: true } } });
