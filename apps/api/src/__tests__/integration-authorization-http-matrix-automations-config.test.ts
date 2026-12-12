import assert from 'node:assert/strict';
import { afterAll, expect, spyOn } from 'bun:test';
import { MemoryConfigArchiveStore } from '../config-releases/__tests__/fakes';
import * as archiveStore from '../config-releases/store';
import { projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { execFileSync } from 'node:child_process';
import { parse } from 'yaml';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { assignRole, SYSTEM_ACTOR } from '../iam/assignments';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
import { handBackClaims } from '../projects/surface';

await handBackClaims(0);
const storage = spyOn(archiveStore, 'getConfigArchiveStore').mockReturnValue(new MemoryConfigArchiveStore());
afterAll(() => storage.mockRestore());

type Input = NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>;
const manifest = `kortix_version: 3
default_agent: fixture-agent
project:
  name: synthetic-config-writes
agents:
  fixture-agent:
    primary: true
    prompt: Maintain the synthetic ledger.
    tools: "*"
  alternate:
    prompt: Review the synthetic ledger.
    tools: "*"
triggers:
  - slug: synthetic-nightly
    type: cron
    agent: fixture-agent
    cron: "0 0 1 1 *"
    prompt: Check the synthetic ledger.
    enabled: false
`;

// eslint-disable-next-line no-restricted-properties -- Existing local-only Git writer opt-in, restored after this suite.
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// eslint-disable-next-line no-restricted-properties -- Only synthetic absolute-path repositories can use the local writer.
process.env.KORTIX_LOCAL_DEV = '1';
afterAll(() => {
  // eslint-disable-next-line no-restricted-properties -- Restore the suite-owned opt-in.
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  // eslint-disable-next-line no-restricted-properties -- Restore the suite-owned opt-in.
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
});
// replica-local: each synthetic project owns one temporary Git repo until this test process finishes its background reads.
const upstreams = new Map<string, ReturnType<typeof createLocalGitUpstream>>();
afterAll(() => { for (const upstream of [...upstreams.values()].reverse()) upstream.remove(); });

async function mutation(cell: AuthorizationMatrixCell, operation: string, input: Input, verify: (text: string) => void, status = 200) {
  let upstream = upstreams.get(cell.projectId);
  if (!upstream) {
    upstream = createLocalGitUpstream(`matrix-config-${cell.projectId}`, { 'kortix.yaml': manifest });
    upstreams.set(cell.projectId, upstream);
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl });
    if (cell.sessionId) await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent', metadata: { repository_access: true } }).where(eq(projectSessions.sessionId, cell.sessionId));
  }
  const beforeText = execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:kortix.yaml'], { encoding: 'utf8' });
  if (cell.sessionCaller && cell.caller !== 'my-kortix') {
    const id = await ensureAgentServiceAccount({ accountId: cell.accountId, projectId: cell.projectId, agentName: 'fixture-agent' });
    await assignRole(SYSTEM_ACTOR, cell.accountId, { principal: { type: 'service_account', id }, roleKey: 'member', scope: { type: 'project', id: cell.projectId }, source: 'seed' });
  }
  const before = upstream.tip();
  const permitted = (cell.caller === 'person' || cell.caller === 'my-kortix') && ['owner', 'manager'].includes(cell.role);
  // Configuring any default agent needs the configure-other-agents boundary.
  const boundary = operation === 'default_agent.set' && cell.sessionCaller && cell.caller !== 'my-kortix';
  const response = await cell.request(operation, input);
  let ran = false;
  if (cell.sessionCaller && (boundary || cell.policy === 'deny')) {
    expect(response.status, operation).toBe(403);
    expect(await response.json()).toMatchObject({ operation, code: boundary && cell.policy !== 'deny' ? 'agent_boundary' : 'policy_block' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(upstream.tip()).toBe(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      ran = cell.decision === 'approve' && permitted;
      expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' }
        : permitted ? { state: 'ok', outcome: { output_preview: expect.stringContaining(`"status":${status}`) } }
          : { state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
    }
  } else {
    expect(response.status, operation).toBe(permitted ? status : 403);
    ran = permitted;
    if (ran) expect(await response.json()).toMatchObject(operation.startsWith('triggers.') && operation !== 'triggers.delete' ? { triggers: expect.any(Array) } : { ok: true });
  }
  expect(upstream.tip() !== before).toBe(ran);
  const text = execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:kortix.yaml'], { encoding: 'utf8' });
  if (ran) verify(text);
  else expect(text).toBe(beforeText);
  if (ran && operation === 'default_agent.set') {
    const [row] = await db.select({ metadata: projectsView.metadata }).from(projectsView).where(eq(projectsView.projectId, cell.projectId));
    expect(row?.metadata).toMatchObject({ default_agent: 'alternate' });
  }
}

registerAuthorizationMatrix('automations-config', {
  'agents.config.set': async cell => mutation(cell, 'agents.config.set', { params: { agentName: 'fixture-agent' }, body: { title: 'Updated synthetic ledger', tools: '*', connectors: '*', behavior: { primary: true, prompt: 'Maintain the synthetic ledger.' } } }, text => {
    const loaded = parse(text);
    expect(loaded.agents['fixture-agent'].title).toBe('Updated synthetic ledger');
  }),
  'agents.scope.set': async cell => mutation(cell, 'agents.scope.set', { params: { agentName: 'fixture-agent' }, body: { connectors: [] } }, text => {
    const loaded = parse(text);
    expect(loaded.agents['fixture-agent'].connectors).toBeUndefined();
  }),
  'default_agent.set': async cell => mutation(cell, 'default_agent.set', { body: { agent: 'alternate' } }, text => {
    expect(parse(text).default_agent).toBe('alternate');
  }),
  'triggers.create': async cell => mutation(cell, 'triggers.create', { body: { name: 'Synthetic second', slug: 'synthetic-second', type: 'cron', agent: 'fixture-agent', cron: '0 0 1 1 *', enabled: false, prompt_template: 'Check the synthetic ledger.' } }, text => {
    const loaded = parse(text);
    assert(Array.isArray(loaded.triggers));
    expect(loaded.triggers).toEqual(expect.arrayContaining([expect.objectContaining({ slug: 'synthetic-second', enabled: false })]));
  }, 201),
  'triggers.update': async cell => mutation(cell, 'triggers.update', { params: { slug: 'synthetic-nightly' }, body: { name: 'Renamed synthetic nightly' } }, text => {
    expect(text).toContain('Renamed synthetic nightly');
  }),
  'triggers.delete': async cell => mutation(cell, 'triggers.delete', { params: { slug: 'synthetic-nightly' } }, text => {
    expect(text).not.toContain('synthetic-nightly');
  }),
});
