/**
 * Sharing a config tree path while `path_access` is on (Drive-style Access
 * Plan A2.5). Maps to spec §10b (DRIVE-8). The operator imports a split
 * config, turns `config_volume` on, then `path_access` on (which seeds each
 * agent's config grants). The owner shares `/Agents/scout.yaml` with a person
 * at read, with the agent `worker` at write and with a second person at
 * write; the share reads back with the role rule as general access. A person
 * who writes the file but does not manage it cannot share it. Every fixture
 * is synthetic.
 */
import { flow } from '../core/flow';
import { waitForStatus } from '../core/poll';
import { openWorld } from '../fixtures/agent-principals';
import { asPlatformAdmin } from '../fixtures/enterprise-access';
import { setFeatureAsOperator } from '../fixtures/feature-flags';

const IMPORT = '/v1/admin/api/projects/:id/config-volume/import';
const FEATURES = '/v1/admin/api/projects/:id/features';
const ACCESS = '/v1/drives/:driveId/access';
const GRANT = '/v1/drives/:driveId/access/:grantId';

/** A split config: the root imports `agents/`; two agents, one file each. */
const SHARE_START: Record<string, string> = {
  'kortix.yaml': ['project:', '  name: example-org-share', 'default_agent: worker', 'imports:', '  - agents/', ''].join('\n'),
  'agents/worker.yaml': ['agents:', '  worker:', '    description: The sessions agent.', '    tools: "*"', '    kortix_permissions: [project.read, project.file.read]', ''].join('\n'),
  'agents/scout.yaml': ['agents:', '  scout:', '    description: Finds sources.', '    tools: "*"', '    kortix_permissions: [project.read]', ''].join('\n'),
};

type Grant = { grantId: string; path: string; inherited: boolean; principalType: string; principalId: string; label: string; level: string };
type Access = { path: string; access: string; grantable: boolean; grants: Grant[]; generalAccess?: { action: string; level: string; others: string } };

const fail = (what: string, got: unknown): never => {
  throw new Error(`${what}; got ${typeof got === 'string' ? got : JSON.stringify(got)}`);
};

flow(
  'DRIVE-8',
  {
    domain: 'drives',
    requires: ['database', 'configVolume'],
    timeoutMs: 180_000,
    routes: [`POST ${IMPORT}`, `PUT ${FEATURES}`, 'GET /v1/drives', `GET ${ACCESS}`, `PUT ${ACCESS}`, `DELETE ${GRANT}`],
  },
  async (ctx) => {
    const { team, project, world } = await openWorld(ctx);
    const operator = asPlatformAdmin(ctx);
    const owner = ctx.client.as(ctx.P.OWNER);
    const reader = await team.addMember('member');
    const writer = await team.addMember('member');
    for (const p of [reader, writer]) await team.grantProjectRole(project.id, p.userId!, 'user');
    let driveId = '';
    const listFiles = { query: { projectId: project.id } };
    const path = '/Agents/scout.yaml';
    const accessOf = async (as: typeof owner, at = path) => (await as.get(ACCESS, { params: { driveId }, query: { path: at } })).status(200).json<Access>();
    let readerGrant = '';
    try {
      await ctx.step('the config (kortix.yaml importing agents/, agents/worker.yaml, agents/scout.yaml) is committed to main', async () => {
        await world.commitToMain(SHARE_START, 'ke2e: a split config to share');
      });

      await ctx.step('the operator imports it, turns config_volume on, then path_access on → 200 each', async () => {
        (await operator.post(IMPORT, undefined, { params: { id: project.id } })).status(200).body().has('$.status', 'imported');
        await setFeatureAsOperator(ctx, project.id, 'config_volume', true);
        (await operator.put(FEATURES, { feature: 'path_access', enabled: true }, { params: { id: project.id } })).status(200).body().has('$.enabled', true);
      });

      await ctx.step('OWNER opens Files → the project drive; both members reach it', async () => {
        driveId = (await owner.get('/v1/drives', listFiles)).status(200).json<{ drives: Array<{ driveId: string }> }>().drives[0]!.driveId;
        // Each API process caches membership for up to 15 s.
        for (const p of [reader, writer]) await waitForStatus(() => ctx.client.as(p).get('/v1/drives', listFiles), 200);
      });

      await ctx.step(`OWNER shares ${path} with a person at read, the agent worker at write and a second person at write → 200 {grantId} each`, async () => {
        const share = async (principalType: string, principalId: string, level: string) => {
          const r = (await owner.put(ACCESS, { path, principalType, principalId, level }, { params: { driveId } })).status(200);
          const { grantId } = r.json<{ grantId: string }>();
          if (!grantId) fail('a grant id', r.json());
          return grantId;
        };
        readerGrant = await share('user', reader.userId!, 'read');
        await share('agent', 'worker', 'write');
        await share('user', writer.userId!, 'write');
      });

      await ctx.step(`OWNER reads ${path}'s access → manage; the three shares on the file; general access: project.agent.write manages, everyone else reads`, async () => {
        const access = await accessOf(owner);
        if (access.access !== 'manage' || !access.grantable) fail('the owner manages and may share', access);
        const g = access.generalAccess;
        if (g?.action !== 'project.agent.write' || g.level !== 'manage' || g.others !== 'read') fail('the role rule as general access', g);
        const own = access.grants
          .filter((x) => x.path === path && x.label !== 'scout')
          .map((x) => `${x.principalType}:${x.principalType === 'agent' ? x.label : x.principalId}:${x.level}`)
          .sort();
        const want = [`agent:worker:write`, `user:${reader.userId}:read`, `user:${writer.userId}:write`].sort();
        if (JSON.stringify(own) !== JSON.stringify(want)) fail(`the shares ${want.join(', ')}`, own);
        if (!access.grants.some((x) => x.path === path && x.grantId === readerGrant)) fail('the read grant by its id', access.grants);
      });

      await ctx.step(`the person with write reads ${path} at write and cannot share it → 403; the reader's grant stays read`, async () => {
        const asWriter = ctx.client.as(writer);
        const mine = await accessOf(asWriter);
        if (mine.access !== 'write') fail('the writer reads it at write', mine.access);
        (await asWriter.put(ACCESS, { path, principalType: 'user', principalId: reader.userId!, level: 'write' }, { params: { driveId } })).status(403);
        (await asWriter.del(GRANT, { params: { driveId, grantId: readerGrant } })).status(403);
        const kept = (await accessOf(owner)).grants.find((x) => x.grantId === readerGrant);
        if (kept?.level !== 'read') fail("the reader's grant is still read", kept);
      });

      await ctx.step('a path the config does not hold → 404; ANON → 401', async () => {
        (await owner.put(ACCESS, { path: '/Agents/nobody.yaml', principalType: 'user', principalId: reader.userId!, level: 'read' }, { params: { driveId } })).status(404);
        (await ctx.client.as(ctx.P.ANON).get(ACCESS, { params: { driveId }, query: { path } })).status(401);
      });

      await ctx.step("OWNER removes the reader's grant → 204; the access no longer lists it", async () => {
        (await owner.del(GRANT, { params: { driveId, grantId: readerGrant } })).status(204);
        if ((await accessOf(owner)).grants.some((x) => x.grantId === readerGrant)) fail('the grant is gone', readerGrant);
      });
    } finally {
      await setFeatureAsOperator(ctx, project.id, 'path_access', null).catch(() => undefined);
      await world.close();
    }
  },
);
