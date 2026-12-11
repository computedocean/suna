/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the config grants a saved change keeps in line with `path_access` on
 * (Drive-style Access Plan A2.3, AD19, AD27, trap T16;
 * projects/config-source/config-grant-upkeep.ts).
 *
 * - A new agent file: its creator (a person, or the agent whose session saved
 *   it) manages it, and the new agent reads its own file (AD19). A seeded
 *   workspace also gives the new agent the seed rule once, capped at read
 *   (AD27). Not seeded: AD19 only. Flag off: no grant at all.
 * - A removed agent file takes every grant on it and every grant of its
 *   agent with it; a removed file takes its grants, and a folder whose last
 *   file went takes the folder's.
 * - A renamed agent (one file out, one in, the old agent gone, the new one
 *   new): the grants on the file move to the new file and the old agent's
 *   grants move to the new agent.
 * - A seeded workspace with the flag turned off keeps all of this (T16): a
 *   name removed while off keeps nothing for the day it is used again.
 * - A new agent whose service account (kept for its name) still holds
 *   config grants starts with nothing: they go before AD19 and AD27.
 * - An upkeep that fails leaves the save applied and a durable mark
 *   (`path_access_reconcile_pending`); the next save prunes every stale
 *   grant and clears it.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { CONFIG, LISTS, agentFile, pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { insertIntoView } = await import('./helpers/compat-views');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { createAccountToken } = await import('../repositories/account-tokens');

const world = pathAccessSeedWorld('kortix-config-grant-upkeep-');
const { fx, operatorPut, workspaceAt, metadataOf, configRows, rowsOf } = world;

beforeAll(() => world.setup('integration-config-grant-upkeep'));
afterAll(() => world.teardown());

/** The config with a second skill of two files. */
const FILES: Record<string, string> = { ...CONFIG, 'skills/extra/SKILL.md': '---\nname: extra\ndescription: synthetic\n---\n\n# extra\n', 'skills/extra/notes.md': '# notes\n' };

/** One change saved by `w`'s bearer; 200 expected. */
async function save(w: Workspace, files: Array<{ path: string; content: string }>, removes: string[] = []) {
  const r = await call(w, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: upkeep', files, removes });
  expect([r.status, r.body.status]).toEqual([200, 'applied']);
}

/** A person of `w`'s account, for a share by hand. */
async function person(w: Workspace): Promise<string> {
  const userId = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role)
    values (${userId}::uuid, ${`upkeep-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
  await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
  return userId;
}

/** A person's share of `path` at `level`, as the share route stores it. */
const share = (w: Workspace, path: string, userId: string, level: 'read' | 'write' | 'manage' = 'read') =>
  withConfigGrantLock(w.projectId, () =>
    setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal: { type: 'user', id: userId }, level, source: 'manual', grantedBy: w.owner }),
  );

const rowsAt = (rows: Awaited<ReturnType<typeof configRows>>, path: string) => rows.filter((r) => r.path === path).map((r) => [r.who, r.level, r.source]);

describe('a new agent file (AD19, AD27)', () => {
  test('seeded: the person who saves it manages it, the agent reads it, and gets the read-only seed rule once', async () => {
    const w = await workspaceAt('seeded', FILES);
    await save(w, [{ path: 'agents/scout.yaml', content: agentFile('scout', LISTS.writer!) }]);
    const rows = await configRows(w);
    expect(rowsAt(rows, '/Agents/scout.yaml')).toEqual([
      ['agent:scout', 'read', 'system'],
      [`user:${w.owner}`, 'manage', 'system'],
    ]);
    // Its list writes everywhere with automerge; the seed rule of a new agent is capped at read.
    expect(rowsOf(rows, 'scout')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/scout.yaml', 'read'],
      ['/Config', 'read'],
      ['/Skills', 'read'],
    ]);
    expect(rows.filter((r) => r.who === 'agent:scout' && r.path !== '/Agents/scout.yaml').every((r) => r.source === 'seed')).toBe(true);
  });

  test("seeded: an agent's session that saves one manages it as the agent", async () => {
    const w = await workspaceAt('seeded', FILES);
    const { bearer } = await fx.agentSession(w, w.owner, LISTS.writer!, 'writer');
    await save(bearer, [{ path: 'agents/helper.yaml', content: agentFile('helper', []) }]);
    expect(rowsAt(await configRows(w), '/Agents/helper.yaml')).toEqual([
      ['agent:helper', 'read', 'system'],
      ['agent:writer', 'manage', 'system'],
    ]);
  });

  test('not seeded: AD19 only, no seed rule; flag off: no grant at all', async () => {
    const live = await workspaceAt('unseeded', FILES);
    await save(live, [{ path: 'agents/scout.yaml', content: agentFile('scout', LISTS.writer!) }]);
    expect(await configRows(live)).toEqual([
      { who: 'agent:scout', path: '/Agents/scout.yaml', level: 'read', source: 'system' },
      { who: `user:${live.owner}`, path: '/Agents/scout.yaml', level: 'manage', source: 'system' },
    ]);
    const off = await workspaceAt('off', FILES);
    await save(off, [{ path: 'agents/scout.yaml', content: agentFile('scout', LISTS.writer!) }]);
    expect(await configRows(off)).toEqual([]);
  });
});

describe('what a change removes takes its grants (T16)', () => {
  test('a removed agent file: the grants on it and every grant of its agent go; the others stay', async () => {
    const w = await workspaceAt('seeded', FILES);
    const someone = await person(w);
    await share(w, '/Agents/drafter.yaml', someone, 'write');
    const before = await configRows(w);
    await save(w, [], ['agents/drafter.yaml']);
    const after = await configRows(w);
    expect(rowsAt(after, '/Agents/drafter.yaml')).toEqual([]);
    expect(rowsOf(after, 'drafter')).toEqual([]);
    expect(after).toEqual(before.filter((r) => r.who !== 'agent:drafter' && r.path !== '/Agents/drafter.yaml'));
  });

  test('a removed file takes its grants; the folder keeps its own until its last file goes', async () => {
    const w = await workspaceAt('seeded', FILES);
    const someone = await person(w);
    await share(w, '/Skills/extra', someone, 'write');
    await share(w, '/Skills/extra/notes.md', someone, 'read');
    await save(w, [], ['skills/extra/notes.md']);
    let rows = await configRows(w);
    expect(rowsAt(rows, '/Skills/extra/notes.md')).toEqual([]);
    expect(rowsAt(rows, '/Skills/extra')).toEqual([[`user:${someone}`, 'write', 'manual']]);
    await save(w, [], ['skills/extra/SKILL.md']);
    rows = await configRows(w);
    expect(rowsAt(rows, '/Skills/extra')).toEqual([]);
    // The top folder is never cleared.
    expect(rowsAt(rows, '/Skills').length).toBeGreaterThan(0);
  });
});

/** A person of `w`'s account and a bearer of theirs. */
async function bearerOf(w: Workspace): Promise<{ userId: string; as: Workspace }> {
  const userId = await person(w);
  return { userId, as: { ...w, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-upkeep' })).secretKey } };
}

/** One change sent by `as`'s bearer, on the head; the answer. */
const change = (as: Workspace, w: Workspace, files: Array<{ path: string; content: string }>, removes: string[]) =>
  call(as, 'POST', `/v1/projects/${w.projectId}/config/changes`, { base: fx.headOf(w), message: 'synthetic: AD37', files, removes });

describe('removing what another principal holds a grant on needs manage (AD37)', () => {
  const EXTRA = ['skills/extra/SKILL.md', 'skills/extra/notes.md'];

  test('a writer removes a skill another person holds a grant on: held (202), nothing removed; a manager of it: 200 and its grants go; a skill no one else holds: the writer removes it (200)', async () => {
    const w = await workspaceAt('seeded', FILES);
    const writer = await bearerOf(w);
    const other = await person(w);
    // Removing a skill also asks write on the agent folder (`configWriteTargets`): the writer and the manager hold it.
    await share(w, '/Skills', writer.userId, 'write');
    await share(w, '/Agents', writer.userId, 'write');
    await share(w, '/Skills/extra', other, 'read');

    const held = await change(writer.as, w, [], EXTRA);
    // AD37 has its own reason code: the change removes what another principal holds a grant on.
    expect(held).toMatchObject({ status: 202, body: { held: true, status: 'held', reason: { code: 'removal_needs_manage' } } });
    expect(String((held.body.reason as { text: string }).text)).toContain('needs manage on /Skills/extra; the writer has write there. The change removes what another person, team or agent holds a grant on');
    expect(rowsAt(await configRows(w), '/Skills/extra')).toEqual([[`user:${other}`, 'read', 'manual']]);
    expect(fx.fileAtHead(w, 'skills/extra/notes.md')).toBe('# notes\n');

    const manager = await bearerOf(w);
    await share(w, '/Skills/extra', manager.userId, 'manage');
    await share(w, '/Agents', manager.userId, 'write');
    expect(await change(manager.as, w, [], EXTRA)).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(rowsAt(await configRows(w), '/Skills/extra')).toEqual([]);

    const solo = [{ path: 'skills/solo/SKILL.md', content: '---\nname: solo\ndescription: synthetic\n---\n\n# solo\n' }];
    expect(await change(writer.as, w, solo, [])).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await change(writer.as, w, [], ['skills/solo/SKILL.md'])).toMatchObject({ status: 200, body: { status: 'applied' } });
  });
});

describe('AD37 asks manage at every path the removal clears (G1)', () => {
  test("the only file of a skill: a manager of the file is held (202) while the folder holds others' grants, which stay; a manager of the folder removes it (200) and they go", async () => {
    const w = await workspaceAt('seeded', { ...FILES, 'skills/single/SKILL.md': '---\nname: single\ndescription: synthetic\n---\n\n# single\n' });
    const fileManager = await bearerOf(w);
    const folderManager = await bearerOf(w);
    const reader = await person(w);
    await share(w, '/Skills/single/SKILL.md', fileManager.userId, 'manage');
    await share(w, '/Skills/single', folderManager.userId, 'manage');
    await share(w, '/Skills/single', reader, 'read');
    // Removing a skill also asks write on the agent folder (`configWriteTargets`).
    await share(w, '/Agents', fileManager.userId, 'write');
    await share(w, '/Agents', folderManager.userId, 'write');
    const folderRows = async () => rowsAt(await configRows(w), '/Skills/single').sort((a, b) => a[0]!.localeCompare(b[0]!));
    const before = await folderRows();
    expect(before.length).toBe(2);

    const held = await change(fileManager.as, w, [], ['skills/single/SKILL.md']);
    expect(held).toMatchObject({ status: 202, body: { held: true, reason: { code: 'removal_needs_manage' } } });
    expect(String((held.body.reason as { text: string }).text)).toContain('needs manage on /Skills/single;');
    expect(await folderRows()).toEqual(before);
    expect(fx.fileAtHead(w, 'skills/single/SKILL.md')).toContain('# single');

    expect(await change(folderManager.as, w, [], ['skills/single/SKILL.md'])).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(await folderRows()).toEqual([]);
  });
});

describe('with the flag off, a removal takes no grant of anyone else (G2)', () => {
  test('a seeded workspace, flag off: the owner removes a file another person holds a grant on: 200, the grant stays; the switch to on, the file still absent: it goes', async () => {
    const w = await workspaceAt('seeded', FILES);
    const other = await person(w);
    await share(w, '/Skills/extra/notes.md', other, 'read');
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    await save(w, [], ['skills/extra/notes.md']);
    expect(rowsAt(await configRows(w), '/Skills/extra/notes.md')).toEqual([[`user:${other}`, 'read', 'manual']]);
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect(rowsAt(await configRows(w), '/Skills/extra/notes.md')).toEqual([]);
  });
});

describe('beside a root in a folder, a removal clears the level tree path its grants stand on (Strix 5)', () => {
  test("the repository root's skills/<s> is /Skills/<s>: removing its last file takes its grants; removing config/skills/<s> while skills/<s> stays takes none, and the switch keeps them", async () => {
    const SKILL = (name: string) => `---\nname: ${name}\ndescription: synthetic\n---\n\n# ${name}\n`;
    // The root imports paths from the repository root.
    const root = CONFIG['kortix.yaml']!.replace('  - agents/', '  - config/agents/').replace('triage: skills/triage', 'triage: config/skills/triage');
    const nested: Record<string, string> = Object.fromEntries(Object.entries({ ...CONFIG, 'kortix.yaml': root }).map(([path, text]) => [`config/${path}`, text]));
    Object.assign(nested, { 'skills/top/SKILL.md': SKILL('top'), 'skills/both/SKILL.md': SKILL('both'), 'config/skills/both/SKILL.md': SKILL('both') });
    const w = await workspaceAt('off', nested);
    await db.update(projects).set({ manifestPath: 'config/kortix.yaml' }).where(eq(projects.projectId, w.projectId));
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const someone = await person(w);
    await share(w, '/Skills/top', someone, 'read');
    await share(w, '/Skills/both', someone, 'read');

    await save(w, [], ['skills/top/SKILL.md']);
    expect(rowsAt(await configRows(w), '/Skills/top')).toEqual([]);

    await save(w, [], ['config/skills/both/SKILL.md']);
    expect(rowsAt(await configRows(w), '/Skills/both')).toEqual([[`user:${someone}`, 'read', 'manual']]);
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect(rowsAt(await configRows(w), '/Skills/both')).toEqual([[`user:${someone}`, 'read', 'manual']]);
  });
});

