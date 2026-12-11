/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the seed of Drive-style access (Drive-style Access Plan A2.3, AD11).
 *
 * The operator's switch of `path_access` to on writes each declared agent's
 * live config rule as config grants (`source = 'seed'`) and marks the
 * workspace seeded (`path_access_seed = { version, at }`):
 * - the rows equal the live rule, the automerge term included (T3): `/Agents`
 *   manage only with `project.agent.write` and automerge, `/Skills` and
 *   `/Config` write only with the action and automerge, read with
 *   `project.file.read`, else none; every agent reads its own file (AD19);
 * - the rows name the agent's service account, the one its session token
 *   carries (open check 11);
 * - a second run changes nothing; a switch off and on again keeps the rows a
 *   person set and re-creates no seed row there (T20);
 * - a seed that fails keeps the flag off and writes no marker;
 * - the switch deletes the config grants that hold nothing (a path the
 *   config does not hold, an agent it does not declare), of any source, and
 *   the `/Project` grants that count for nothing with the flag off and were
 *   made before the first switch (T16); a person who is no longer in the
 *   workspace, a team the account no longer has, and a service account with
 *   no row keep no grant;
 * - a prune that cannot check (the config volume does not answer) refuses
 *   the switch (503) and writes nothing.
 *
 * The answers across the seed are in `integration-path-access-seed-answers`.
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

