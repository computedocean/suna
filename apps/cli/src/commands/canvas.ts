// `kortix canvas`: read and change a canvas artifact (canvas.json with HTML
// artboards) with ops, and claim tasks on it. The ops apply server-side to the
// newest version (`POST …/artifacts/:id/canvas`), so a change never overwrites
// what a person did meanwhile. The API is the contract; this file maps flags to it.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { ApiError, applyCanvasOps, createArtifact, getArtifact, getCanvas, listArtifacts, saveArtifact, type CanvasOp } from '@kortix/sdk';
import { withKortixScope } from '../api/sdk.ts';
import { splitHelp } from '../command-argv.ts';
import { emitJson, fail, resolveProjectContext, surfaceApiError, takeFlagBool, takeFlagValue } from '../command-helpers.ts';
import { C, help, status } from '../style.ts';

const HELP = help`Usage: kortix canvas <subcommand> <canvas> [options]

A canvas is an artifact of type canvas: canvas.json plus one .html file per
artboard, an infinite canvas people work on in Kortix. <canvas> is its
artifact id (or the start of it). Every change here is applied to the newest
version, so it never overwrites what someone did meanwhile.

Read:
  get <canvas>                 The outline: one line per board, note, task and
                               arrow with its id, place (@x,y w×h) and words.
                               --json (canvas.json), --page <id>
  task ls <canvas>             Tasks with status, owner and lease. --open (not done)

Create:
  new "<title>"                A new canvas with one blank artboard. Prints its id.
                               --board <file.html> starts it from that page.

Change (each prints the new outline; --json for the raw result):
  ops <canvas> [<file>|-]      Apply ops from a JSON file or stdin: an array, or
                               {"ops": [...]}. All or none. Ops:
                                 {"op":"add","item":{"type":"sticky","text":"…","fill":"yellow","near":{"of":"Main.html","side":"below"}}}
                                 {"op":"add","item":{"type":"board","file":"Pricing.html","title":"Pricing","html":"<!doctype html>…","w":1440,"h":900}}
                                 {"op":"update","id":"n3","set":{"text":"…","fill":"green"}}   (boards: "html" rewrites the page)
                                 {"op":"move","ids":["n3"],"dx":200}  or "x","y" for the group's top-left
                                 {"op":"remove","ids":["n3"]}   (its arrows go with it)
                                 {"op":"arrange","ids":[…],"layout":"row|column|grid","gap":80,"cols":3}
                                 {"op":"align","ids":[…],"edge":"left|right|top|bottom|center|middle"}
                                 {"op":"order","ids":[…],"to":"front|back"}
                                 {"op":"connect","from":"n1","to":"Main.html","label":"opens"}
                                 {"op":"title","title":"…"}, {"op":"page.add","name":"Flows"}, page.rename, page.remove
                                 {"op":"task.claim","id":"t1","lease_s":900}, task.renew, task.release,
                                 {"op":"task.status","id":"t1","status":"done","note":"PR #12"}
                               Item types: board, sticky, text, title1, rect, oval, diamond,
                               section, arrow, line, pen, image, task. Without x, y or near
                               an item goes right of what the page holds.
                               --base-version <v> refuses (exit 3) when the canvas moved
                               after <v> (entry_version from \`get --json\`).
  board <canvas> <file.html>   Add that page as an artboard (or replace its HTML when the
                               canvas has it). --title, --x --y --w --h (default 1440×900),
                               --near <id> [--side right|below|left|above], --interactive, --page <id>
  image <canvas> <file>        Upload a picture (.png, .jpg, .gif, .webp, .svg) into the
                               canvas's media/ folder and place it, sized to its proportions.
                               --w <px> (default 480), --alt "<words>", --near <id> [--side],
                               --x --y, --page <id>. A board's HTML can show the same file
                               by its path (media/<name>).
  sticky <canvas> "<text>"     Add a sticky. --fill yellow|orange|red|pink|purple|blue|teal|green|gray,
                               --near <id> [--side], --x --y --w, --page <id>
  connect <canvas> <from> <to> Draw an arrow between two items. --label "<words>"
  move <canvas> <id>… --dx N --dy N    Move items (a section carries what lies on it).
  rm <canvas> <id>…            Remove items.

Tasks (people and agents coordinate work on the canvas):
  task add <canvas> "<title>"  --details "<text>", --due <date>, --owner <person> (assign it;
                               no lease), --near <id>, --link <url>
  task claim <canvas> <task>   Take it for a lease (--lease 15m; s, m or h). Exit 3 when
                               someone else holds it. Renew before it runs out.
  task renew <canvas> <task>   Extend your lease. --lease
  task done|block|todo <canvas> <task>   Set its status. --note "<what happened>"
  task release <canvas> <task> Give it back.

Options: --by <who> names who makes the change (default in a session: agent:<agent>;
else your name). --json prints the API result. --project <id>.
Exit codes: 0 done, 1 error, 2 usage, 3 conflict (claimed by someone else, a newer version).`;