describe('a renamed agent (T16)', () => {
  test('the grants on its file move to the new file, and its own grants move to the new agent; AD19 for it, as for a new agent', async () => {
    const w = await workspaceAt('seeded', FILES);
    const someone = await person(w);
    await share(w, '/Agents/reader.yaml', someone, 'write');
    await save(w, [{ path: 'agents/scribe.yaml', content: agentFile('scribe', LISTS.reader!) }], ['agents/reader.yaml']);
    const rows = await configRows(w);
    expect(rowsAt(rows, '/Agents/reader.yaml')).toEqual([]);
    expect(rowsOf(rows, 'reader')).toEqual([]);
    expect(rowsAt(rows, '/Agents/scribe.yaml').sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual(
      [
        ['agent:scribe', 'read', 'seed'],
        [`user:${someone}`, 'write', 'manual'],
        [`user:${w.owner}`, 'manage', 'system'],
      ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
    );
    expect(rowsOf(rows, 'scribe')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/scribe.yaml', 'read'],
    ]);
  });
});

describe('a rename moves only the grants its writer may share (AD18)', () => {
  /** A seeded workspace whose `reader` holds write on /Config and /Skills, and a share of its file with someone. */
  async function renameWorld() {
    const w = await workspaceAt('seeded', FILES);
    const reader = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'reader' });
    const agentGrant = (path: string) =>
      withConfigGrantLock(w.projectId, () =>
        setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal: { type: 'agent', id: reader }, level: 'write', source: 'manual', grantedBy: w.owner }),
      );
    await agentGrant('/Config');
    await agentGrant('/Skills');
    const someone = await person(w);
    await share(w, '/Agents/reader.yaml', someone, 'write');
    return { w, someone };
  }
  const rename = (as: Workspace, w: Workspace) =>
    call(as, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
      base: fx.headOf(w),
      message: 'synthetic: rename',
      files: [{ path: 'agents/scribe.yaml', content: agentFile('scribe', LISTS.reader!) }],
      removes: ['agents/reader.yaml'],
    });

  test("a person who manages /Agents only: the new agent holds none of the old one's /Config and /Skills grants; the file's share moves; AD19", async () => {
    const { w, someone } = await renameWorld();
    // A new agent file asks manage on it (its permission lines), so the least writer that saves this manages /Agents.
    const userId = await person(w);
    await share(w, '/Agents', userId, 'manage');
    const as = { ...w, token: (await createAccountToken({ accountId: w.accountId, userId, name: 'synthetic-rename' })).secretKey };
    expect(await rename(as, w)).toMatchObject({ status: 200, body: { status: 'applied' } });
    const rows = await configRows(w);
    expect(rowsOf(rows, 'scribe')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/scribe.yaml', 'read'],
    ]);
    expect(rowsOf(rows, 'reader')).toEqual([]);
    expect(rowsAt(rows, '/Agents/scribe.yaml').filter(([who]) => who !== 'agent:scribe').sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual(
      [
        [`user:${someone}`, 'write', 'manual'],
        [`user:${userId}`, 'manage', 'system'],
      ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
    );
  });

  test("the owner: the new agent holds the old one's /Config and /Skills grants (the rename kept)", async () => {
    const { w } = await renameWorld();
    expect(await rename(w, w)).toMatchObject({ status: 200, body: { status: 'applied' } });
    expect(rowsOf(await configRows(w), 'scribe')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/scribe.yaml', 'read'],
      ['/Config', 'write'],
      ['/Skills', 'write'],
    ]);
  });
});

