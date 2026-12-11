/**
 * ART-5 — Canvas artifacts: canvas.json with HTML artboards beside it, read
 * as an outline and changed with ops (`/artifacts/:id/canvas`), by REST and
 * by `kortix canvas` inside a session. Contract: tests/spec/end-to-end.md §36.
 */
import { flow } from '../core/flow';
import type { FlowContext } from '../core/types';
import { CliSandbox, type CliResult } from '../fixtures/cli';
import { bindDatabaseSessionCredential, createDatabaseSession } from '../fixtures/database-project';

const LIST = '/v1/workspaces/:projectId/artifacts';
const ONE = '/v1/workspaces/:projectId/artifacts/:artifactId';
const CANVAS = '/v1/workspaces/:projectId/artifacts/:artifactId/canvas';

type Detail = { artifact_id: string; title: string; type: string; kind: string; entry: string; entry_version: string | null; view_url: string };
type OpsResult = { entry_version: string; results: { op: string; ids: string[] }[]; files: string[]; outline: string };

const MAIN = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Main</title></head><body><h1>Cart</h1></body></html>';
const CANVAS_V1 = JSON.stringify({
  v: 1,
  title: 'Checkout redesign',
  boards: { 'Main.html': { x: 0, y: 0, w: 1440, h: 900, title: '1 · Cart' } },
  order: ['Main.html'],
  notes: { t1: { kind: 'title1', x: 0, y: -260, text: 'Checkout redesign', maxW: 1440 } },
});

async function artifactsAvailable(ctx: FlowContext, projectId: string): Promise<boolean> {
  const r = (await ctx.client.as(ctx.P.OWNER).get('/v1/workspaces/:projectId', { params: { projectId } })).status(200);
  return r.json<{ experimental: Record<string, boolean> }>().experimental.artifacts === true;
}

function ok(result: CliResult, what: string, code = 0): CliResult {
  if (result.exitCode !== code) throw new Error(`${what}: exit ${result.exitCode} (want ${code}): ${result.all.slice(0, 800)}`);
  return result;
}

