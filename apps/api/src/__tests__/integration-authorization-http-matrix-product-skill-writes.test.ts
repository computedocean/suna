import { afterAll, expect } from 'bun:test';
import { eq } from 'drizzle-orm';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { execFileSync } from 'node:child_process';

/* eslint-disable no-restricted-properties -- The manifest writer explicitly checks this test-only local-repository opt-in at runtime. */
// The inspected local Git helper creates only throwaway bare repositories and their mirror cache.
const previous = process.env.KORTIX_LOCAL_DEV;
process.env.KORTIX_LOCAL_DEV = '1';
afterAll(() => { if (previous === undefined) delete process.env.KORTIX_LOCAL_DEV; else process.env.KORTIX_LOCAL_DEV = previous; });

registerAuthorizationMatrix('product-skill-writes', Object.fromEntries(['skills.create', 'skills.remove'].map(operation => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const removing = operation === 'skills.remove';
    const upstream = createLocalGitUpstream('matrix-skill', {
      'kortix.yaml': 'default_agent: fixture-agent\nagents:\n  fixture-agent:\n    tools: "*"\nskills:\n  synthetic: skills/synthetic\n',
      'skills/synthetic/SKILL.md': '---\nname: synthetic\ndescription: Synthetic fixture\n---\n\n# Synthetic\n',
    });
    try {
      await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl, defaultBranch: 'main' });
      const before = upstream.tip();
      const input = removing ? { body: { folder: 'skills/synthetic', confirm: true } }
        : { body: { name: 'New synthetic skill', description: 'Local authorization fixture', body: '# New synthetic skill\n\nSynthetic content.\n' } };
      const member = cell.role !== 'none' || cell.caller === 'service-account';
      const governed = cell.caller === 'named-agent' || cell.caller === 'child' || cell.caller === 'cron';
      const manager = governed || ((cell.caller === 'person' || cell.caller === 'my-kortix') && (cell.role === 'owner' || cell.role === 'manager'));
      const allowed = member && manager;
      const changed = () => {
        expect(upstream.tip()).not.toBe(before);
        const files = execFileSync('git', ['--git-dir', upstream.repoUrl, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n');
        const manifest = execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:kortix.yaml'], { encoding: 'utf8' });
        if (removing) {
          expect(files).not.toContain('skills/synthetic/SKILL.md');
          expect(manifest).not.toContain('skills/synthetic');
        } else {
          expect(files).toContain('skills/new-synthetic-skill/SKILL.md');
          expect(manifest).toContain('skills/new-synthetic-skill');
          expect(execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:skills/new-synthetic-skill/SKILL.md'], { encoding: 'utf8' })).toContain('Synthetic content.');
        }
      };
      const response = await cell.request(operation, input);
      if (cell.sessionCaller && cell.policy === 'deny') {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
        expect(upstream.tip()).toBe(before);
      } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
        const id = await cell.approvalId(response, operation);
        expect(upstream.tip()).toBe(before);
        expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
        if (cell.role !== 'none') {
          await cell.runHeldCall(id);
          if (cell.decision === 'deny') {
            expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
            expect(upstream.tip()).toBe(before);
          } else if (allowed) {
            expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${removing ? 200 : 201}`) } });
            changed();
          } else {
            expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
            expect(upstream.tip()).toBe(before);
          }
        }
      } else if (allowed) {
        expect(response.status, operation).toBe(removing ? 200 : 201);
        expect(await response.json()).toMatchObject(removing ? { ok: true, removed: ['skills/synthetic/SKILL.md'] } : { ok: true, slug: 'new-synthetic-skill', path: 'skills/new-synthetic-skill/SKILL.md' });
        changed();
      } else {
        expect(response.status, operation).toBe(403);
        expect(upstream.tip()).toBe(before);
      }
    } finally { upstream.remove(); }
  },
])));