describe('a renamed agent onto a name whose service account still holds grants (T16)', () => {
  test("the new name's leftover config grants go first: the renamed agent holds exactly the grants it moved", async () => {
    const w = await workspaceAt('seeded', FILES);
    const scribe = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'scribe' });
    const left = (path: string, level: 'read' | 'write' | 'manage', source: 'manual' | 'system' | 'seed') =>
      withConfigGrantLock(w.projectId, () =>
        setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal: { type: 'agent', id: scribe }, level, source, grantedBy: null }),
      );
    await left('/Skills', 'write', 'manual');
    await left('/Config', 'manage', 'seed');
    await left('/Skills/triage', 'manage', 'system');
    await save(w, [{ path: 'agents/scribe.yaml', content: agentFile('scribe', LISTS.reader!) }], ['agents/reader.yaml']);
    expect(rowsOf(await configRows(w), 'scribe')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/scribe.yaml', 'read'],
    ]);
    expect(rowsOf(await configRows(w), 'reader')).toEqual([]);
  });
});

describe('the grants of a name used again (T16)', () => {
  test("seeded, the flag turned off: a removed agent still takes its own grants, another person's share stays (G2); created again, it starts with AD19 and the read-only seed rule only", async () => {
    const w = await workspaceAt('seeded', FILES);
    const someone = await person(w);
    await share(w, '/Agents/drafter.yaml', someone, 'write');
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    expect((await metadataOf(w)).path_access_seed).toBeDefined();

    await save(w, [], ['agents/drafter.yaml']);
    let rows = await configRows(w);
    expect(rowsOf(rows, 'drafter')).toEqual([]);
    expect(rowsAt(rows, '/Agents/drafter.yaml')).toEqual([[`user:${someone}`, 'write', 'manual']]);

    await save(w, [{ path: 'agents/drafter.yaml', content: agentFile('drafter', LISTS.writer!) }]);
    rows = await configRows(w);
    expect(rowsAt(rows, '/Agents/drafter.yaml')).toEqual([
      ['agent:drafter', 'read', 'system'],
      [`user:${w.owner}`, 'manage', 'system'],
    ]);
    expect(rowsOf(rows, 'drafter')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/drafter.yaml', 'read'],
      ['/Config', 'read'],
      ['/Skills', 'read'],
    ]);
  });

  test('a new agent whose service account still holds config grants (a cleanup that failed): they go first, whatever their source', async () => {
    const w = await workspaceAt('seeded', FILES);
    const scout = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'scout' });
    const old = (path: string, level: 'read' | 'write' | 'manage', source: 'manual' | 'system' | 'seed') =>
      withConfigGrantLock(w.projectId, () =>
        setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal: { type: 'agent', id: scout }, level, source, grantedBy: null }),
      );
    await old('/Skills', 'write', 'manual');
    await old('/Config', 'write', 'seed');
    await old('/Agents', 'manage', 'seed');
    await old('/Skills/triage', 'manage', 'system');
    await save(w, [{ path: 'agents/scout.yaml', content: agentFile('scout', LISTS.writer!) }]);
    expect(rowsOf(await configRows(w), 'scout')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/scout.yaml', 'read'],
      ['/Config', 'read'],
      ['/Skills', 'read'],
    ]);
  });
});

