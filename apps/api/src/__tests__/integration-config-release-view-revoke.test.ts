/**
 * Integration test (real Postgres, Platinum faked at `fetch`), with every
 * memo on (`KORTIX_TTL_MEMO_IN_TESTS`, shared/ttl-memo.ts): a write outside
 * the config version reaches a session's view at its next load (Drive-style
 * Access Plan A5.1, PR7a, #14190 Strix review).
 *
 * A view's facts that such a write changes are read on every load
 * (config-releases/view.ts `loadViewFacts`): the agent's config grants, and
 * IAM's `project.file.read` for it, whose own memos the write busts
 * (iam/cache-invalidation.ts). So a revoke moves the view key at once, and
 * `buildConfigRelease` builds the narrower release; an unchanged grant set
 * keeps the key and reuses the cached release.
 *
 * Under `bun test` the memos are off unless the switch is set before the
 * modules load: this file sets it first and imports the rest after. Every id,
 * name and file is synthetic.
 */
process.env.KORTIX_TTL_MEMO_IN_TESTS = '1';
import { beforeAll, describe, expect, spyOn, test } from 'bun:test';

const helper = await import('./helpers/config-release-volume');
const { V, store, workspace } = helper;
helper.useVolumeReleaseFixture('integration-config-release-view-revoke');
const { eq, sql } = await import('drizzle-orm');
const { accountMembers, iamRoleActions, iamRoles, projectMembers, projects } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { insertIntoView } = await import('./helpers/compat-views');
const { ensureAgentServiceAccount } = await import('../repositories/service-accounts');
const iam = await import('../iam/assignments');
const commits = await import('../projects/git/commits');
const { buildConfigRelease, CONFIG_RELEASE_FORMAT_V3 } = await import('../config-releases/builder');
const { resolveDesiredRelease } = await import('../config-releases/desired');
const { loadAgentRosterAtCommit } = await import('../config-releases/agent-roster');
const { servedConfigVolumeHead } = await import('../projects/lib/config-volume-head');
const { MemoryConfigReleaseLedger } = await import('../config-releases/__tests__/fakes');
const { loadConfigView } = await import('../config-releases/view');
const volumeReleaseModule = await import('../config-releases/volume-release');

const MANIFEST = `default_agent: alpha
skills:
  research: skills/research
  vault: skills/vault
agents:
  alpha:
    primary: true
    description: Alpha agent.
    prompt: You are alpha.
    kortix_permissions: [workspace.gitops.read, workspace.file.read]
    skills: [research]
  beta:
    description: Beta agent.
    prompt: You are beta.
    kortix_permissions: [workspace.gitops.read, workspace.file.read]
    skills: [vault]
`;
const VERSION = {
  'kortix.yaml': MANIFEST,
  'AGENTS.md': '# Rules\n',
  'skills/research/SKILL.md': '---\nname: research\ndescription: Research.\n---\nResearch.\n',
  'skills/vault/SKILL.md': '---\nname: vault\ndescription: Vault.\n---\nVAULT-MARKER\n',
  'prompts/private.md': 'PRIVATE-MARKER\n',
};
const ON = { experimental: { config_volume: true, path_access: true }, path_access_seed: { version: V(1), at: '2026-12-10T00:00:00.000Z' } };
/** `alpha`'s use set: what it gets with no grant. */
const ALPHA_USE = ['AGENTS.md', 'skills/research/SKILL.md'];

beforeAll(async () => {
  // The config object type, as the migration that lets a share write config grants will add it.
  await db.execute(sql`
    insert into kortix.object_policies (object_type, unscoped_default_for_member, description)
    values ('config', 'closed', 'Synthetic: a path of the config tree.') on conflict (object_type) do nothing`);
});

/** A view-mode workspace at version 1, a member, and `alpha`'s service account. */
async function setUp(label: string) {
  const w = await workspace(label, true, { [V(1)]: VERSION });
  await db.update(projects).set({ metadata: ON }).where(eq(projects.projectId, w.projectId));
  const [row] = await db.select({ accountId: projects.accountId }).from(projects).where(eq(projects.projectId, w.projectId));
  const accountId = row!.accountId;
  const person = crypto.randomUUID();
  await db.execute(sql`
    insert into auth.users (id, email, instance_id, aud, role, raw_user_meta_data)
    values (${person}::uuid, ${`revoke-${person.slice(0, 8)}@example.test`}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', '{}'::jsonb)`);
  await insertIntoView(db, accountMembers, [{ userId: person, accountId, accountRole: 'member' as const, isSuperAdmin: false }]);
  await insertIntoView(db, projectMembers, [{ accountId, projectId: w.projectId, userId: person, projectRole: 'member' }]);
  const alpha = await ensureAgentServiceAccount({ accountId, projectId: w.projectId, agentName: 'alpha' });
  return { ...w, project: { ...w.project, metadata: ON }, accountId, person, alpha };
}
type W = Awaited<ReturnType<typeof setUp>>;

