/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from local bare repositories): the gate of
 * `PUT /v1/connectors/projects/:id/agents/:agent/access/:slug`, which sets
 * the accounts an agent runs a connector as: its permission lines outside its
 * file (Drive-style Access Plan AD13).
 *
 * The gate is `project.connector.write`, then manage on the agent's file
 * `/Agents/<name>.yaml` (AD13, M4; A2.11): `project.agent.write` gives it
 * (the role rule), and with `path_access` on a person's config grant of
 * manage on the file gives it too. A grant of write, a grant on another
 * agent's file, or any grant with the flag off opens nothing. The project row
 * is read only after IAM refused `project.agent.write`: run with
 * `KORTIX_SQL_TRACE`, this suite shows the allowed path runs today's SQL.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { call } = await import('./helpers/config-volume-write-refusal');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { createLocalGitUpstream } = await import('./helpers/local-git-upstream');
const { heldChangeFixtures } = await import('./helpers/held-change-fixtures');
const { agentFile, allowConfigGrants, personWithId, storeGrant } = await import('./helpers/path-access-fixtures');
const { eq } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { config } = await import('../config');

const fake = fakePlatinum();
const cache = createLocalGitUpstream('agent-access-route-gate');
const fx = heldChangeFixtures(fake, { prefix: 'kortix-access-gate-' });
const saved = { localDev: process.env.KORTIX_LOCAL_DEV, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
const sleep = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-access-route-gate');
  fake.install();
  process.env.KORTIX_LOCAL_DEV = '1';
  config.KORTIX_CONFIG_VOLUMES = '';
  config.KORTIX_PATH_ACCESS = '';
  await allowConfigGrants();
});
afterAll(() => {
  if (saved.localDev === undefined) delete process.env.KORTIX_LOCAL_DEV;
  else process.env.KORTIX_LOCAL_DEV = saved.localDev;
  config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
  config.KORTIX_PATH_ACCESS = saved.pathAccess;
  sleep.mockRestore();
  fake.uninstall();
  cache.remove();
  fx.remove();
});

const READS = ['project.read', 'project.file.read'];
const CONNECTORS = 'project.connector.write';
const ROOT = ['default_agent: alpha', 'imports:', '  - agents/', 'connectors:', '  - slug: synthetic-crm', '    provider: mcp', '    url: https://crm.example.test/mcp', ''].join('\n');
const CONFIG = { 'kortix.yaml': ROOT, 'agents/alpha.yaml': agentFile('alpha', 'The agent whose accounts change.') };

/** A workspace with `CONFIG`, served from its config volume, `path_access` as given. */
async function workspace(pathAccess: boolean): Promise<Workspace> {
  const w = await fx.workspace('on', { main: CONFIG, volume: CONFIG });
  await db
    .update(projects)
    .set({ metadata: { experimental: { config_volume: true, ...(pathAccess ? { path_access: true } : {}) } } })
    .where(eq(projects.projectId, w.projectId));
  return w;
}

const setAccess = (w: Workspace, token: string) =>
  call({ ...w, token }, 'PUT', `/v1/connectors/projects/${w.projectId}/agents/alpha/access/synthetic-crm`, { accounts: [] });

describe('the agent access route gate: project.connector.write, then manage on the agent file', () => {
  test('path_access off: without project.agent.write 403; with it the gate passes (the connector is not synced: 404)', async () => {
    const w = await workspace(false);
    const connectorsOnly = await personWithId(w, { actions: [...READS, CONNECTORS] }, 'connectors');
    expect((await setAccess(w, connectorsOnly.bearer)).status).toBe(403);
    const both = await personWithId(w, { actions: [...READS, CONNECTORS, 'project.agent.write'] }, 'both');
    const passed = await setAccess(w, both.bearer);
    expect([passed.status, passed.body.code]).toEqual([404, 'connector_not_found']);
    const neither = await personWithId(w, { actions: READS }, 'neither');
    expect((await setAccess(w, neither.bearer)).status).toBe(403);
  });

  test('path_access on: a config grant of manage on /Agents/alpha.yaml opens it; write, another agent, or the flag off does not', async () => {
    const answers: Record<'off' | 'on', Record<string, [number, unknown]>> = { off: {}, on: {} };
    for (const flag of ['off', 'on'] as const) {
      const w = await workspace(flag === 'on');
      const grantees = {
        manage: ['/Agents/alpha.yaml', 'manage'],
        folder: ['/Agents', 'manage'],
        write: ['/Agents/alpha.yaml', 'write'],
        other: ['/Agents/beta.yaml', 'manage'],
      } as const;
      for (const [label, [path, level]] of Object.entries(grantees)) {
        const granted = await personWithId(w, { actions: [...READS, CONNECTORS] }, label);
        await storeGrant(w, 'config', path, { type: 'user', id: granted.userId }, level);
        const answer = await setAccess(w, granted.bearer);
        answers[flag][label] = [answer.status, answer.body.code];
      }
      // A manage grant never stands for `project.connector.write`: the first half of the gate.
      const noConnectors = await personWithId(w, { actions: READS }, 'no-connectors');
      await storeGrant(w, 'config', '/Agents/alpha.yaml', { type: 'user', id: noConnectors.userId }, 'manage');
      answers[flag]['no connector write'] = [(await setAccess(w, noConnectors.bearer)).status, null];
    }
    const refused: [number, unknown] = [403, 'project_role_insufficient'];
    // Passed: the gate let the write through, and the connector is not synced (404).
    const passed: [number, unknown] = [404, 'connector_not_found'];
    expect(answers.off).toEqual({ manage: refused, folder: refused, write: refused, other: refused, 'no connector write': [403, null] });
    expect(answers.on).toEqual({ manage: passed, folder: passed, write: refused, other: refused, 'no connector write': [403, null] });
  });
});