describe('an upkeep that fails leaves a mark, and the next save reconciles (T16)', () => {
  test('the database refuses the upkeep: the save stands, the mark is set, the removed agent keeps its rows; the next save deletes them and clears the mark', async () => {
    const w = await workspaceAt('seeded', FILES);
    await db.execute(sql`
      create or replace function kortix.synthetic_refuse_config_revoke() returns trigger language plpgsql as $$
      begin
        if old.object_type = 'config' then raise exception 'synthetic upkeep failure'; end if;
        return coalesce(new, old);
      end $$`);
    await db.execute(sql`create trigger synthetic_refuse_config_revoke before update or delete on kortix.role_assignments for each row execute function kortix.synthetic_refuse_config_revoke()`);
    try {
      await save(w, [], ['agents/drafter.yaml']);
      expect((await metadataOf(w)).path_access_reconcile_pending).toBe(true);
      expect(rowsOf(await configRows(w), 'drafter').length).toBeGreaterThan(0);
    } finally {
      await db.execute(sql`drop trigger if exists synthetic_refuse_config_revoke on kortix.role_assignments`);
    }

    await save(w, [{ path: 'workflows/reconcile.md', content: '# reconcile\n' }]);
    const rows = await configRows(w);
    expect(rowsOf(rows, 'drafter')).toEqual([]);
    expect(rowsAt(rows, '/Agents/drafter.yaml')).toEqual([]);
    expect((await metadataOf(w)).path_access_reconcile_pending).toBeUndefined();
    // The other agents keep their seed rows.
    expect(rowsOf(rows, 'writer').length).toBeGreaterThan(0);
  });
});