const { pathAccessSeedWorld } = await import('./helpers/path-access-seed-world');
const { eq, sql } = await import('drizzle-orm');
const { projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { agentServiceAccountId } = await import('../drives/service');
const { setConfigGrant, withConfigGrantLock } = await import('../iam/path-access');
const { seedPathAccess } = await import('../projects/path-access-seed');
const { loadProjectRow } = await import('../projects/lib/project-access');
const { createServiceAccount, ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const { ensureProjectDrive, setFolderGrant } = await import('../drives/service');

const world = pathAccessSeedWorld('kortix-path-seed-');
const { fake, fx, operatorPut, workspaceAt, metadataOf, configRows, rowsOf, send } = world;
const { insertIntoView } = await import('./helpers/compat-views');
const { accountGroups, accountMembers, projectMembers } = await import('@kortix/db');

beforeAll(() => world.setup('integration-path-access-seed'));
afterAll(() => world.teardown());

describe('the switch seeds each agent its live rule', () => {
  test('rows = the live rule with the automerge term, own file read, marker { version, at }; the rows name the session token\'s service account', async () => {
    const w = await workspaceAt('seeded');
    const rows = await configRows(w);
    expect(rows.every((r) => r.source === 'seed')).toBe(true);
    expect(rowsOf(rows, 'writer')).toEqual([
      ['/Agents', 'manage'],
      ['/Agents/writer.yaml', 'read'],
      ['/Config', 'write'],
      ['/Skills', 'write'],
    ]);
    // Without automerge its changes are held today: read everywhere, so they stay held (T3).
    expect(rowsOf(rows, 'drafter')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/drafter.yaml', 'read'],
      ['/Config', 'read'],
      ['/Skills', 'read'],
    ]);
    // No project.file.read: no /Skills or /Config row.
    expect(rowsOf(rows, 'reader')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/reader.yaml', 'read'],
    ]);
    // The Off list reads only the agent folder and its own file.
    expect(rowsOf(rows, 'writer-edit')).toEqual([
      ['/Agents', 'read'],
      ['/Agents/writer-edit.yaml', 'read'],
    ]);
    expect(new Set(rows.map((r) => r.who)).size).toBe(9);

    const marker = (await metadataOf(w)).path_access_seed as { version: string; at: string };
    expect(marker.version).toBe(fx.headOf(w));
    expect(Number.isNaN(Date.parse(marker.at))).toBe(false);

    // Open check 11: a governed session's token carries the agent's service account, the principal of its rows.
    const sa = await agentServiceAccountId(w.accountId, w.projectId, 'drafter');
    const session = await fx.agentSession(w, w.owner, ['project.file.read'], 'drafter');
    const { actor } = await session.writer();
    expect(actor.credential.kind).toBe('agent_session');
    expect((actor.credential as { serviceAccountId?: string | null }).serviceAccountId).toBe(sa);
    const [stored] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from kortix.role_assignments
       where object_type = 'config' and scope_id::text = ${w.projectId} and principal_type = 'service_account' and principal_id::text = ${sa}`);
    expect(stored!.n).toBe(4);
  });

  test('flag on without the switch (no marker): no row, every agent keeps its live rule (T12)', async () => {
    const w = await workspaceAt('unseeded');
    expect(await configRows(w)).toEqual([]);
    expect((await metadataOf(w)).path_access_seed).toBeUndefined();
    expect(await send(w, 'writer', 'workflow')).toMatchObject({ status: 200, outcome: 'applied' });
  });
});

describe('the seed is idempotent and keeps what a person set (T20)', () => {
  test('a second run changes nothing; off→on keeps a person\'s rows and re-creates no seed row there', async () => {
    const w = await workspaceAt('seeded');
    const first = await configRows(w);
    const again = await seedPathAccess((await loadProjectRow(w.projectId))!);
    expect(again).toMatchObject({ agents: 9, inserted: 0, updated: 0, deleted: 0, kept: 0, applied: true });
    expect(await configRows(w)).toEqual(first);

    // A person lowers writer's /Config to read and raises drafter's /Skills to write.
    const writer = (await agentServiceAccountId(w.accountId, w.projectId, 'writer'))!;
    const drafter = (await agentServiceAccountId(w.accountId, w.projectId, 'drafter'))!;
    const manual = (path: string, id: string, level: 'read' | 'write') =>
      withConfigGrantLock(w.projectId, () =>
        setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal: { type: 'agent', id }, level, source: 'manual', grantedBy: w.owner }),
      );
    await manual('/Config', writer, 'read');
    await manual('/Skills', drafter, 'write');

    expect(await operatorPut(w.projectId, 'path_access', null)).toMatchObject({ status: 200 });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200 });
    const rows = await configRows(w);
    expect(rows.filter((r) => r.source === 'manual').map((r) => [r.who, r.path, r.level])).toEqual([
      ['agent:drafter', '/Skills', 'write'],
      ['agent:writer', '/Config', 'read'],
    ]);
    expect(rows.filter((r) => (r.who === 'agent:writer' && r.path === '/Config') || (r.who === 'agent:drafter' && r.path === '/Skills'))).toHaveLength(2);
    // Every other row is the first run's.
    const key = (r: { who: string; path: string }) => `${r.who} ${r.path}`;
    const touched = new Set(['agent:writer /Config', 'agent:drafter /Skills']);
    expect(rows.filter((r) => !touched.has(key(r)))).toEqual(first.filter((r) => !touched.has(key(r))));
    const counts = await seedPathAccess((await loadProjectRow(w.projectId))!, { apply: false });
    expect(counts).toMatchObject({ inserted: 0, updated: 0, deleted: 0, kept: 2, applied: false });

    // The lowering stands: writer's workflow is held for a person; drafter's raised skill saves (write = direct, PR4:
    // the level replaced the automerge hold).
    expect(await send(w, 'writer', 'workflow')).toMatchObject({ status: 202, reason: 'config_level_insufficient' });
    expect(await send(w, 'drafter', 'skill')).toMatchObject({ status: 200, outcome: 'applied' });
  });
});

describe('a seed that fails keeps the flag off', () => {
  test('a seed row the database refuses: the switch answers 500, no flag, no marker, no row; it seeds once the refusal is gone', async () => {
    const w = await workspaceAt('off');
    await db.execute(sql`
      create or replace function kortix.synthetic_refuse_seed() returns trigger language plpgsql as $$
      begin
        if new.source = 'seed' then raise exception 'synthetic seed failure'; end if;
        return new;
      end $$`);
    await db.execute(sql`create trigger synthetic_refuse_seed before insert or update on kortix.role_assignments for each row execute function kortix.synthetic_refuse_seed()`);
    try {
      const refused = await operatorPut(w.projectId, 'path_access', true);
      expect(refused.status).toBe(500);
      const metadata = await metadataOf(w);
      expect((metadata.experimental as Record<string, unknown>).path_access).toBeUndefined();
      expect(metadata.path_access_seed).toBeUndefined();
      expect(await configRows(w)).toEqual([]);
    } finally {
      await db.execute(sql`drop trigger synthetic_refuse_seed on kortix.role_assignments`);
      await db.execute(sql`drop function kortix.synthetic_refuse_seed()`);
    }
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200 });
    const [row] = await db.select({ metadata: projects.metadata }).from(projects).where(eq(projects.projectId, w.projectId));
    expect((row!.metadata as Record<string, unknown>).path_access_seed).toBeDefined();
    expect((await configRows(w)).length).toBeGreaterThan(0);
  });
});

describe('the switch deletes what would start to count only because the flag is on (T16, A2.7)', () => {
  /** A config grant stored as the share route stores it. */
  const configGrant = (w: { accountId: string; projectId: string; owner: string }, path: string, principal: { type: 'user' | 'agent'; id: string }, level: 'read' | 'write' | 'manage', source: 'manual' | 'system' | 'seed') =>
    withConfigGrantLock(w.projectId, () => setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal, level, source, grantedBy: w.owner }));

  test('a config grant on a path the config does not hold, or to an agent it does not declare, goes whatever its source; the others stay', async () => {
    const w = await workspaceAt('off');
    const ids = (agentName: string) => ({ accountId: w.accountId, projectId: w.projectId, agentName });
    const ghost = await ensureAgentServiceAccount(ids('ghost'));
    const writer = await ensureAgentServiceAccount(ids('writer'));
    // Removed while the flag was off: a skill folder, and the agent `ghost`.
    await configGrant(w, '/Skills/gone', { type: 'user', id: w.owner }, 'write', 'manual');
    await configGrant(w, '/Agents/writer.yaml', { type: 'agent', id: ghost }, 'manage', 'system');
    await configGrant(w, '/Skills', { type: 'agent', id: ghost }, 'write', 'seed');
    // Held by the config: they stay.
    await configGrant(w, '/Skills/triage', { type: 'user', id: w.owner }, 'read', 'manual');
    await configGrant(w, '/Skills/triage', { type: 'agent', id: writer }, 'write', 'manual');

    const dry = await seedPathAccess((await loadProjectRow(w.projectId))!, { apply: false });
    expect(dry).toMatchObject({ pruned: 3, applied: false });
    expect((await configRows(w)).length).toBe(5);

    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const rows = await configRows(w);
    expect(rows.some((r) => r.path === '/Skills/gone')).toBe(false);
    expect(rows.some((r) => r.who.includes(ghost) || r.who === 'agent:ghost')).toBe(false);
    expect(rows.filter((r) => r.source === 'manual').map((r) => [r.who, r.path, r.level])).toEqual([
      ['agent:writer', '/Skills/triage', 'write'],
      [`user:${w.owner}`, '/Skills/triage', 'read'],
    ]);
    // The seed itself is the first test's.
    expect(rowsOf(rows, 'writer')).toEqual([
      ['/Agents', 'manage'],
      ['/Agents/writer.yaml', 'read'],
      ['/Config', 'write'],
      ['/Skills', 'write'],
      ['/Skills/triage', 'write'],
    ]);
  });

  test('a /Project grant that counts for nothing with the flag off (made by a person once the import made the folder) goes; a grant Kortix made stays', async () => {
    const w = await workspaceAt('off');
    await db.update(projects).set({ metadata: { ...(await metadataOf(w)), project_folder: { made_at: new Date().toISOString() } } }).where(eq(projects.projectId, w.projectId));
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const agent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'writer' });
    const folderGrant = (path: string, source: 'manual' | 'system') =>
      setFolderGrant({ drive, path, principal: { type: 'agent', id: agent }, level: 'write', grantedBy: source === 'manual' ? w.owner : null, source });
    const inert = [await folderGrant('/Project', 'manual'), await folderGrant('/Project/docs', 'manual')];
    const kept = [await folderGrant('/Project/memory', 'system'), await folderGrant('/Projects', 'manual'), await folderGrant('/Sales', 'manual')];
    const live = async () =>
      new Set(
        ((await db.execute(sql`
          select assignment_id::text as id from kortix.role_assignments
           where object_type = 'folder' and scope_id::text = ${w.projectId}`)) as unknown as Array<{ id: string }>).map((r) => r.id),
      );
    expect([...inert, ...kept].every((id) => id)).toBe(true);

    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const after = await live();
    expect(inert.map((id) => after.has(id))).toEqual([false, false]);
    expect(kept.map((id) => after.has(id))).toEqual([true, true, true]);
    const [revoked] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from kortix.audit_events
       where account_id = ${w.accountId} and action = 'iam.assignment.revoked' and resource_id::text in (${inert[0]!}, ${inert[1]!})`);
    expect(revoked!.n).toBe(2);

    // A share made while the flag is on was made to count: off and on again, it stays; the marker keeps the first switch's time.
    const first = (await metadataOf(w)).path_access_seed as { version: string; at: string };
    const onPeriod = await folderGrant('/Project/notes', 'manual');
    expect(await operatorPut(w.projectId, 'path_access', false)).toMatchObject({ status: 200 });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect((await live()).has(onPeriod)).toBe(true);
    expect(((await metadataOf(w)).path_access_seed as { at: string }).at).toBe(first.at);
  });

  test('the folder not made yet: every /Project grant counts with the flag off already, and the switch deletes none', async () => {
    const w = await workspaceAt('off');
    const drive = await ensureProjectDrive(w.accountId, w.projectId);
    const agent = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'writer' });
    const id = await setFolderGrant({ drive, path: '/Project/docs', principal: { type: 'agent', id: agent }, level: 'write', grantedBy: w.owner, source: 'manual' });
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const [row] = await db.execute<{ n: number }>(sql`select count(*)::int as n from kortix.role_assignments where assignment_id = ${id}::uuid`);
    expect(row!.n).toBe(1);
  });
});