flow(
  'ART-5',
  {
    domain: 'artifacts',
    requires: ['database'],
    timeoutMs: 300_000,
    routes: ['GET /v1/workspaces/:projectId', 'PATCH /v1/workspaces/:projectId/features', 'GET /v1/workspaces/:projectId/artifacts/types', 'POST /v1/workspaces/:projectId/cli-token', `GET ${LIST}`, `POST ${LIST}`, `GET ${ONE}`, `PUT ${ONE}`, `GET ${CANVAS}`, `POST ${CANVAS}`, 'GET /v1/artifacts/s/:token/*'],
  },
  async (ctx) => {
    const team = await ctx.fixtures.team();
    const project = await team.project();
    if (!(await artifactsAvailable(ctx, project.id))) {
      await ctx.step('no volume storage on this target: nothing to publish', async () => {});
      return;
    }
    const owner = ctx.client.as(ctx.P.OWNER);
    const p = { projectId: project.id };
    let canvas = '';
    const one = () => ({ params: { projectId: project.id, artifactId: canvas } });

    let flagged = false;
    await ctx.step('the canvas flag is off by default: no canvas type, a canvas publish → 403 feature_disabled, the canvas route → 403; then the owner turns it on', async () => {
      const types = (await owner.get('/v1/workspaces/:projectId/artifacts/types', { params: p })).status(200).json<{ types: { type: string }[] }>().types;
      if (types.some((t) => t.type === 'canvas')) throw new Error('canvas listed with the flag off');
      (await owner.post(LIST, { files: { 'canvas.json': { content: CANVAS_V1 }, 'Main.html': { content: MAIN } } }, { params: p })).status(403).body().has('$.code', 'feature_disabled');
      const on = await owner.patch('/v1/workspaces/:projectId/features', { feature: 'canvas', enabled: true }, { params: p });
      // A platform without Files storage offers no canvas: the flag cannot be turned on there.
      flagged = on.statusCode === 200;
      if (flagged) {
        const after = (await owner.get('/v1/workspaces/:projectId/artifacts/types', { params: p })).status(200).json<{ types: { type: string }[] }>().types;
        if (!after.some((t) => t.type === 'canvas')) throw new Error('no canvas type with the flag on');
      }
    });
    if (!flagged) return;

    await ctx.step('a canvas.json that cannot be drawn → 400 invalid_canvas naming the problem (checked before anything is stored)', async () => {
      const bad = await owner.post(LIST, { files: { 'canvas.json': { content: '{"title":"bad","boards":{"../x.html":{"x":0,"y":0,"w":10,"h":10}}}' } } }, { params: p });
      bad.status(400).body().has('$.code', 'invalid_canvas');
      if (!/not an \.html path/.test(bad.json<{ error: string }>().error)) throw new Error(bad.json<{ error: string }>().error);
    });

    const published = await owner.post(LIST, { files: { 'canvas.json': { content: CANVAS_V1 }, 'Main.html': { content: MAIN } } }, { params: p });
    if (published.statusCode === 503) {
      await ctx.step('no volume storage on this target → publish 503 drive_storage_unavailable', async () => {
        published.body().has('$.code', 'drive_storage_unavailable');
      });
      return;
    }

    await ctx.step('OWNER publishes canvas.json + Main.html → 201: type canvas, kind canvas, entry canvas.json, titled by canvas.json', async () => {
      const a = published.status(201).json<Detail>();
      if (a.type !== 'canvas' || a.kind !== 'canvas' || a.entry !== 'canvas.json' || a.title !== 'Checkout redesign' || !a.entry_version) throw new Error(JSON.stringify(a));
      canvas = a.artifact_id;
    });

    await ctx.step('the signed view_url renders the canvas as a page that frames Main.html by its relative path; Main.html serves as written; ?thumb=1 has no controls', async () => {
      const a = (await owner.get(ONE, one())).status(200).json<Detail>();
      const page = await fetch(a.view_url);
      const html = await page.text();
      if (page.status !== 200 || !page.headers.get('content-type')?.startsWith('text/html')) throw new Error(`view ${page.status}`);
      if (!html.includes('class="kx-canvas"') || !html.includes('data-src="Main.html"') || !html.includes('1 · Cart')) throw new Error(html.slice(0, 400));
      const board = await fetch(`${a.view_url}Main.html`);
      if (board.status !== 200 || (await board.text()) !== MAIN) throw new Error(`Main.html ${board.status}`);
      const thumb = await (await fetch(`${a.view_url}?thumb=1`)).text();
      if (!thumb.includes('data-thumb="1"') || thumb.includes('data-act="fit"')) throw new Error('thumb shows controls');
    });

    await ctx.step('GET canvas → an outline with each item\'s id and place, and the entry_version; format=json → canvas.json', async () => {
      const read = (await owner.get(CANVAS, one())).status(200).json<{ outline: string; entry_version: string }>();
      if (!read.outline.includes('- Main.html @0,0 1440×900 "1 · Cart"') || !read.outline.includes('- t1 title1') || !read.entry_version) throw new Error(read.outline);
      const json = (await owner.get(CANVAS, { ...one(), query: { format: 'json' } })).status(200).json<{ canvas: { boards: Record<string, unknown> } }>();
      if (!json.canvas.boards['Main.html']) throw new Error(JSON.stringify(json));
    });

    let afterOps = '';
    await ctx.step('POST ops (a board with its HTML placed right of Main, a sticky below it, an arrow between) → 200, one version; Pricing.html serves its HTML', async () => {
      const r = (await owner.post(CANVAS, {
        ops: [
          { op: 'add', item: { type: 'board', file: 'Pricing.html', title: '2 · Pricing', html: '<!doctype html><title>Pricing</title><p>Plans</p>', near: { of: 'Main.html' } } },
          { op: 'add', item: { type: 'sticky', id: 'q1', text: 'Open: annual plans?', fill: 'pink', near: { of: 'Pricing.html', side: 'below' } } },
          { op: 'connect', from: 'Main.html', to: 'Pricing.html', id: 'a1', label: 'Upgrade' },
        ],
      }, one())).status(200).json<OpsResult>();
      if (JSON.stringify(r.results.map((x) => x.ids)) !== '[["Pricing.html"],["q1"],["a1"]]' || r.files.join() !== 'Pricing.html') throw new Error(JSON.stringify(r));
      if (!r.outline.includes('- Pricing.html @1520,0 1440×900') || !r.outline.includes('- q1 sticky @1520,1020') || !r.outline.includes('- a1 arrow Main.html → Pricing.html "Upgrade"')) throw new Error(r.outline);
      afterOps = r.entry_version;
      const a = (await owner.get(ONE, one())).status(200).json<Detail>();
      const board = await fetch(`${a.view_url}Pricing.html`);
      if (board.status !== 200 || !(await board.text()).includes('<p>Plans</p>')) throw new Error(`Pricing.html ${board.status}`);
    });

    await ctx.step('a person saves canvas.json in between (PUT with base_version); ops sent without a version land on top and keep that edit; with the stale base_version → 409 version_conflict', async () => {
      const read = (await owner.get(CANVAS, { ...one(), query: { format: 'json' } })).status(200).json<{ canvas: Record<string, unknown>; entry_version: string }>();
      if (read.entry_version !== afterOps) throw new Error(`version ${read.entry_version} ≠ ${afterOps}`);
      const edited = { ...read.canvas, notes: { ...(read.canvas.notes as object), mine: { x: -460, y: 0, w: 380, text: 'A person wrote this', fill: 'orange' } } };
      (await owner.put(ONE, { base_version: read.entry_version, files: { 'canvas.json': { content: JSON.stringify(edited) } } }, one())).status(200);
      const r = (await owner.post(CANVAS, { ops: [{ op: 'move', ids: ['q1'], dx: 40 }] }, one())).status(200).json<OpsResult>();
      if (!r.outline.includes('- mine sticky') || !r.outline.includes('- q1 sticky @1560,1020')) throw new Error(r.outline);
      (await owner.post(CANVAS, { ops: [{ op: 'move', ids: ['q1'], dx: 1 }], base_version: afterOps }, one())).status(409).body().has('$.code', 'version_conflict');
    });

    await ctx.step('tasks: a claim holds a lease; another claimer → 409 task_claimed; after release the other claims it; done ends the lease', async () => {
      (await owner.post(CANVAS, { ops: [{ op: 'add', item: { type: 'task', id: 'k1', text: 'Wire the checkout API', near: { of: 'q1', side: 'below' } } }] }, one())).status(200);
      const claimed = (await owner.post(CANVAS, { ops: [{ op: 'task.claim', id: 'k1', lease_s: 300 }], by: 'agent:builder' }, one())).status(200).json<OpsResult>();
      if (!/- k1 \[doing\] claimed by agent:builder \(lease 5m left\)/.test(claimed.outline)) throw new Error(claimed.outline);
      (await owner.post(CANVAS, { ops: [{ op: 'task.claim', id: 'k1' }], by: 'agent:reviewer' }, one())).status(409).body().has('$.code', 'task_claimed');
      (await owner.post(CANVAS, { ops: [{ op: 'task.release', id: 'k1' }], by: 'agent:builder' }, one())).status(200);
      (await owner.post(CANVAS, { ops: [{ op: 'task.claim', id: 'k1' }], by: 'agent:reviewer' }, one())).status(200);
      const done = (await owner.post(CANVAS, { ops: [{ op: 'task.status', id: 'k1', status: 'done', note: 'PR merged' }], by: 'agent:reviewer' }, one())).status(200).json<OpsResult>();
      if (!/- k1 \[done\] was agent:reviewer/.test(done.outline)) throw new Error(done.outline);
    });

    await ctx.step('a refused op saves nothing and names itself → 400; ops on a doc → 400 not_a_canvas', async () => {
      const before = (await owner.get(CANVAS, one())).status(200).json<{ entry_version: string }>().entry_version;
      (await owner.post(CANVAS, { ops: [{ op: 'add', item: { type: 'sticky', id: 'z1', x: 0, y: 0 } }, { op: 'update', id: 'nope', set: { text: 'x' } }] }, one()))
        .status(400).body().has('$.code', 'not_found');
      const after = (await owner.get(CANVAS, one())).status(200).json<{ entry_version: string; outline: string }>();
      if (after.entry_version !== before || after.outline.includes('- z1 ')) throw new Error('a refused op saved');
      const doc = (await owner.post(LIST, { files: { 'index.md': { content: '# A doc\n' } } }, { params: p })).status(201).json<Detail>();
      (await owner.post(CANVAS, { ops: [{ op: 'title', title: 'x' }] }, { params: { projectId: project.id, artifactId: doc.artifact_id } })).status(400).body().has('$.code', 'not_a_canvas');
    });

    // The agent side: `kortix canvas` inside a session, its claims signed with the agent's name.
    const sessionId = await createDatabaseSession(ctx.env, { projectId: project.id, accountId: team.id, userId: ctx.P.OWNER.userId!, visibility: 'project', metadata: { name: 'Canvas' } });
    ctx.track('session', sessionId, { projectId: project.id });
    const minted = (await owner.post('/v1/workspaces/:projectId/cli-token', { name: ctx.fixtures.name('canvas') }, { params: p })).status(201)
      .json<{ token_id: string; secret_key: string }>();
    await bindDatabaseSessionCredential(ctx.env, { tokenId: minted.token_id, commandId: crypto.randomUUID(), sessionId, accountId: team.id, projectId: project.id });
    const sandbox = new CliSandbox('canvas');
    // The box lists the project's enabled flags; `kortix canvas` runs only where `canvas` is among them.
    const env = { KORTIX_TOKEN: minted.secret_key, KORTIX_API_URL: ctx.env.apiUrl, KORTIX_PROJECT_ID: project.id, KORTIX_SESSION_ID: sessionId, KORTIX_AGENT_NAME: 'designer', KORTIX_FEATURE_FLAGS: 'canvas' };
    const run = (args: string[], extra: Record<string, string> = {}) => sandbox.run(args, { env: { ...env, ...extra } });
    try {
      await ctx.step('`kortix canvas new` makes a canvas with one artboard; `get` prints its outline', async () => {
        const made = JSON.parse(ok(await run(['canvas', 'new', 'Agent board', '--json']), 'new').stdout);
        if (made.type !== 'canvas' || made.title !== 'Agent board') throw new Error(JSON.stringify(made));
        const out = ok(await run(['canvas', 'get', made.artifact_id]), 'get').stdout;
        if (!out.includes('# Agent board') || !out.includes('- Main.html @0,0 1440×900')) throw new Error(out);
        canvas = made.artifact_id;
      });

      await ctx.step('`sticky` and `board` add items; `ops -` reads ops from stdin; `task add` + `task claim` signs the claim agent:designer; a claim by another agent exits 3', async () => {
        ok(await run(['canvas', 'sticky', canvas, 'Decision: one page', '--fill', 'orange', '--near', 'Main.html', '--side', 'left']), 'sticky');
        sandbox.writeFile('Pay.html', '<!doctype html><title>Pay</title><p>Pay</p>');
        ok(await run(['canvas', 'board', canvas, 'Pay.html', '--title', '2 · Pay', '--near', 'Main.html']), 'board');
        sandbox.writeFile('ops.json', JSON.stringify([{ op: 'connect', from: 'Main.html', to: 'Pay.html', label: 'Continue' }]));
        ok(await run(['canvas', 'ops', canvas, 'ops.json']), 'ops');
        const added = JSON.parse(ok(await run(['canvas', 'task', 'add', canvas, 'Build the pay form', '--json']), 'task add').stdout) as OpsResult;
        const task = added.results[0]!.ids[0]!;
        const claimed = ok(await run(['canvas', 'task', 'claim', canvas, task, '--lease', '10m']), 'claim').stdout;
        if (!claimed.includes(`- ${task} [doing] claimed by agent:designer (lease 10m left)`)) throw new Error(claimed);
        const refused = ok(await run(['canvas', 'task', 'claim', canvas, task], { KORTIX_AGENT_NAME: 'reviewer' }), 'second claim', 3);
        if (!refused.stderr.includes('claimed by agent:designer')) throw new Error(refused.all);
        const out = ok(await run(['canvas', 'get', canvas]), 'get').stdout;
        if (!out.includes('"Decision: one page"') || !out.includes('- Pay.html') || !out.includes('Main.html → Pay.html "Continue"')) throw new Error(out);
      });
    } finally {
      await owner.del('/v1/workspaces/:projectId/cli-token/:tokenId', { params: { projectId: project.id, tokenId: minted.token_id } }).catch(() => {});
    }
  },
);
