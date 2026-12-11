/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * what agents get across the Drive-style seed (Drive-style Access Plan A2.3).
 *
 * - The same config, `path_access` on in both: one workspace not seeded (the
 *   live agent rule decides), one seeded by the operator's switch (the config
 *   grants decide). Every agent sends the same 5 changes to both through
 *   `POST /v1/projects/:id/config/changes`. The status and outcome are the
 *   same; an agent held today stays held (T3). A held change names the
 *   write decision's level (`config_level_insufficient`, PR4) on both sides.
 *   One answer differs, by design: an agent whose list lacks
 *   `project.file.write` passes the operation gate (T9) and meets the
 *   route's own `project.file.read` check.
 * - After the seed, an agent's `kortix_permissions` move no level (T10): a
 *   list that adds the write actions opens no path, a list that drops one
 *   closes none.
 * - The gate lets only the config change, the restore and the revert through
 *   a list on a seeded workspace (T9): a config write grant changes nothing
 *   for `secrets.grant` or `connectors.agent_access.set`, which keep the list.
 * - The manifest validator warns, on a seeded workspace only, for a list
 *   that adds a path-deciding action.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Answer } from './helpers/path-access-seed-world';

const { AGENT, AUTOMERGE, CHANGES, FILE, LISTS, READS, SKILL, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { CONFIG_PATH_ACTION_WARNING, setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');

const world = pathAccessSeedWorld('kortix-path-seed-answers-');
const { fx, workspaceAt, configRows, send } = world;

beforeAll(() => world.setup('integration-path-access-seed-answers'));
afterAll(() => world.teardown());

const view = (a: Answer) => ({ agent: a.agent, change: a.change, status: a.status, outcome: a.outcome });

describe('across the seed: the same status and outcome for every agent and change', () => {
  test('writer saves everything, drafter stays held, reader stays refused; one answer changes by design', async () => {
    const live = await workspaceAt('unseeded');
    const seeded = await workspaceAt('seeded');
    const answers = { live: [] as Answer[], seeded: [] as Answer[] };
    for (const agent of Object.keys(LISTS)) {
      for (const change of Object.keys(CHANGES)) {
        answers.live.push(await send(live, agent, change));
        answers.seeded.push(await send(seeded, agent, change));
      }
    }
    expect(answers.seeded.map(view)).toEqual(answers.live.map(view));

    const at = (side: 'live' | 'seeded', agent: string, change: string) => {
      const a = answers[side].find((x) => x.agent === agent && x.change === change)!;
      return { status: a.status, outcome: a.outcome, code: a.code, action: a.action, reason: a.reason };
    };
    for (const change of Object.keys(CHANGES)) {
      expect([change, at('seeded', 'writer', change).status]).toEqual([change, 200]);
      // Its list lacks project.agent.write: below write before and after (PR4's write decision), held for a person.
      if (change.endsWith('-agent')) {
        expect(at('live', 'drafter', change)).toMatchObject({ status: 202, reason: 'config_level_insufficient' });
        expect(at('seeded', 'drafter', change)).toMatchObject({ status: 202, reason: 'config_level_insufficient' });
      }
    }
    // Held for want of automerge before (its live rule reads, T3); its grants (read) after: the same level reason.
    for (const change of ['skill', 'workflow']) {
      expect(at('live', 'drafter', change)).toMatchObject({ status: 202, outcome: 'held', reason: 'config_level_insufficient' });
      expect(at('seeded', 'drafter', change)).toMatchObject({ status: 202, outcome: 'held', reason: 'config_level_insufficient' });
    }
    // reader: the operation gate refuses project.file.write before; after, the route's project.file.read check does.
    expect(at('live', 'reader', 'workflow')).toMatchObject({ status: 403, action: FILE });
    expect(at('seeded', 'reader', 'workflow')).toMatchObject({ status: 403, action: 'project.file.read' });
  });
});

describe('after the seed, kortix_permissions move no level (T10)', () => {
  test('a list that adds every write action opens nothing; a list that drops project.skill.write closes nothing', async () => {
    const seeded = await workspaceAt('seeded');
    const live = await workspaceAt('unseeded');
    // The owner edits drafter's file to add the actions: the rows stay as seeded.
    const wider = [...LISTS.drafter!, AGENT, AUTOMERGE];
    const before = await configRows(seeded);
    const edit = await call(seeded, 'POST', `/v1/projects/${seeded.projectId}/config/changes`, {
      base: fx.headOf(seeded),
      message: 'synthetic: widen drafter',
      files: [{ path: 'agents/drafter.yaml', content: agentFile('drafter', wider) }],
      removes: [],
    });
    expect(edit.status).toBe(200);
    expect(await configRows(seeded)).toEqual(before);

    // A session of the wider list: held on the seeded workspace (its grants read), saved on the live one.
    expect(await send(seeded, 'drafter', 'skill', wider)).toMatchObject({ status: 202, reason: 'config_level_insufficient' });
    expect(await send(seeded, 'drafter', 'new-agent', wider)).toMatchObject({ status: 202, reason: 'config_level_insufficient' });
    expect(await send(live, 'drafter', 'skill', wider)).toMatchObject({ status: 200, outcome: 'applied' });

    // writer without project.skill.write: its /Skills write grant still saves; the live rule holds it.
    const narrower = [...READS, AGENT, FILE, AUTOMERGE];
    expect(await send(seeded, 'writer', 'skill', narrower)).toMatchObject({ status: 200, outcome: 'applied' });
    expect(await send(live, 'writer', 'skill', narrower)).toMatchObject({ status: 202, reason: 'config_level_insufficient' });
    // Off stays off: the gate refuses the list that holds nothing.
    expect(await send(seeded, 'writer', 'workflow', [])).toMatchObject({ status: 403 });
  });
});

describe('after the seed, a config write grant opens only the config writes the gate names (T9)', () => {
  test('drafter manages /Agents: secrets.grant and connectors.agent_access.set still answer 403 from the gate; the config change passes it', async () => {
    const seeded = await workspaceAt('seeded');
    const drafter = await ensureAgentServiceAccount({ accountId: seeded.accountId, projectId: seeded.projectId, agentName: 'drafter' });
    await withConfigGrantLock(seeded.projectId, () =>
      setConfigGrant({
        accountId: seeded.accountId,
        projectId: seeded.projectId,
        path: '/Agents',
        principal: { type: 'agent', id: drafter },
        level: 'manage',
        source: 'manual',
        grantedBy: seeded.owner,
      }),
    );
    expect((await configRows(seeded)).filter((r) => r.who === 'agent:drafter' && r.path === '/Agents')).toEqual([
      { who: 'agent:drafter', path: '/Agents', level: 'manage', source: 'manual' },
    ]);
    // drafter's list: project.skill.write and project.file.write, no project.agent.write.
    const { bearer } = await fx.agentSession(seeded, seeded.owner, LISTS.drafter!, 'drafter');
    const secret = await call(bearer, 'POST', `/v1/projects/${seeded.projectId}/secrets/SYNTHETIC_KEY/grant`, { agent: 'drafter' });
    expect(secret).toMatchObject({ status: 403, body: { code: 'agent_scope_insufficient', operation: 'secrets.grant', action: AGENT } });
    const access = await call(bearer, 'PUT', `/v1/connectors/projects/${seeded.projectId}/agents/drafter/access/synthetic`, { accounts: [] });
    expect(access).toMatchObject({ status: 403, body: { code: 'operation_not_for_agents', operation: 'connectors.agent_access.set' } });

    // The same grant through a list without project.file.write: the config change passes the gate and meets the route's own read check.
    expect(await send(seeded, 'drafter', 'workflow', ['project.read'])).toMatchObject({ status: 403, action: 'project.file.read' });
  });
});

describe('the manifest validator warns on a seeded workspace', () => {
  test('a list that adds a path-deciding action: one warning each, still valid; none on a workspace not seeded', async () => {
    const seeded = await workspaceAt('seeded');
    const live = await workspaceAt('unseeded');
    const raw = agentFile('drafter', [...LISTS.drafter!, AGENT, AUTOMERGE, 'project.secret.read']);
    const validate = async (w: typeof seeded) => {
      const r = await call(w, 'POST', `/v1/projects/${w.projectId}/manifest/validate`, { raw });
      expect(r.status).toBe(200);
      return r.body as { valid: boolean; issues: Array<{ path: string; message: string; severity: string }> };
    };
    const on = await validate(seeded);
    expect(on.valid).toBe(true);
    const warned = on.issues.filter((i) => i.message.includes(CONFIG_PATH_ACTION_WARNING));
    expect(warned.map((i) => [i.path, i.severity, i.message])).toEqual([
      ['agents.drafter.kortix_permissions', 'warning', `${AGENT}: ${CONFIG_PATH_ACTION_WARNING}.`],
      ['agents.drafter.kortix_permissions', 'warning', `${AUTOMERGE}: ${CONFIG_PATH_ACTION_WARNING}.`],
    ]);
    // project.skill.write was declared already: no warning for it.
    expect(on.issues.some((i) => i.message.startsWith(`${SKILL}:`))).toBe(false);
    const off = await validate(live);
    expect(off.issues.filter((i) => i.message.includes(CONFIG_PATH_ACTION_WARNING))).toEqual([]);
  });
});