/** One config grant to `alpha`, stored as a share stores it; answers its assignment id. */
async function grant(w: W, path: string): Promise<string> {
  const rows = await db.execute<{ assignment_id: string }>(sql`
    insert into kortix.role_assignments (account_id, principal_type, principal_id, role_id, scope_type, scope_id, object_type, object_id, source)
    select ${w.accountId}, 'service_account', ${w.alpha}, r.role_id, 'project', ${w.projectId}, 'config', ${path}, 'manual'
      from kortix.roles r where r.account_id is null and r.key = 'folder-reader'
    returning assignment_id`);
  return [...rows][0]!.assignment_id;
}

/** The desired release as the descriptor route resolves it, with the view loader and this suite's store. */
function viewDesired(w: W) {
  return resolveDesiredRelease(
    {
      project: w.project,
      baseRef: 'main',
      sessionAgent: 'alpha',
      sessionOwner: w.person,
      repositoryAccess: true,
      format: CONFIG_RELEASE_FORMAT_V3,
      recordAssignment: false,
    },
    {
      ledger: new MemoryConfigReleaseLedger(),
      build: (p, commit, variant, options) => buildConfigRelease(p, commit, variant, { ...options, store }),
      resolveBase: commits.resolveCommitSha,
      readBase: commits.readMirrorCommitSha,
      checkBase: commits.resolveCommitSha,
      loadRoster: loadAgentRosterAtCommit,
      volumeHead: servedConfigVolumeHead,
      loadView: loadConfigView,
    },
  );
}

const paths = (files: ReadonlyArray<readonly [string, string, string]> | null | undefined) => (files ?? []).map(([path]) => path);

describe('a write outside the config version reaches the next view load (#14190)', () => {
  test("(a) a revoked `/Skills` grant: the very next load omits the skill, the key moves, and the release is built again", async () => {
    const w = await setUp('crv-revoke-grant');
    const assignment = await grant(w, '/Skills/vault');
    const builds = spyOn(volumeReleaseModule, 'readVolumeViewFiles');
    try {
      const before = await viewDesired(w);
      expect(paths(before.descriptor.files)).toEqual([...ALPHA_USE, 'skills/vault/SKILL.md'].sort());
      expect(builds).toHaveBeenCalledTimes(1);
      // The revoke a person makes in Files: the IAM write path, no clock advance, no cache cleared by hand.
      await iam.revokeAssignment(iam.SYSTEM_ACTOR, w.accountId, assignment, { skipWriterAuthz: true });
      const after = await viewDesired(w);
      expect(after.view!.key).not.toBe(before.view!.key);
      expect(paths(after.descriptor.files)).toEqual(ALPHA_USE);
      expect(JSON.stringify(after.descriptor)).not.toContain('VAULT-MARKER');
      expect(after.descriptor.config_tree_id).not.toBe(before.descriptor.config_tree_id);
      expect(builds).toHaveBeenCalledTimes(2);
    } finally {
      builds.mockRestore();
    }
  });

  test("(b) IAM's file read withdrawn (a role bound to the agent that lacks it): the very next load holds the use set alone", async () => {
    const w = await setUp('crv-revoke-iam');
    await grant(w, '/Config');
    const before = await loadConfigView(w.project, 'view:alpha', w.person);
    expect(before!.readsProject).toBe(true);
    expect(before!.readable('prompts/private.md')).toBe(true);
    // The agent's ceiling becomes the bound role (iam/authorize.ts `agentPrincipalMay`): Git read, no file read.
    const roleId = crypto.randomUUID();
    await db.insert(iamRoles).values({ roleId, accountId: w.accountId, key: `git-only-${roleId.slice(0, 8)}`, name: 'git-only', scopeType: 'project' });
    await db.insert(iamRoleActions).values([{ roleId, action: 'project.gitops.read' }]);
    await iam.assignRole(iam.SYSTEM_ACTOR, w.accountId, { principal: { type: 'service_account', id: w.alpha }, roleId, scope: { type: 'project', id: w.projectId } });
    const after = await loadConfigView(w.project, 'view:alpha', w.person);
    expect(after!.key).not.toBe(before!.key);
    expect(after!.readsProject).toBe(false);
    expect(after!.readable('prompts/private.md')).toBe(false);
    expect(paths((await viewDesired(w)).descriptor.files)).toEqual(ALPHA_USE);
  });

  test('(c) an unchanged grant set: the same key, and the cached release is served (no second build)', async () => {
    const w = await setUp('crv-revoke-same');
    await grant(w, '/Skills/vault');
    const builds = spyOn(volumeReleaseModule, 'readVolumeViewFiles');
    try {
      const first = await viewDesired(w);
      const second = await viewDesired(w);
      expect(second.view!.key).toBe(first.view!.key);
      expect(second.descriptor.release_id).toBe(first.descriptor.release_id);
      expect(builds).toHaveBeenCalledTimes(1);
    } finally {
      builds.mockRestore();
    }
  });
});
