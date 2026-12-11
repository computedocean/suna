/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`):
 * the change request list filters for suggestions (Drive-style Access Plan
 * A6.1, PR8).
 *
 * `GET /v1/workspaces/:id/change-requests` takes `held` and `path`, filtered
 * in the query before the page is cut:
 * - `held=person`: the people's suggestions (`head_ref` `held:person`);
 *   `held=session`: the agent sessions' held changes (`held:<session_id>`);
 *   `held=any`: both. Any other value is a 400.
 * - `path=<tree path>` (`/Agents`, `/Skills`, `/Config` or a path below one):
 *   the held changes whose held files are at that Files tree path or below
 *   it (iam/path-access.ts `treePath`). A merged or closed one keeps no held
 *   files, so it never matches. Any other path is a 400.
 * Without them the list is the query it was. Every filter keeps the
 * caller's read view.
 *
 * Every fixture is synthetic.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Workspace } from './helpers/config-volume-write-refusal';

const { pathAccessSeedWorld, agentFile } = await import('./helpers/path-access-seed-world');
const { call } = await import('./helpers/config-volume-write-refusal');
const { personWithId } = await import('./helpers/path-access-fixtures');
const { and, eq, like, ne } = await import('drizzle-orm');
const { changeRequests } = await import('@kortix/db');
const { db } = await import('../shared/db');

const world = pathAccessSeedWorld('kortix-cr-held-filters-');
const { fx, workspaceAt, send } = world;

beforeAll(() => world.setup('integration-change-requests-held-filters'));
afterAll(() => world.teardown());

const GIT_READ = ['project.read', 'project.file.read', 'project.gitops.read'];
type Row = { cr_id: string; number: number; head_ref: string; status: string };

/** A seeded workspace with a person's suggestion (an agent file), an agent session's held change (a workflow) and a newer git request. */
async function suggestions() {
  const w = await workspaceAt('seeded');
  const suggester = await personWithId(w, { actions: GIT_READ }, 'suggester');
  const held = await call({ ...w, token: suggester.bearer }, 'POST', `/v1/projects/${w.projectId}/config/changes`, {
    base: fx.headOf(w),
    message: 'synthetic: a suggestion',
    files: [{ path: 'agents/writer-edit.yaml', content: agentFile('writer-edit', [], 'Suggested.') }],
    removes: [],
  });
  expect(held.status).toBe(202);
  const person = (held.body.change_request as { cr_id: string }).cr_id;
  const bySession = await send(w, 'drafter', 'workflow');
  expect(bySession.status).toBe(202);
  const mine = eq(changeRequests.projectId, w.projectId);
  const [session] = await db.select().from(changeRequests).where(and(mine, like(changeRequests.headRef, 'held:%'), ne(changeRequests.headRef, 'held:person')));
  const rows = await db.select({ number: changeRequests.number }).from(changeRequests).where(mine);
  const number = Math.max(...rows.map((r) => r.number)) + 1;
  const [git] = await db
    .insert(changeRequests)
    .values({ accountId: w.accountId, projectId: w.projectId, number, title: 'Synthetic git request', baseRef: 'main', headRef: 'feature/synthetic', status: 'open', createdBy: w.owner })
    .returning();
  return { w, suggester, person, session: session!.crId, git: git!.crId };
}

const list = async (w: Workspace, token: string, query: string) => {
  const r = await call({ ...w, token }, 'GET', `/v1/workspaces/${w.projectId}/change-requests${query}`);
  return { status: r.status, body: r.body, ids: ((r.body.change_requests as Row[] | undefined) ?? []).map((row) => row.cr_id), next: r.body.next_cursor };
};

describe('held: the suggestions, filtered before the page is cut', () => {
  test('person, session and any keep their kind; no filter lists every request as before; another value: 400', async () => {
    const { w, person, session, git } = await suggestions();
    expect((await list(w, w.token, '?status=open')).ids).toEqual([git, session, person]);
    expect((await list(w, w.token, '?status=open&held=person')).ids).toEqual([person]);
    expect((await list(w, w.token, '?status=open&held=session')).ids).toEqual([session]);
    expect((await list(w, w.token, '?held=any')).ids).toEqual([session, person]);
    const bad = await list(w, w.token, '?held=everyone');
    expect([bad.status, bad.body.error]).toEqual([400, 'Invalid held filter: person, session or any']);
  });

  test('the page is cut after the filter: one per page walks only the suggestions', async () => {
    const { w, person, session } = await suggestions();
    const first = await list(w, w.token, '?held=any&limit=1');
    expect([first.ids, first.next]).toEqual([[session], expect.any(String)]);
    const second = await list(w, w.token, `?held=any&limit=1&cursor=${first.next}`);
    expect([second.ids, second.next]).toEqual([[person], null]);
    // Unfiltered, the first page of one is the newer git request.
    expect((await list(w, w.token, '?limit=1')).ids).not.toContain(person);
  });

  test("the caller's read view still applies: a reader who is not the author lists no one else's suggestion", async () => {
    const { w, suggester, person } = await suggestions();
    expect((await list(w, suggester.bearer, '?held=person')).ids).toEqual([person]);
    const other = await personWithId(w, { actions: GIT_READ }, 'other');
    expect((await list(w, other.bearer, '?held=person')).ids).toEqual([]);
    expect((await list(w, other.bearer, `?path=${encodeURIComponent('/Agents/writer-edit.yaml')}`)).ids).toEqual([]);
  });
});

describe('path: the held changes that change a Files tree path', () => {
  test('a file, its folder and its top folder match; another path does not; a merged or closed one keeps no files', async () => {
    const { w, person, session } = await suggestions();
    const at = async (path: string, extra = '') => (await list(w, w.token, `?path=${encodeURIComponent(path)}${extra}`)).ids;
    expect(await at('/Agents/writer-edit.yaml')).toEqual([person]);
    expect(await at('/Agents')).toEqual([person]);
    expect(await at('/Config/workflows/drafter.md')).toEqual([session]);
    expect(await at('/Config/workflows')).toEqual([session]);
    expect(await at('/Config')).toEqual([session]);
    expect(await at('/Skills')).toEqual([]);
    expect(await at('/Agents/writer.yaml')).toEqual([]);
    expect(await at('/Agents/writer-edit.yaml', '&held=session')).toEqual([]);

    const closed = await call(w, 'POST', `/v1/projects/${w.projectId}/change-requests/${session}/close`, {});
    expect(closed.status).toBe(200);
    expect(await at('/Config/workflows', '&status=all')).toEqual([]);
  });

  test('a path outside the config tree, or one that climbs: 400', async () => {
    const { w } = await suggestions();
    for (const path of ['/team', 'Agents', '/Agents/../Users', '/Agents/', '/Config//x']) {
      const r = await list(w, w.token, `?path=${encodeURIComponent(path)}`);
      expect([path, r.status, r.body.error]).toEqual([path, 400, 'Invalid path: name a path in /Agents, /Skills or /Config']);
    }
  });
});
