import { browserSession } from './helpers/browser-session';
import { describe, expect, test, beforeAll, afterAll, spyOn } from 'bun:test';
import { eq, sql } from 'drizzle-orm';
import { accountMembers, accounts, platformUserRoles, projectMembers, projects } from '@kortix/db';
import { db } from '../shared/db';
import { config } from '../config';
import { app } from '../index';
import { createAccountToken } from '../repositories/account-tokens';
import { insertIntoView } from './helpers/compat-views';

// PATCH /v1/projects/:projectId/features (canonical) and .../experimental
// (deprecated alias) drive the real HTTP route against the real DB. The two
// paths share one handler, so the alias must be byte-for-byte equivalent, and
// the ordering fixes this route was rewritten for must hold:
//   • an archived project is read-only — 404 BEFORE the metadata write, not
//     after it (the old handler committed the mutation and then 404'd);
//   • a malformed body is a 400, not a silently-empty object that reports the
//     misleading "Unknown feature flag 'undefined'".
const ACCOUNT = crypto.randomUUID();
const PROJECT = crypto.randomUUID();
const ARCHIVED = crypto.randomUUID();
const MANAGER = crypto.randomUUID();
/** A project member who is also a platform operator (kortix.platform_user_roles). */
const OPERATOR = crypto.randomUUID();

const minted: string[] = [];
let secret = '';
let operatorSecret = '';

let operatorBrowser: Awaited<ReturnType<typeof browserSession>>;

beforeAll(async () => {
  await db.execute(sql`alter table kortix.account_tokens add column if not exists agent_grant jsonb`);
  await db.execute(sql`alter table kortix.account_tokens add column if not exists session_id text`);
  await db.execute(
    sql`alter table kortix.account_tokens add column if not exists service_account_id uuid`,
  );

  await db.insert(accounts).values({ accountId: ACCOUNT, name: 'feature-flag-toggle-test' });
  await db.insert(projects).values([
    {
      projectId: PROJECT,
      accountId: ACCOUNT,
      name: 'feature-flag-toggle-test-project',
      repoUrl: 'https://example.com/feature-flag-toggle.git',
    },
    {
      projectId: ARCHIVED,
      accountId: ACCOUNT,
      name: 'feature-flag-toggle-archived-project',
      repoUrl: 'https://example.com/feature-flag-toggle-archived.git',
      status: 'archived',
      metadata: { experimental: { apps: true } },
    },
  ]);
  await insertIntoView(db, accountMembers, [
    { userId: MANAGER, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
    { userId: OPERATOR, accountId: ACCOUNT, accountRole: 'member', isSuperAdmin: false },
  ]);
  await insertIntoView(db, projectMembers, [
    { accountId: ACCOUNT, projectId: PROJECT, userId: MANAGER, projectRole: 'manager' },
    { accountId: ACCOUNT, projectId: PROJECT, userId: OPERATOR, projectRole: 'manager' },
    { accountId: ACCOUNT, projectId: ARCHIVED, userId: MANAGER, projectRole: 'manager' },
  ]);

  // Account-scoped (no projectId): a project-scoped token is rejected by the
  // auth middleware before the handler when it addresses a different project,
  // and this suite must reach the handler for BOTH projects.
  const token = await createAccountToken({
    accountId: ACCOUNT,
    userId: MANAGER,
    name: 'feature-flag-toggle-test',
  });
  minted.push(token.tokenId);
  secret = token.secretKey;

  await db.insert(platformUserRoles).values({ accountId: OPERATOR, role: 'admin' });
  operatorBrowser = await browserSession(OPERATOR);
  operatorSecret = operatorBrowser.token;
});

afterAll(async () => {
  await operatorBrowser?.dispose();
  for (const tokenId of minted) {
    await db.execute(sql`delete from kortix.account_tokens where token_id = ${tokenId}`);
  }
  await db.delete(platformUserRoles).where(eq(platformUserRoles.accountId, OPERATOR));
  await db.delete(projects).where(eq(projects.accountId, ACCOUNT));
  await db.delete(accounts).where(eq(accounts.accountId, ACCOUNT));
});

function patch(path: string, body: string | undefined, bearer = secret) {
  return app.request(path, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body } : {}),
  });
}

