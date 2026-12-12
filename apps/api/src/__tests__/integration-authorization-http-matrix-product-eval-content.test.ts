import { afterAll, expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { evalJobs } from '@kortix/db';
import { config } from '../config';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
// eslint-disable-next-line kortix-api/projects-surface -- Mint a real project-bound task id for the synthetic committed task.
import { encodeTaskId } from '../projects/evals/task-id';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// Only the availability predicate reads this key. Dry-run planning never starts a sandbox or writes Files.
const previousKey = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-inert-unusable';
afterAll(() => {
  config.PLATINUM_API_KEY = previousKey;
});
const instruction = 'Write a synthetic answer.\n';
const taskToml = '[task]\nname = "synthetic-task"\n';
const operations = ['evals.suites.list', 'evals.tasks.list', 'evals.tasks.get', 'evals.tasks.files.get', 'evals.tasks.results.list', 'evals.jobs.create'];
registerAuthorizationMatrix('product-eval-content', Object.fromEntries(operations.map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const upstream = createLocalGitUpstream('matrix-eval', {
      'kortix.yaml': 'agents:\n  fixture-agent:\n    tools: "*"\nevals:\n  synthetic:\n    tasks:\n      - path: tasks/synthetic\n    agents:\n      - name: oracle\n',
      'tasks/synthetic/task.toml': taskToml,
      'tasks/synthetic/instruction.md': instruction,
      'tasks/synthetic/tests/test.sh': '#!/bin/sh\necho 1\n',
      'tasks/synthetic/README.md': '# Synthetic task\n',
    });
    try {
      await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl, defaultBranch: 'main' });
      const commit = upstream.tip();
      const taskId = encodeTaskId(cell.projectId, { kind: 'repo', path: 'tasks/synthetic' }, commit);
      const input = operation === 'evals.tasks.list' ? { query: { suite: 'synthetic' } }
        : operation === 'evals.jobs.create' ? { body: { suite: 'synthetic', dry_run: true } }
        : operation === 'evals.suites.list' ? {}
        : { params: { taskId }, ...(operation === 'evals.tasks.files.get' ? { query: { path: 'instruction.md' } } : {}) };
      const before = await db.select().from(evalJobs).where(eq(evalJobs.projectId, cell.projectId));
      const unchanged = async () => {
        expect(upstream.tip()).toBe(commit);
        expect(await db.select().from(evalJobs).where(eq(evalJobs.projectId, cell.projectId))).toEqual(before);
      };
      const repoRead = operation.startsWith('evals.tasks.');
      const canReadRepo = cell.caller !== 'service-account' && !((cell.caller === 'person' || cell.caller === 'my-kortix') && cell.role === 'member');
      const allowed = (cell.role !== 'none' || cell.caller === 'service-account') && (!repoRead || canReadRepo) && !(operation === 'evals.jobs.create' && cell.caller === 'cron');
      const response = await cell.request(operation, input);
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      } else if (cell.sessionCaller && operation === 'evals.jobs.create' && cell.caller === 'cron') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'agent_boundary', operation });
      } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
        const id = await cell.approvalId(response, operation);
        await unchanged();
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
            : allowed ? { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }
              : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        }
      } else if (allowed) {
        expect(response.status, operation).toBe(200);
        if (operation === 'evals.tasks.files.get') expect(await response.text()).toBe(instruction);
        else {
          const body = await response.json();
          if (operation === 'evals.suites.list') expect(body).toMatchObject({ suites: [{ name: 'synthetic', error: null, config: { agents: [{ name: 'oracle' }] } }] });
          else if (operation === 'evals.tasks.list') expect(body).toMatchObject({ commit, tasks: [expect.objectContaining({ task_id: taskId, name: 'synthetic-task', instruction: instruction.trim() })] });
          else if (operation === 'evals.tasks.get') expect(body).toMatchObject({ task: { task_id: taskId, instruction: instruction.trim() }, task_toml: taskToml, readme: '# Synthetic task\n', files: expect.arrayContaining([expect.objectContaining({ path: 'instruction.md', size: Buffer.byteLength(instruction) })]) });
          else if (operation === 'evals.tasks.results.list') expect(body).toEqual({ results: [], summary: [] });
          else expect(body).toMatchObject({ commit, n_tasks: 1, n_trials: 1, tasks: ['synthetic-task'], agents: [{ name: 'oracle', model: null }] });
        }
      } else {
        expect(response.status, operation).toBe(403);
        if (repoRead && (cell.role !== 'none' || cell.caller === 'service-account')) expect(await response.json()).toMatchObject({ code: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient', action: 'project.file.read' });
      }
      await unchanged();
    } finally { upstream.remove(); }
  },
])), { metadata: { experimental: { evals: true } } });