describe('the switch prunes what holds nothing any more, and refuses when it cannot check (T16)', () => {
  const configGrant = (w: { accountId: string; projectId: string; owner: string }, path: string, principal: { type: 'user' | 'group' | 'agent'; id: string }) =>
    withConfigGrantLock(w.projectId, () => setConfigGrant({ accountId: w.accountId, projectId: w.projectId, path, principal, level: 'write', source: 'manual', grantedBy: w.owner }));

  test('a person no longer in the workspace, a team the account no longer has, a service account with no row: their grants go; a member\'s, an account member\'s (the account\'s one workspace), a custom role\'s, a team\'s and a bot-like service account\'s stay', async () => {
    const w = await workspaceAt('off');
    const person = async (inProject: boolean | 'custom') => {
      const userId = crypto.randomUUID();
      await db.execute(sql`
        insert into auth.users (id, email, instance_id, aud, role)
        values (${userId}::uuid, ${`seed-${userId.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`);
      await insertIntoView(db, accountMembers, { userId, accountId: w.accountId, accountRole: 'member', isSuperAdmin: false });
      if (inProject === true) await insertIntoView(db, projectMembers, { accountId: w.accountId, projectId: w.projectId, userId, projectRole: 'member' });
      if (inProject === 'custom') {
        // A custom project role reaches the workspace too.
        const roleId = crypto.randomUUID();
        await db.execute(sql`insert into kortix.roles (role_id, account_id, key, name, scope_type) values (${roleId}::uuid, ${w.accountId}::uuid, ${`seed-${roleId.slice(0, 8)}`}, 'Synthetic role', 'project')`);
        await db.execute(sql`
          insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id)
          values (${w.accountId}::uuid, 'user', ${userId}::uuid, ${roleId}::uuid, 'project', ${w.projectId}::uuid)`);
      }
      return userId;
    };
    const member = await person(true);
    const custom = await person('custom');
    // An account member with no project role reaches the account's one workspace (membership is access).
    const accountOnly = await person(false);
    const left = await person(false);
    const [team] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic team' }).returning({ groupId: accountGroups.groupId });
    const [gone] = await db.insert(accountGroups).values({ accountId: w.accountId, name: 'Synthetic gone team' }).returning({ groupId: accountGroups.groupId });
    await configGrant(w, '/Skills/triage', { type: 'user', id: member });
    await configGrant(w, '/Skills/triage', { type: 'user', id: left });
    await configGrant(w, '/Skills/triage', { type: 'user', id: accountOnly });
    await configGrant(w, '/Skills/triage', { type: 'user', id: custom });
    await configGrant(w, '/Skills/triage', { type: 'group', id: team!.groupId });
    await configGrant(w, '/Skills/triage', { type: 'group', id: gone!.groupId });
    const orphan = await ensureAgentServiceAccount({ accountId: w.accountId, projectId: w.projectId, agentName: 'orphan' });
    await configGrant(w, '/Skills/triage', { type: 'agent', id: orphan });
    // A bot: a service account of no agent (it may have created an agent file).
    const bot = await createServiceAccount({ accountId: w.accountId, name: 'synthetic-seed-bot', createdBy: w.owner, issueBearer: false });
    await configGrant(w, '/Skills/triage', { type: 'agent', id: bot.serviceAccountId });
    // The person left the account, the team is deleted, and the service account row is gone.
    await db.execute(sql`delete from kortix.account_memberships where account_id = ${w.accountId}::uuid and user_id = ${left}::uuid`);
    await db.delete(accountGroups).where(eq(accountGroups.groupId, gone!.groupId));
    await db.execute(sql`delete from kortix.service_accounts where service_account_id = ${orphan}::uuid`);

    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    const manual = (await configRows(w)).filter((r) => r.source === 'manual').map((r) => r.who).sort();
    expect(manual).toEqual([`group:${team!.groupId}`, `service_account:${bot.serviceAccountId}`, `user:${accountOnly}`, `user:${custom}`, `user:${member}`].sort());
  });

  test('the config volume does not answer a stat: the switch answers 503 path_access_prune_unavailable; no flag, no marker, no seed row, the stale grant stays', async () => {
    const w = await workspaceAt('off');
    await configGrant(w, '/Skills/gone', { type: 'user', id: w.owner });
    fake.inject(/^stat \/skills\/gone$/, 503, 'storage_unavailable', 50);
    const refused = await operatorPut(w.projectId, 'path_access', true);
    expect(refused).toMatchObject({ status: 503, body: { code: 'path_access_prune_unavailable' } });
    const metadata = await metadataOf(w);
    expect(metadata.path_access_seed).toBeUndefined();
    expect((metadata.experimental as Record<string, unknown> | undefined)?.path_access).toBeUndefined();
    expect((await configRows(w)).map((r) => [r.who, r.path, r.source])).toEqual([[`user:${w.owner}`, '/Skills/gone', 'manual']]);
    // Once the volume answers, the switch prunes it.
    fake.clearFaults();
    expect(await operatorPut(w.projectId, 'path_access', true)).toMatchObject({ status: 200, body: { enabled: true } });
    expect((await configRows(w)).some((r) => r.path === '/Skills/gone')).toBe(false);
  });
});
