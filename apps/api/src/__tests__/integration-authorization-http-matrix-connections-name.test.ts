import { afterAll, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { connectors, projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { parse } from 'yaml';
import { db } from '../shared/db';
import { projectsView, updateProjectRows } from '../workspaces/rows';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// eslint-disable-next-line no-restricted-properties -- Existing local-only Git writer opt-in, restored below.
const previousLocalDev = process.env.KORTIX_LOCAL_DEV;
// eslint-disable-next-line no-restricted-properties -- All fixture upstreams are synthetic absolute local paths.
process.env.KORTIX_LOCAL_DEV = '1';
afterAll(() => {
  // eslint-disable-next-line no-restricted-properties -- Restore the suite-owned opt-in.
  if (previousLocalDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  // eslint-disable-next-line no-restricted-properties -- Restore the suite-owned opt-in.
  else process.env.KORTIX_LOCAL_DEV = previousLocalDev;
});
// replica-local: retain suite-owned local Git repositories through background mirror reads.
const upstreams: ReturnType<typeof createLocalGitUpstream>[] = [];
afterAll(() => { for (const upstream of upstreams.reverse()) upstream.remove(); });

// eslint-disable-next-line kortix-api/layers -- Observe the real assembled HTTP replay without replacing its result.
const { app } = await import('../app');
const { installOperationExecutor } = await import('../shared/in-process-caller');
let replay: Response | null = null;
installOperationExecutor(async (request, env) => {
  const response = await app.fetch(request, env);
  replay = response.clone();
  return response;
});

registerAuthorizationMatrix('connections-name', {
  'connectors.name.set': async cell => {
    const operation = 'connectors.name.set';
    const upstream = createLocalGitUpstream('matrix-connector-name', { 'kortix.yaml': `kortix_version: 3
project:
  name: synthetic-connector-name
default_agent: fixture-agent
agents:
  fixture-agent:
    primary: true
    prompt: Maintain the synthetic ledger.
    tools: "*"
    connectors: [synthetic-name]
connectors:
  - slug: synthetic-name
    name: Synthetic original name
    provider: http
    base_url: https://inert.example.test
    auth:
      type: none
` });
    upstreams.push(upstream);
    await updateProjectRows(eq(projectsView.projectId, cell.projectId), { repoUrl: upstream.repoUrl });
    if (cell.sessionId) await db.update(projectSessions).set({ agentName: cell.caller === 'my-kortix' ? 'mykortix' : 'fixture-agent', metadata: { repository_access: true } })
      .where(eq(projectSessions.sessionId, cell.sessionId));
    const [connector] = await db.insert(connectors).values({ accountId: cell.accountId, projectId: cell.projectId,
      slug: 'synthetic-name', name: 'Synthetic original name', providerType: 'http',
      config: { baseUrl: 'https://inert.example.test', auth: { type: 'none' } },
    }).returning({ id: connectors.connectorId });
    if (!connector) throw new Error('Missing synthetic connector');
    const stored = async () => db.select().from(connectors).where(eq(connectors.connectorId, connector.id));
    const text = () => execFileSync('git', ['--git-dir', upstream.repoUrl, 'show', 'main:kortix.yaml'], { encoding: 'utf8' });
    const before = { tip: upstream.tip(), text: text(), rows: await stored() };
    const unchanged = async () => {
      expect(upstream.tip()).toBe(before.tip);
      expect(text()).toBe(before.text);
      expect(await stored()).toEqual(before.rows);
    };
    // Independent agents authorize their own unrestricted grant, not the
    // launcher's membership. A standalone service account has only member.
    const permitted = ['named-agent', 'child', 'cron'].includes(cell.caller) ||
      (['person', 'my-kortix'].includes(cell.caller) && ['owner', 'manager'].includes(cell.role));
    const success = async (response: Response) => {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true });
      expect(upstream.tip()).not.toBe(before.tip);
      expect(parse(text()).connectors).toEqual([{ slug: 'synthetic-name', name: 'Synthetic renamed connector',
        provider: 'http', base_url: 'https://inert.example.test', auth: { type: 'none' } }]);
      const rows = await stored();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ connectorId: connector.id, slug: 'synthetic-name', name: 'Synthetic renamed connector', providerType: 'http' });
    };
    const response = await cell.request(operation, { params: { slug: 'synthetic-name' }, body: { name: '  Synthetic renamed connector  ' } });
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      await unchanged();
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role === 'none') expect(await cell.held(id)).toMatchObject({ state: 'held' });
      else if (cell.decision === 'deny') {
        replay = null;
        await cell.runHeldCall(id);
        expect(replay).toBeNull();
        expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      } else {
        replay = null;
        await cell.runHeldCall(id);
        if (permitted) {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
          if (!replay) throw new Error('Missing approved rename HTTP replay');
          await success(replay);
          return;
        }
        expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      }
    } else if (permitted) {
      await success(response);
      return;
    } else {
      expect(response.status, `${cell.caller}/${cell.role}`).toBe(403);
      expect(await response.json()).toMatchObject(cell.role === 'none' && cell.caller !== 'service-account'
        ? { code: 'workspace_access_denied', error: 'You do not have access to this workspace' }
        : { code: cell.caller === 'service-account' ? 'service_account_scope_insufficient' : 'project_role_insufficient',
          action: 'project.connector.write', workspace_action: 'workspace.connector.write' });
    }
    await unchanged();
  },
});
