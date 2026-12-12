import { afterAll, expect } from 'bun:test';
import { EvalJobConfigSchema } from '@kortix/api-contract';
import { evalJobs, evalTrials } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Only the availability predicate reads this value. These DB-only job contracts hold no Drive or sandbox id.
const previous = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-inert-unusable';
afterAll(() => { config.PLATINUM_API_KEY = previous; });
const operations = ['evals.jobs.list', 'evals.jobs.get', 'evals.jobs.compare', 'evals.jobs.trials.list', 'evals.jobs.cancel', 'evals.jobs.trials.cancel', 'evals.jobs.trials.retry', 'evals.jobs.delete'];
registerAuthorizationMatrix('product-eval-jobs', Object.fromEntries(operations.map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const deleting = operation === 'evals.jobs.delete';
    const retrying = operation === 'evals.jobs.trials.retry';
    const [job] = await db.insert(evalJobs).values({ projectId: cell.projectId, accountId: cell.accountId, jobName: 'synthetic-job', config: EvalJobConfigSchema.parse({ verifier: { env: { SYNTHETIC_VALUE: 'inert' } } }), folder: '/Evals/synthetic-job', status: deleting || retrying ? 'completed' : 'queued' }).returning();
    const [other] = await db.insert(evalJobs).values({ projectId: cell.projectId, accountId: cell.accountId, jobName: 'synthetic-comparison', config: EvalJobConfigSchema.parse({}), folder: '/Evals/synthetic-comparison', status: 'completed' }).returning();
    if (!job || !other) throw new Error('Missing synthetic eval job');
    const [trial] = await db.insert(evalTrials).values({ jobId: job.jobId, projectId: cell.projectId, trialName: 'synthetic-trial', taskName: 'synthetic-task', taskRef: { kind: 'repo', path: 'evals/synthetic-task' }, agent: 'oracle', attempt: 1, status: retrying ? 'completed' : 'queued' }).returning();
    if (!trial) throw new Error('Missing synthetic eval trial');
    const input: Parameters<AuthorizationMatrixCell['request']>[1] = operation === 'evals.jobs.list' ? {}
      : operation === 'evals.jobs.compare' ? { query: { jobs: `${job.jobId},${other.jobId}` } }
      : operation.includes('.trials.') && operation !== 'evals.jobs.trials.list' ? { params: { jobId: job.jobId, trialId: trial.trialId } }
      : { params: { jobId: job.jobId } };
    const state = async () => ({ jobs: await db.select().from(evalJobs).where(eq(evalJobs.projectId, cell.projectId)).orderBy(evalJobs.jobId), trials: await db.select().from(evalTrials).where(eq(evalTrials.projectId, cell.projectId)).orderBy(evalTrials.trialId) });
    const before = await state();
    const member = cell.role !== 'none' || cell.caller === 'service-account';
    const governed = cell.caller === 'named-agent' || cell.caller === 'child' || cell.caller === 'cron';
    const manager = governed || ((cell.caller === 'person' || cell.caller === 'my-kortix') && (cell.role === 'owner' || cell.role === 'manager'));
    const allowed = member && (!deleting || manager);
    const status = retrying ? 201 : 200;
    const output = operation === 'evals.jobs.list' ? { total: 2, jobs: expect.arrayContaining([expect.objectContaining({ job_id: job.jobId })]) }
      : operation === 'evals.jobs.get' ? { job: { job_id: job.jobId, config: { verifier: { env: { SYNTHETIC_VALUE: '<redacted>' } } } } }
      : operation === 'evals.jobs.compare' ? { jobs: expect.arrayContaining([expect.objectContaining({ job_id: job.jobId }), expect.objectContaining({ job_id: other.jobId })]), rows: expect.arrayContaining([expect.objectContaining({ task_name: 'synthetic-task' })]) }
      : operation === 'evals.jobs.trials.list' ? { trials: [expect.objectContaining({ trial_id: trial.trialId, session_id: null })] }
      : deleting ? { ok: true }
      : retrying ? { trial: { retry: 1, status: 'queued', session_id: null } }
      : operation === 'evals.jobs.cancel' ? { job: { job_id: job.jobId, status: 'cancelled' } }
      : { trial: { trial_id: trial.trialId, status: 'cancelled', session_id: null } };
    const changed = async () => {
      const after = await state();
      if (deleting) {
        expect(after.jobs.map(row => row.jobId)).toEqual([other.jobId]);
        expect(after.trials).toEqual([]);
      } else if (retrying) {
        expect(after.trials).toHaveLength(2);
        expect(after.trials.find(row => row.retry === 1)).toMatchObject({ status: 'queued', sessionId: null });
      } else if (operation.endsWith('.cancel')) {
        expect(after.trials).toEqual([expect.objectContaining({ trialId: trial.trialId, status: 'cancelled', sessionId: null })]);
      } else expect(after).toEqual(before);
    };
    const response = await cell.request(operation, input);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(await state()).toEqual(before);
    } else if (cell.sessionCaller && retrying && cell.caller === 'cron') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'agent_boundary', operation });
      expect(await state()).toEqual(before);
    } else if (cell.sessionCaller && (cell.policy.startsWith('ask') || deleting)) {
      const id = await cell.approvalId(response, operation);
      expect(await state()).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'deny') {
          expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
          expect(await state()).toEqual(before);
        } else if (allowed) {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${status}`) } });
          await changed();
        } else {
          expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
          expect(await state()).toEqual(before);
        }
      }
    } else if (allowed) {
      expect(response.status, operation).toBe(status);
      expect(await response.json()).toMatchObject(output);
      await changed();
    } else {
      expect(response.status, operation).toBe(403);
      expect(await state()).toEqual(before);
    }
    await db.delete(evalJobs).where(eq(evalJobs.projectId, cell.projectId));
  },
])), { metadata: { experimental: { evals: true } } });