const SIDES = ['right', 'below', 'left', 'above'];

function num(v: string | undefined, flag: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${flag} must be a number`);
  return n;
}

/** `15m`, `90s`, `2h` or seconds as a number. */
export function leaseSeconds(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h)?$/i.exec(v.trim());
  if (!m) throw new Error('--lease must be a duration like 90s, 15m or 2h');
  const n = Number(m[1]);
  const unit = (m[2] ?? 's').toLowerCase();
  return Math.round(unit === 'h' ? n * 3600 : unit === 'm' ? n * 60 : n);
}

/** Ops from a file or stdin: an array, or {"ops": [...]}. */
export function parseOps(text: string): CanvasOp[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`ops are not JSON: ${(err as Error).message}`);
  }
  const ops = Array.isArray(raw) ? raw : (raw as { ops?: unknown })?.ops;
  if (!Array.isArray(ops) || ops.length === 0) throw new Error('give a JSON array of ops, or {"ops": [...]}');
  for (const [i, op] of ops.entries()) {
    if (!op || typeof op !== 'object' || typeof (op as { op?: unknown }).op !== 'string') throw new Error(`ops[${i}] needs an "op" name`);
  }
  return ops as CanvasOp[];
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function defaultBy(): string | undefined {
  const agent = process.env.KORTIX_AGENT_NAME?.trim();
  return agent ? `agent:${agent}` : undefined;
}

const STARTER_BOARD = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Main</title>
<style>
  body { margin: 0; font: 16px/1.5 ui-sans-serif, system-ui, sans-serif; color: #1d1d1b; background: #fff; }
  main { padding: 64px; }
  h1 { font-size: 40px; line-height: 1.15; margin: 0 0 12px; }
  p { color: #6b6b66; margin: 0; }
</style>
</head>
<body>
<main>
  <h1>Main</h1>
  <p>An artboard is any HTML page. Replace this one, or add more beside it.</p>
</main>
</body>
</html>
`;

export async function runCanvas(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;
  const args = [...argv];
  const json = takeFlagBool(args, ['--json']);
  const projectArg = takeFlagValue(args, ['--project', '-p']);
  const hostArg = takeFlagValue(args, ['--host']);
  const by = takeFlagValue(args, ['--by']) ?? defaultBy();
  const flags = {
    page: takeFlagValue(args, ['--page']),
    title: takeFlagValue(args, ['--title']),
    fill: takeFlagValue(args, ['--fill']),
    near: takeFlagValue(args, ['--near']),
    side: takeFlagValue(args, ['--side']),
    label: takeFlagValue(args, ['--label']),
    details: takeFlagValue(args, ['--details']),
    due: takeFlagValue(args, ['--due']),
    link: takeFlagValue(args, ['--link']),
    note: takeFlagValue(args, ['--note']),
    alt: takeFlagValue(args, ['--alt']),
    owner: takeFlagValue(args, ['--owner']),
    lease: takeFlagValue(args, ['--lease']),
    baseVersion: takeFlagValue(args, ['--base-version']),
    board: takeFlagValue(args, ['--board']),
    x: takeFlagValue(args, ['--x']),
    y: takeFlagValue(args, ['--y']),
    w: takeFlagValue(args, ['--w']),
    h: takeFlagValue(args, ['--h']),
    dx: takeFlagValue(args, ['--dx']),
    dy: takeFlagValue(args, ['--dy']),
    interactive: takeFlagBool(args, ['--interactive']),
    open: takeFlagBool(args, ['--open']),
  };
  const unknown = args.find((a) => a.startsWith('--'));
  if (unknown) return fail(`unknown option "${unknown}". Run \`kortix canvas --help\`.`);
  if (flags.side && !SIDES.includes(flags.side)) return fail('--side must be right, below, left or above.');
  let sub = args.shift();
  if (sub === 'task') sub = `task ${args.shift() ?? ''}`;
  if (!sub) return fail('give a subcommand. Run `kortix canvas --help`.');

  const ctx = await resolveProjectContext({ projectArg, hostArg });
  if (!ctx) return 1;
  const pid = ctx.projectId;

  try {
    return await withKortixScope(ctx.auth, async () => {
      const resolve = async (ref: string | undefined): Promise<string | null> => {
        if (!ref) return null;
        if (/^[0-9a-f-]{36}$/i.test(ref)) return ref;
        const hits = (await listArtifacts(pid, { limit: 200, type: 'canvas' })).filter((a) => a.artifact_id.startsWith(ref.toLowerCase()));
        if (hits.length === 1) return hits[0]!.artifact_id;
        process.stderr.write(`${status.err(hits.length ? `"${ref}" matches ${hits.length} canvases; pass more of the id.` : `No canvas "${ref}" you may view.`)}\n`);
        return null;
      };
      const near = () => (flags.near ? { near: { of: flags.near, ...(flags.side ? { side: flags.side } : {}) } } : {});
      const place = () => ({
        ...(flags.x !== undefined ? { x: num(flags.x, '--x') } : {}),
        ...(flags.y !== undefined ? { y: num(flags.y, '--y') } : {}),
        ...(flags.w !== undefined ? { w: num(flags.w, '--w') } : {}),
        ...(flags.h !== undefined ? { h: num(flags.h, '--h') } : {}),
        ...(flags.page ? { page: flags.page } : {}),
      });
      const apply = async (id: string, ops: CanvasOp[]) => {
        const done = await applyCanvasOps(pid, id, { ops, ...(by ? { by } : {}), ...(flags.baseVersion ? { base_version: flags.baseVersion } : {}) });
        if (json) emitJson(done);
        else {
          const made = done.results.flatMap((r) => r.ids);
          process.stdout.write(`${status.ok(`${ops.length} op${ops.length === 1 ? '' : 's'} applied${made.length ? `: ${made.join(', ')}` : ''}`)} ${C.dim}version ${done.entry_version ?? '?'}${C.reset}\n\n${done.outline}`);
        }
        return 0;
      };
      const canvasArg = async () => {
        const id = await resolve(args.shift());
        if (!id) throw new UsageError('give the canvas id. `kortix artifacts ls --type canvas` lists them.');
        return id;
      };

      switch (sub) {
        case 'get': {
          const id = await canvasArg();
          const read = await getCanvas(pid, id, { format: json ? 'both' : 'outline', ...(flags.page ? { page: flags.page } : {}) });
          if (json) emitJson(read);
          else process.stdout.write(`${read.outline ?? ''}\n${C.dim}version ${read.entry_version ?? '?'}${C.reset}\n`);
          return 0;
        }
        case 'new': {
          const title = args.shift() ?? flags.title;
          if (!title) return fail('give the canvas a title: kortix canvas new "Launch plan"');
          const html = flags.board ? await readFile(flags.board, 'utf8') : STARTER_BOARD;
          const file = flags.board ? basename(flags.board) : 'Main.html';
          if (!/\.html$/i.test(file)) return fail('--board takes an .html file');
          const canvas = { v: 1, title, launch: { view: 'canvas' }, pages: [], boards: { [file]: { x: 0, y: 0, w: 1440, h: 900, title: file.replace(/\.html$/i, '') } }, order: [file], notes: {} };
          const created = await createArtifact(pid, { title, files: { 'canvas.json': { content: `${JSON.stringify(canvas, null, 2)}\n` }, [file]: { content: html } } });
          if (json) emitJson(created);
          else process.stdout.write(`${status.ok(`Created canvas "${created.title}"`)} ${C.dim}${created.artifact_id}${C.reset}\n  ${C.dim}app${C.reset}  ${created.web_url}\n`);
          return 0;
        }
        case 'ops': {
          const id = await canvasArg();
          const source = args.shift();
          const text = source && source !== '-' ? await readFile(source, 'utf8') : await readStdin();
          return apply(id, parseOps(text));
        }
        case 'board': {
          const id = await canvasArg();
          const path = args.shift();
          if (!path || !/\.html$/i.test(path)) return fail('give an .html file: kortix canvas board <canvas> Pricing.html');
          const html = await readFile(path, 'utf8');
          const file = basename(path);
          const read = await getCanvas(pid, id, { format: 'json' });
          const boards = (read.canvas?.boards ?? {}) as Record<string, unknown>;
          if (file in boards) {
            const set = { ...place(), ...(flags.title ? { title: flags.title } : {}), ...(flags.interactive ? { is_interactive: true } : {}) };
            return apply(id, [{ op: 'update', id: file, set, html }]);
          }
          return apply(id, [{ op: 'add', item: { type: 'board', file, html, ...place(), ...near(), ...(flags.title ? { title: flags.title } : {}), ...(flags.interactive ? { is_interactive: true } : {}) } }]);
        }
        case 'image': {
          const id = await canvasArg();
          const path = args.shift();
          if (!path || !/\.(png|jpe?g|gif|webp|svg)$/i.test(path)) return fail('give a picture: kortix canvas image <canvas> logo.png');
          const bytes = await readFile(path);
          const name = basename(path).replace(/[^A-Za-z0-9._-]+/g, '-');
          const detail = await getArtifact(pid, id);
          const dir = detail.entry.includes('/') ? detail.entry.slice(0, detail.entry.lastIndexOf('/') + 1) : '';
          const src = `media/${name}`;
          await saveArtifact(pid, id, { files: { [`${dir}${src}`]: { content_base64: Buffer.from(bytes).toString('base64') } } });
          const dims = imageSize(bytes);
          const w = num(flags.w, '--w') ?? 480;
          const h = num(flags.h, '--h') ?? Math.round(dims ? (w * dims.h) / dims.w : (w * 3) / 4);
          return apply(id, [{ op: 'add', item: { type: 'image', src, alt: flags.alt ?? '', ...place(), w, h, ...near() } }]);
        }
        case 'sticky': {
          const id = await canvasArg();
          const text = args.shift();
          if (!text) return fail('give the sticky\'s words: kortix canvas sticky <canvas> "Open question"');
          return apply(id, [{ op: 'add', item: { type: 'sticky', text, ...(flags.fill ? { fill: flags.fill } : {}), ...place(), ...near() } }]);
        }
        case 'connect': {
          const id = await canvasArg();
          const [from, to] = [args.shift(), args.shift()];
          if (!from || !to) return fail('give two item ids: kortix canvas connect <canvas> n1 Main.html');
          return apply(id, [{ op: 'connect', from, to, ...(flags.label ? { label: flags.label } : {}) }]);
        }
        case 'move': {
          const id = await canvasArg();
          if (!args.length) return fail('give the ids to move');
          if (flags.dx === undefined && flags.dy === undefined && flags.x === undefined && flags.y === undefined) return fail('give --dx/--dy, or --x/--y');
          return apply(id, [{ op: 'move', ids: args.splice(0), ...(flags.dx !== undefined ? { dx: num(flags.dx, '--dx') } : {}), ...(flags.dy !== undefined ? { dy: num(flags.dy, '--dy') } : {}), ...(flags.x !== undefined ? { x: num(flags.x, '--x') } : {}), ...(flags.y !== undefined ? { y: num(flags.y, '--y') } : {}) }]);
        }
        case 'rm': {
          const id = await canvasArg();
          if (!args.length) return fail('give the ids to remove');
          return apply(id, [{ op: 'remove', ids: args.splice(0) }]);
        }
        case 'task ls': {
          const id = await canvasArg();
          const read = await getCanvas(pid, id, { format: 'json' });
          const notes = (read.canvas?.notes ?? {}) as Record<string, { kind?: string; status?: string; owner?: string | null; lease_until?: string | null; text?: string; due?: string }>;
          const tasks = Object.entries(notes).filter(([, n]) => n.kind === 'task' && (!flags.open || n.status !== 'done'));
          if (json) { emitJson(tasks.map(([tid, n]) => ({ id: tid, ...n }))); return 0; }
          if (!tasks.length) { process.stdout.write('No tasks.\n'); return 0; }
          for (const [tid, n] of tasks) {
            const live = n.owner && n.lease_until && Date.parse(n.lease_until) > Date.now();
            const who = n.owner ? `${n.owner}${n.lease_until ? live ? ` until ${new Date(n.lease_until).toLocaleTimeString()}` : ' (lease over)' : ''}` : 'unclaimed';
            process.stdout.write(`${tid.padEnd(8)} ${(n.status ?? 'todo').padEnd(8)} ${who.padEnd(36)} ${n.text ?? ''}${n.due ? ` ${C.dim}due ${n.due}${C.reset}` : ''}\n`);
          }
          return 0;
        }
        case 'task add': {
          const id = await canvasArg();
          const text = args.shift();
          if (!text) return fail('give the task\'s title: kortix canvas task add <canvas> "Migrate billing"');
          return apply(id, [{ op: 'add', item: { type: 'task', text, ...(flags.details ? { details: flags.details } : {}), ...(flags.due ? { due: flags.due } : {}), ...(flags.link ? { link: flags.link } : {}), ...(flags.owner ? { owner: flags.owner } : {}), ...(flags.fill ? { fill: flags.fill } : {}), ...place(), ...near() } }]);
        }
        case 'task claim':
        case 'task renew': {
          const id = await canvasArg();
          const task = args.shift();
          if (!task) return fail('give the task id (kortix canvas task ls <canvas>)');
          const lease = leaseSeconds(flags.lease);
          return apply(id, [{ op: sub === 'task claim' ? 'task.claim' : 'task.renew', id: task, ...(lease ? { lease_s: lease } : {}) }]);
        }
        case 'task release': {
          const id = await canvasArg();
          const task = args.shift();
          if (!task) return fail('give the task id');
          return apply(id, [{ op: 'task.release', id: task }]);
        }
        case 'task done':
        case 'task block':
        case 'task todo':
        case 'task doing': {
          const id = await canvasArg();
          const task = args.shift();
          if (!task) return fail('give the task id');
          const statusName = { 'task done': 'done', 'task block': 'blocked', 'task todo': 'todo', 'task doing': 'doing' }[sub];
          return apply(id, [{ op: 'task.status', id: task, status: statusName, ...(flags.note ? { note: flags.note } : {}) }]);
        }
        default:
          return fail(`unknown subcommand "${sub}". Run \`kortix canvas --help\`.`);
      }
    });
  } catch (err) {
    if (err instanceof UsageError) return fail(err.message);
    if (err instanceof ApiError && err.status === 409) {
      if (json) emitJson({ error: err.message, code: err.code, status: 409 });
      else process.stderr.write(`${status.err(err.message)}\n`);
      return 3;
    }
    if (err instanceof Error && !(err instanceof ApiError) && /^(ops|--|give )/.test(err.message)) return fail(err.message);
    return surfaceApiError(err);
  }
}

class UsageError extends Error {}

/** Width and height of a PNG, JPEG or GIF from its header; null for anything else (SVG, WebP: 4:3). */
export function imageSize(b: Uint8Array): { w: number; h: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) return { w: dv.getUint32(16), h: dv.getUint32(20) };
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49) return { w: dv.getUint16(6, true), h: dv.getUint16(8, true) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length; ) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1]!;
      const len = dv.getUint16(i + 2);
      if (marker >= 0xc0 && marker <= 0xc3) return { w: dv.getUint16(i + 7), h: dv.getUint16(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}