async function storedOverrides(projectId: string): Promise<Record<string, unknown> | undefined> {
  const [row] = await db
    .select({ metadata: projects.metadata })
    .from(projects)
    .where(eq(projects.projectId, projectId))
    .limit(1);
  return (row?.metadata as { experimental?: Record<string, unknown> } | null)?.experimental;
}

describe('PATCH /v1/projects/:projectId/features', () => {
  test('sets, then clears, a per-project override', async () => {
    const on = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'reminders', enabled: true }));
    expect(on.status).toBe(200);
    expect((await on.json()).experimental.reminders).toBe(true);
    expect(await storedOverrides(PROJECT)).toEqual({ reminders: true });

    const off = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'reminders', enabled: false }));
    expect(off.status).toBe(200);
    expect((await off.json()).experimental.reminders).toBe(false);
    expect(await storedOverrides(PROJECT)).toEqual({ reminders: false });

    const cleared = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'reminders', enabled: null }));
    expect(cleared.status).toBe(200);
    // reminders' platform default is on, so clearing the override lands back on true.
    expect((await cleared.json()).experimental.reminders).toBe(true);
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('the /experimental alias behaves identically', async () => {
    const viaAlias = await patch(
      `/v1/projects/${PROJECT}/experimental`,
      JSON.stringify({ feature: 'reminders', enabled: true }),
    );
    expect(viaAlias.status).toBe(200);
    const aliasBody = await viaAlias.json();
    expect(aliasBody.experimental.reminders).toBe(true);
    expect(await storedOverrides(PROJECT)).toEqual({ reminders: true });

    const viaCanonical = await patch(
      `/v1/projects/${PROJECT}/features`,
      JSON.stringify({ feature: 'reminders', enabled: true }),
    );
    expect(viaCanonical.status).toBe(200);
    const canonicalBody = await viaCanonical.json();
    expect(canonicalBody.experimental).toEqual(aliasBody.experimental);
    expect(canonicalBody.experimental_features).toEqual(aliasBody.experimental_features);

    await patch(
      `/v1/projects/${PROJECT}/features`,
      JSON.stringify({ feature: 'reminders', enabled: null }),
    );
  });

  test('the withdrawn chat and project_channels keys write channels, for released clients', async () => {
    const on = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'project_channels', enabled: true }));
    expect(on.status).toBe(200);
    const body = await on.json();
    expect([body.experimental.channels, body.experimental.chat, body.experimental.project_channels]).toEqual([true, true, true]);
    expect(await storedOverrides(PROJECT)).toEqual({ channels: true });

    const off = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'chat', enabled: false }));
    expect(off.status).toBe(200);
    const offBody = await off.json();
    expect([offBody.experimental.channels, offBody.experimental.chat, offBody.experimental.project_channels]).toEqual([false, false, false]);
    expect(await storedOverrides(PROJECT)).toEqual({ channels: false });

    await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'channels', enabled: null }));
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('platinum_browser: a write clears the earlier browser keys, so a reset returns it to its default', async () => {
    const platinum = config as { PLATINUM_API_URL?: string; PLATINUM_API_KEY?: string };
    const before = { url: platinum.PLATINUM_API_URL, key: platinum.PLATINUM_API_KEY };
    platinum.PLATINUM_API_URL = 'https://platinum.example.test';
    platinum.PLATINUM_API_KEY = 'test-key';
    const earlier = (metadata: Record<string, boolean>) =>
      db.update(projects).set({ metadata: { experimental: metadata } }).where(eq(projects.projectId, PROJECT));
    try {
      await earlier({ browser_accounts: true, session_browser: false });
      const off = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'platinum_browser', enabled: false }));
      expect(off.status).toBe(200);
      expect((await off.json()).experimental.platinum_browser).toBe(false);
      expect(await storedOverrides(PROJECT)).toEqual({ platinum_browser: false });

      await earlier({ session_browser: true });
      const reset = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'platinum_browser', enabled: null }));
      expect(reset.status).toBe(200);
      expect((await reset.json()).experimental.platinum_browser).toBe(false);
      expect(await storedOverrides(PROJECT)).toBeUndefined();

      for (const key of ['browser_accounts', 'session_browser']) {
        const old = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: key, enabled: true }));
        expect(old.status).toBe(400);
      }
    } finally {
      platinum.PLATINUM_API_URL = before.url;
      platinum.PLATINUM_API_KEY = before.key;
    }
  });

  test('an unknown flag is a 400', async () => {
    const res = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'nope', enabled: true }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Unknown feature flag 'nope'");
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('a non-boolean, non-null `enabled` is a 400', async () => {
    const res = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'reminders', enabled: 'yes' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('enabled must be a boolean or null');
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('a malformed body is a 400, never a misreported unknown flag', async () => {
    // Unparseable / non-object bodies are rejected by the route's zod body
    // validator (the shared `{ error: true, message: 'Validation failed' }`
    // envelope) before the handler runs.
    for (const body of ['{ not json', '"apps"', 'null']) {
      const res = await patch(`/v1/projects/${PROJECT}/features`, body);
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).not.toContain('Unknown feature flag');
    }
    const array = await patch(`/v1/projects/${PROJECT}/features`, '[]');
    expect(array.status).toBe(400);
    expect(JSON.stringify(await array.json())).not.toContain('Unknown feature flag');
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('a body that bypasses the JSON validator still 400s in the handler', async () => {
    // Without `content-type: application/json` the zod body validator does not
    // run, so the handler's own strict-body guard is the one that answers.
    const res = await app.request(`/v1/projects/${PROJECT}/features`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${secret}` },
      body: '{ not json',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Request body must be a JSON object');
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('an archived project is 404 and its metadata is NOT mutated', async () => {
    for (const path of [`/v1/projects/${ARCHIVED}/features`, `/v1/projects/${ARCHIVED}/experimental`]) {
      const res = await patch(path, JSON.stringify({ feature: 'review_swipe', enabled: false }));
      expect(res.status).toBe(404);
      expect((await res.json()).error).toBe('Not found');
      // The seed carries a leftover `apps: true` from before Apps went GA —
      // inert, and a marker that a 404'd write touches nothing.
      expect(await storedOverrides(ARCHIVED)).toEqual({ apps: true });
    }
  });

  test('the graduated apps, llm_gateway, session_log, session_log_restore, workspace_volume and chrome keys are unknown: 400, not an operator-only 403, and nothing is stored', async () => {
    // Apps went GA (2026-10-14), the LLM gateway became the only model path
    // (2026-10-20) and the session log the only saved history (2026-10-22):
    // the keys left the registry and the contract. A project manager — or
    // anyone with settings.write — PATCHing one gets the ordinary unknown-key
    // 400; the operator-only refusal is unreachable. `session_log_restore` (the
    // boot restore from the session log) graduated on 2026-11-05, and
    // `workspace_volume` (stateless sandboxes, operator-only until then) on 2026-11-23
    // and `chrome` (Kortix in Chrome) on 2026-11-24.
    for (const feature of ['apps', 'llm_gateway', 'session_log', 'session_log_restore', 'connectors_v2', 'connectors_api_discover', 'workspace_volume', 'chrome']) {
      for (const enabled of [true, false, null]) {
        const res = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature, enabled }));
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(`Unknown feature flag '${feature}'`);
      }
    }
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('GET project still reports the graduated keys as on, and the catalog lists none', async () => {
    // Old clients read `experimental.apps` / `.llm_gateway` / `.session_log`; false
    // would mean "Apps off" / "native model mode" / "read the v1 transcript", none of which exists.
    const res = await app.request(`/v1/projects/${PROJECT}`, { headers: { Authorization: `Bearer ${secret}` } });
    expect(res.status).toBe(200);
    const body = await res.json();
    // `connectors_v2` / `connectors_api_discover` (graduated 2026-10-24): older
    // SDKs and hosts read false as "show the legacy catalog".
    expect(body.experimental).toMatchObject({
      apps: true,
      llm_gateway: true,
      session_log: true,
      session_log_restore: true,
      connectors_v2: true,
      connectors_api_discover: true,
    });
    const keys = body.experimental_features.map((f: { key: string }) => f.key);
    expect(keys).not.toContain('connectors_v2');
    expect(keys).not.toContain('connectors_api_discover');
    expect(keys).not.toContain('apps');
    expect(keys).not.toContain('llm_gateway');
    expect(keys).not.toContain('session_log');
    expect(keys).not.toContain('session_log_restore');
    expect(keys).not.toContain('workspace_volume');
    expect(keys).not.toContain('chrome');
    // `chrome` stays on the row for older web, SDK and CLI builds: whether this API serves Kortix in Chrome.
    expect(body.experimental.chrome).toBe(config.KORTIX_CHROME_ENABLED);
  });
});

// `config_volume`, `change_request_automerge` and `change_request_lifecycle`
// are internal-only (catalogHidden): `PATCH` refuses them to a project manager
// and the operator route writes them.
describe('operator-only flags: config_volume, change_request_automerge and change_request_lifecycle', () => {
  // `config_volume` is available only with a Platinum key and without the kill
  // switch: pin both so a developer's apps/api/.env.local does not change the result.
  // Turning it on imports the git config first; this project's repository is a
  // placeholder no git can read, so the import is stubbed here
  // (integration-config-import-http.test.ts runs it through the same route).
  // Turning `path_access` on moves the agents into their own files first, then
  // seeds their config grants; this project has no config volume, so the split
  // and the seed are stubbed too (integration-path-access-agent-split.test.ts
  // and integration-path-access-seed.test.ts run them through the same route).
  const saved = { platinumKey: config.PLATINUM_API_KEY, configVolumes: config.KORTIX_CONFIG_VOLUMES, pathAccess: config.KORTIX_PATH_ACCESS };
  let switchImport: { mockRestore(): void } | undefined;
  let agentSplit: { mockRestore(): void } | undefined;
  let seed: { mockRestore(): void } | undefined;
  beforeAll(async () => {
    config.PLATINUM_API_KEY = 'pt_synthetic_feature_flag_toggle';
    config.KORTIX_CONFIG_VOLUMES = '';
    config.KORTIX_PATH_ACCESS = '';
    const configImport = await import('../projects/config-volume/import');
    switchImport = spyOn(configImport, 'importConfigForSwitch').mockResolvedValue(null);
    const split = await import('../projects/agent-split');
    agentSplit = spyOn(split, 'splitAgentsForPathAccess').mockResolvedValue({ status: 'unchanged', agents: 0 });
    const seeding = await import('../projects/path-access-seed');
    seed = spyOn(seeding, 'seedPathAccess').mockResolvedValue({ version: 'synthetic', agents: 0, inserted: 0, updated: 0, deleted: 0, kept: 0, pruned: 0, seededAt: '2026-11-01T00:00:00.000Z', reseed: false, applied: true });
  });
  afterAll(() => {
    config.PLATINUM_API_KEY = saved.platinumKey;
    config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
    config.KORTIX_PATH_ACCESS = saved.pathAccess;
    switchImport?.mockRestore();
    agentSplit?.mockRestore();
    seed?.mockRestore();
  });

  function put(body: unknown) {
    return app.request(`/v1/admin/api/projects/${PROJECT}/features`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${operatorSecret}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  async function readProject() {
    const res = await app.request(`/v1/projects/${PROJECT}`, { headers: { Authorization: `Bearer ${secret}` } });
    expect(res.status).toBe(200);
    return res.json();
  }

  for (const feature of ['config_volume', 'change_request_automerge', 'change_request_lifecycle']) {
    test(`${feature}: a project manager's PATCH is 403 feature_operator_only; the operator's PUT is 200 and reads back; the Settings list shows it only while on`, async () => {
      for (const enabled of [true, false, null]) {
        const refused = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature, enabled }));
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ code: 'feature_operator_only' });
      }
      expect(await storedOverrides(PROJECT)).toBeUndefined();
      const before = await readProject();
      expect(before.experimental[feature]).toBe(false);
      expect(before.experimental_features.map((f: { key: string }) => f.key)).not.toContain(feature);

      const on = await put({ feature, enabled: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ project_id: PROJECT, feature, override: true, enabled: true });
      expect(await storedOverrides(PROJECT)).toEqual({ [feature]: true });
      const afterOn = await readProject();
      expect(afterOn.experimental[feature]).toBe(true);
      expect(afterOn.experimental_features.find((f: { key: string }) => f.key === feature)).toMatchObject({
        enabled: true,
        overridden: true,
        operator_only: true,
      });

      const off = await put({ feature, enabled: null });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ override: null, enabled: false });
      expect(await storedOverrides(PROJECT)).toBeUndefined();
      const afterOff = await readProject();
      expect(afterOff.experimental[feature]).toBe(false);
      expect(afterOff.experimental_features.map((f: { key: string }) => f.key)).not.toContain(feature);
    });
  }

  // `path_access` builds on `config_volume` (registry `requires`, Drive-style Access Plan A0.3).
  test('path_access: 409 feature_requires_flag while config_volume is off; with it on the operator turns it on and it reads back; config_volume off turns it off', async () => {
    for (const enabled of [true, false, null]) {
      const refused = await patch(`/v1/projects/${PROJECT}/features`, JSON.stringify({ feature: 'path_access', enabled }));
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'feature_operator_only' });
    }

    const early = await put({ feature: 'path_access', enabled: true });
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ code: 'feature_requires_flag', feature: 'path_access', requires: 'config_volume' });
    expect(await storedOverrides(PROJECT)).toBeUndefined();
    // Off and a clear need no config_volume.
    expect((await put({ feature: 'path_access', enabled: false })).status).toBe(200);
    expect((await put({ feature: 'path_access', enabled: null })).status).toBe(200);
    expect(await storedOverrides(PROJECT)).toBeUndefined();

    expect((await put({ feature: 'config_volume', enabled: true })).status).toBe(200);
    const on = await put({ feature: 'path_access', enabled: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ project_id: PROJECT, feature: 'path_access', override: true, enabled: true });
    expect(await storedOverrides(PROJECT)).toEqual({ config_volume: true, path_access: true });
    const afterOn = await readProject();
    expect(afterOn.experimental.path_access).toBe(true);
    expect(afterOn.experimental_features.find((f: { key: string }) => f.key === 'path_access')).toMatchObject({ enabled: true, operator_only: true });

    // config_volume off: path_access resolves off and leaves the list; its stored choice stays.
    expect((await put({ feature: 'config_volume', enabled: false })).status).toBe(200);
    const afterOff = await readProject();
    expect(afterOff.experimental.path_access).toBe(false);
    expect(afterOff.experimental_features.map((f: { key: string }) => f.key)).not.toContain('path_access');
    expect(await storedOverrides(PROJECT)).toEqual({ config_volume: false, path_access: true });

    expect((await put({ feature: 'path_access', enabled: null })).status).toBe(200);
    expect((await put({ feature: 'config_volume', enabled: null })).status).toBe(200);
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });
});

describe('PUT /v1/admin/api/projects/:id/features', () => {
  function put(projectId: string, body: unknown, bearer: string) {
    return app.request(`/v1/admin/api/projects/${projectId}/features`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  test('a non-operator gets 403 and nothing is stored', async () => {
    const res = await put(PROJECT, { feature: 'review_swipe', enabled: true }, secret);
    expect(res.status).toBe(403);
    expect(await storedOverrides(PROJECT)).toBeUndefined();
  });

  test('an operator sets and clears a flag; unknown or graduated flag 400; unknown or archived project 404', async () => {
    const on = await put(PROJECT, { feature: 'review_swipe', enabled: true }, operatorSecret);
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ project_id: PROJECT, feature: 'review_swipe', override: true, enabled: true });
    expect(await storedOverrides(PROJECT)).toEqual({ review_swipe: true });

    // Cleared: the platform default, off.
    const cleared = await put(PROJECT, { feature: 'review_swipe', enabled: null }, operatorSecret);
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ override: null, enabled: false });
    expect(await storedOverrides(PROJECT)).toBeUndefined();

    expect((await put(PROJECT, { feature: 'nope', enabled: true }, operatorSecret)).status).toBe(400);
    expect((await put(PROJECT, { feature: 'apps', enabled: true }, operatorSecret)).status).toBe(400);
    expect((await put(PROJECT, { feature: 'llm_gateway', enabled: true }, operatorSecret)).status).toBe(400);
    expect((await put(PROJECT, { feature: 'session_log', enabled: true }, operatorSecret)).status).toBe(400);
    expect((await put(PROJECT, { feature: 'session_log_restore', enabled: true }, operatorSecret)).status).toBe(400);
    expect((await put(PROJECT, { feature: 'workspace_volume', enabled: true }, operatorSecret)).status).toBe(400);
    expect((await put(PROJECT, { feature: 'chrome', enabled: false }, operatorSecret)).status).toBe(400);
    // Withdrawn 2026-12-04: the calendar was removed.
    expect((await put(PROJECT, { feature: 'calendar', enabled: true }, operatorSecret)).status).toBe(400);
    expect((await put(crypto.randomUUID(), { feature: 'review_swipe', enabled: true }, operatorSecret)).status).toBe(404);
    expect((await put(ARCHIVED, { feature: 'review_swipe', enabled: false }, operatorSecret)).status).toBe(404);
    expect(await storedOverrides(ARCHIVED)).toEqual({ apps: true });
  });
});
