/**
 * A fake Platinum for the config volume's read routes, served at `fetch`:
 * files per version (`GET …/files/content?path&at`), listings
 * (`GET …/files?path&recursive&at`) and the version list (`GET …/commits`,
 * `GET …/commits/:id`). For database integration tests of the
 * compiled config cache: no network, no key, no real sleep.
 *
 * Answers as Platinum does: `404 volume_not_found`, `404 commit_not_found`,
 * `404 path_not_found` (a missing file, a path under a file such as
 * `kortix.yaml/x`, or a listing of a missing folder), `409 not_a_file` (a read
 * of a folder), `409 not_a_directory` (a listing of a file), `400 bad_request`
 * (its path rule: a NUL byte, a path over 4,096 bytes, a name over 255 bytes).
 * A stat of a folder answers its entry, `type: "dir"`.
 * A route or method this fake does not serve answers `501 fake_route_missing`,
 * never a 400: the reader takes a 400 as Platinum's path rule ("no such path"),
 * and a test could pass for that wrong reason.
 * `inject` answers a matching call instead (a fault), at any version or at
 * the one it names; `gate` holds every call, or each call it matches, until
 * the test releases it.
 *
 * A request's `signal` acts as on fetch: a request whose signal aborted is
 * never sent (no call is recorded), and a held call fails when its signal
 * aborts, with the signal's reason. A gate made with `ignoreAbort` holds its
 * calls past an abort: a read that ignores its signal.
 *
 * A listing names every file, in every version, with one modification time
 * ({@link LISTED_MTIME}): as two saves inside one time tick, or a writer that
 * sets the time itself, so a listed time never tells a change. A path in
 * `unsized` is listed with no size. With `pagesListings`, a listing answers as
 * Platinum pages it: every entry, folders included, in path order, `limit`
 * entries a page (1 to 10,000; 1,000 by default; `listPageMax` lowers the cap)
 * after the path `cursor` names. Without it, `listPage` pages the files by
 * the cursor (an offset here): at most that many entries per page.
 * `listings` logs each listing answer: its path, version, whether it was
 * recursive, `limit` and how many entries it named. `emptyFolders` names
 * folders (no leading `/`) that every version holds with nothing in them, as
 * a sandbox's `mkdir` leaves them: a paged listing names each as an entry,
 * and a stat answers it. The version routes' calls are `commits /`.
 *
 * Writes (the block upload of a config save, Platinum's P2.3 contract): `GET
 * /v1/volumes/:id` answers the head (the newest version); `POST …/files/upload`
 * plans files, `removes` and `base_id`; `PUT …/blocks/:sha` stages a block;
 * `POST …/upload/:id/commit` lands a new version on the head; `DELETE
 * …/upload/:id` cancels. The plan answers `409 head_moved` when `base_id` is
 * not the head (nothing staged) and `409 path_not_found` for a remove the head
 * does not hold; it echoes `base_id` and counts `removes`. The commit answers
 * `409 head_moved` (nothing changes, the upload is released) when its
 * `base_id` is no longer the head. `legacy` turns the echo or the count off:
 * a Platinum that predates them. `beforeCommit` runs before a commit lands:
 * another writer acting in between.
 *
 * A commit call repeated on an upload that ended answers what the first call
 * answered: the commit it landed, or `409 head_moved` (Platinum's P2.3
 * contract); an upload it never saw answers `404 upload_not_found`.
 * `failCommit` answers the next commit call with a fault, after landing it
 * or not (an answer lost on the way back). A plan's `mode` is kept: a
 * listing at the new version names it (`modesAt`), a file written without
 * one is 0o644 when its old copy had a mode, and the other files keep
 * theirs. `noopWhenUnchanged` answers `noop` (no new version) for a commit
 * that changes no byte. `GET …/diff?from=&to=` answers the changes between
 * two versions (`from` defaults to the version before `to`), each side's
 * type, size and mode, paged as Platinum pages it (`diffPageMax` lowers its
 * 10,000 cap): the files, and with `diffsFolders` the folders as Platinum's
 * gateway lists them (below). `diffs` answers given changes for a version
 * against the version before it instead of the computed ones; `diffAlso`
 * adds changes to every answer, and `pairsRenames` pairs a move into
 * `renamed`. `diffPage` lowers every page further: at most that many
 * changes per page (null: no further bound). Its calls are `diff /`.
 *
 * Platinum's diff (`hosts/host-agent/internal/volgw/diff.go` in the Platinum
 * repository) walks the two versions' indexes, which hold every entry, a
 * folder too. A new folder is `added` with `type: 'dir'` next to every entry
 * under it; a removed folder is `deleted` with `type: 'dir'` next to every
 * entry under it; a folder in both versions is listed (`modified`, `dir`)
 * only when its own mode, owner or attributes changed, never because a child
 * changed; a file that became a folder is `modified` with the new side's
 * type (`dir`), and the reverse `modified` with `file`; a move is `renamed`
 * with `old_path`. The fake's folders come from its file paths, so a folder
 * here has no mode of its own: `diffs` gives such a change, and a move needs
 * `pairsRenames` or `diffs`.
 *
 * Production shapes: `dropAttribution` makes the version answers name no
 * `on_behalf_of` and no message (production Platinum stores neither yet);
 * `dropParentIds` makes them name no `parent_id` (a Platinum that predates
 * it: the reader asks the version list for the one before);
 * `listsNoMode` makes listings name no mode (a host whose gateway sends none)
 * while `GET …/files/stat` still names it, as `0o100000 | bits` (0o644 when
 * the version names none). `mergePending` answers every plan that names
 * `base_id` with `409 head_moved` and `merge_pending: true` (Platinum #4027:
 * a merge job is about to move the head). `holdCommitAnswer` lands the next
 * commit and holds its answer until the test releases it: a save that landed
 * and has not run its after-save steps yet.
 *
 * Served over HTTP (`fake-platinum-server.ts`, the local flow profile): with
 * `opensByName`, `PUT /v1/volumes/kc-<…>` opens a config volume by name and
 * creates it on first use, with one empty creation version (no parent), as
 * `ensureConfigVolume` asks Platinum. `DELETE /v1/volumes/<id>` deletes a
 * volume and its name, so the next open of that name makes a new volume (204;
 * a missing volume: 204 with `missing_ok`, else 404). `respond` answers one
 * request, or null for a call that is not about a config volume it holds.
 */
import { config } from '../../config';

const PT = 'https://api.platinum.test';

/** The modification time a listing names for every file. */
export const LISTED_MTIME = Date.UTC(2026, 0, 1);

/** One change of a diff answer, as Platinum names it (paths with a leading `/`). */
export interface DiffChange {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string;
  old_path: string | null;
  type: 'file' | 'dir' | 'symlink' | 'other';
  before: { type: string; size: number; mode: number; mtime: number } | null;
  after: { type: string; size: number; mode: number; mtime: number } | null;
}

export interface FakePlatinum {
  /** Volume id → version id → path (no leading `/`) → content. */
  volumes: Map<string, Map<string, Map<string, string | Uint8Array>>>;
  /** Volume id → the history setting `PATCH /v1/volumes/<id>` set (`retention`); absent is storage's default. */
  retentions: Map<string, unknown>;
  /** Every call, as `<route> <path>` (`content /kortix.yaml`, `list /`). */
  calls: string[];
  /** Every call with the version it named (`at`; a diff's `to`), in call order; a diff call also names its `from` and the `limit` it asked (null when absent). */
  reads: Array<{ route: string; path: string; at: string | null; from?: string | null; limit?: number | null }>;
  /** Path (no leading `/`) → permission bits the listing names; a path not here is listed with no mode. */
  modes: Map<string, number>;
  /** Version id → path → permission bits a listing at that version names (on any volume), before `modes`. */
  modesAt: Map<string, Map<string, number>>;
  /** Paths (no leading `/`) a listing names with no size. */
  unsized: Set<string>;
  /** Without `pagesListings`: files per listing page, with a cursor to the next page; null: every file in one page. */
  listPage: number | null;
  /** Changes per diff page, with a cursor to the next page; null: every change in one page. */
  diffPage: number | null;
  /** Version id → the `on_behalf_of` its version answer names (on any volume); a version not here names none. Platinum types `kind` as any string. */
  onBehalfOf: Map<string, { kind: string; id: string; label: string }>;
  /** Every write call, in order: `plan`, `commit`, `cancel`, with the upload and what it named. */
  writes: Array<{ op: 'plan' | 'commit' | 'cancel'; upload: string; base_id?: string; removes?: string[]; files?: string[]; outcome?: string }>;
  /** Version id → the message its version answer names (on any volume). */
  messages: Map<string, string>;
  /** Version id → the changes its diff answers instead of the computed ones, in Platinum's shape (no leading `/` here). */
  diffs: Map<string, FakeDiffChange[]>;
  /** True: the computed diff lists folders as Platinum's does (a new or removed folder, a file that became a folder, or the reverse). */
  diffsFolders: boolean;
  /** A Platinum that predates the P2.3 contract: no `base_id` echo, no `removes` count. */
  legacy: { noBaseEcho: boolean; noRemovesCount: boolean };
  /** Runs before a commit lands (after its base check passes the plan): another writer acting in between. */
  beforeCommit: ((volumeId: string) => void) | null;
  /** Land a version on `volumeId`'s head as another writer would: the head's files with `files` written and `removes` gone, `modes` set. Answers its id. */
  land(volumeId: string, files: Record<string, string>, removes?: string[], modes?: Record<string, number>): string;
  /** Answer the next commit call with `status` and `code`; `land: true` lands it first (the answer is lost), then runs `after`. */
  failCommit(status: number, code: string, opts?: { land?: boolean; after?: (volumeId: string) => void }): void;
  /** True: a commit that changes no byte answers `noop` with the head, and no version is made. */
  noopWhenUnchanged: boolean;
  /** True: version answers name no `on_behalf_of` and no message, as production Platinum. */
  dropAttribution: boolean;
  /** True: version answers name no `parent_id`. */
  dropParentIds: boolean;
  /** True: listings name no mode; the stat route still does. */
  listsNoMode: boolean;
  /** True: a plan that names `base_id` answers `409 head_moved` with `merge_pending: true`. */
  mergePending: boolean;
  /** Land the next successful commit, then hold its answer until `release()`; `landed` resolves with its version id. */
  holdCommitAnswer(): { landed: Promise<string>; release: () => void };
  /** When true, every call takes one macrotask, so calls made at once overlap. */
  slow: boolean;
  /** True: `PUT /v1/volumes/kc-<…>` opens a config volume by name, created with one empty version on first use. */
  opensByName: boolean;
  /** Changes every diff answer names besides the ones it computes: a folder change, which this fake never computes. */
  diffAlso: DiffChange[];
  /** True: a diff pairs a removed and an added file of the same bytes into one `renamed` change, as Platinum pairs a move. */
  pairsRenames: boolean;
  /** The most changes one diff page holds (Platinum's cap: 10,000). */
  diffPageMax: number;
  /** True: listings answer as Platinum pages them (folders included, path order, `limit` and `cursor`). */
  pagesListings: boolean;
  /** The most entries one paged listing page holds (Platinum's cap: 10,000). */
  listPageMax: number;
  /** Every listing answer, in order: the path and version it named, whether it was recursive, the `limit` it asked, and how many entries it answered. */
  listings: Array<{ path: string; at: string | null; recursive: boolean; limit: number | null; entries: number }>;
  /** Empty folders every version holds (no leading `/`), named by paged listings and by stats. */
  emptyFolders: string[];
  /**
   * True: a Drive's single write (`PUT …/files/content?path&overwrite`, no
   * `at`) lands the body at version `''`, the Drive's head; `overwrite=false`
   * on a file that is there answers `409 already_exists`. A delete
   * (`DELETE …/files?path`) takes the file, or every file below the folder,
   * off the head (`404 not_found`: none). A move (`POST …/files/move`,
   * `{ src, dst }`) renames the file, or every file below the folder
   * (`404 not_found`: none; `409 already_exists`: `dst` is taken). False (the
   * default): those calls answer `501 fake_route_missing`.
   */
  storesDriveWrites: boolean;
  /** One request as Platinum answers it; null when it is not about a volume this fake holds (or opens by name). */
  respond(request: Request): Promise<Response | null>;
  /** The most calls in flight at once since `resetInFlight()`. */
  readonly maxInFlight: number;
  resetInFlight(): void;
  /** Answer the first call that matches (and names version `at`, and is about `volume`, when given), `times` times, with `status` and `code`. */
  inject(match: RegExp, status: number, code: string, times?: number, opts?: { at?: string; volume?: string }): void;
  /** Drop every injected fault. */
  clearFaults(): void;
  /**
   * Hold every call, or each call `match` matches (`<route> <path>`), until
   * `release()`; `pending()` counts the held ones. `ignoreAbort`: a held call
   * stays held when its signal aborts. `volume`: only the calls about that
   * volume (another test's background work is never held).
   */
  gate(match?: RegExp, opts?: { ignoreAbort?: boolean; volume?: string }): { pending: () => number; release: () => void };
  install(): void;
  uninstall(): void;
}

/** One change of Platinum's `GET …/diff`: `type` is the new side's (the old side's for `deleted`); `old_path` names a `renamed` entry's old path. */
export interface FakeDiffChange {
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  path: string;
  type: 'file' | 'dir' | 'symlink';
  old_path?: string;
}

/**
 * Platinum's version routes over `ids` (oldest first): `GET …/commits?limit&before`
 * lists newest first, older than `before`; `GET …/commits/:id` answers one.
 * Version `i` was made at minute `i` of 2026-01-01; it names no author and no
 * message, as production Platinum, unless `onBehalfOf` names one for it.
 */
function commitsAnswer(
  ids: string[],
  id: string | undefined,
  query: URLSearchParams,
  onBehalfOf: FakePlatinum['onBehalfOf'],
  messages: FakePlatinum['messages'],
  dropAttribution = false,
  dropParentIds = false,
): Response {
  const commit = (i: number) => ({
    id: ids[i]!,
    kind: 'commit',
    author: { kind: 'system', id: null },
    on_behalf_of: dropAttribution ? null : (onBehalfOf.get(ids[i]!) ?? null),
    message: dropAttribution ? null : (messages.get(ids[i]!) ?? null),
    created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    ...(dropParentIds ? {} : { parent_id: i > 0 ? ids[i - 1]! : null }),
  });
  if (id !== undefined) {
    const i = ids.indexOf(id);
    return i < 0 ? Response.json({ error: 'commit_not_found', code: 'commit_not_found' }, { status: 404 }) : Response.json(commit(i));
  }
  const before = query.get('before');
  const end = before ? ids.indexOf(before) : ids.length;
  const limit = Number(query.get('limit') ?? 100);
  const listed = ids.slice(0, Math.max(end, 0)).map((_, i) => commit(i)).reverse().slice(0, limit);
  return Response.json({ commits: listed });
}

export function fakePlatinum(): FakePlatinum {
  const volumes = new Map<string, Map<string, Map<string, string | Uint8Array>>>();
  const calls: string[] = [];
  const reads: FakePlatinum['reads'] = [];
  const modes = new Map<string, number>();
  const modesAt = new Map<string, Map<string, number>>();
  const unsized = new Set<string>();
  const onBehalfOf: FakePlatinum['onBehalfOf'] = new Map();
  const messages: FakePlatinum['messages'] = new Map();
  const diffs: FakePlatinum['diffs'] = new Map();
  const writes: FakePlatinum['writes'] = [];
  const legacy = { noBaseEcho: false, noRemovesCount: false };
  const hooks: { beforeCommit: FakePlatinum['beforeCommit'] } = { beforeCommit: null };
  const blocks = new Map<string, Uint8Array>();
  const uploads = new Map<
    string,
    {
      volumeId: string;
      files: Array<{ path: string; blocks: string[]; mode?: number }>;
      removes: string[];
      said: { on_behalf_of?: { kind: string; id: string; label: string }; message?: string };
    }
  >();
  /** Upload id → the answer a repeated commit call gets (the upload ended). */
  const ended = new Map<string, () => Response>();
  const commitFaults: Array<{ status: number; code: string; land: boolean; after?: (volumeId: string) => void }> = [];
  const knobs = {
    noopWhenUnchanged: false,
    dropAttribution: false,
    dropParentIds: false,
    listsNoMode: false,
    mergePending: false,
    opensByName: false,
    pairsRenames: false,
    pagesListings: false,
    diffsFolders: false,
    storesDriveWrites: false,
  };
  const DIFF_PAGE_MAX = 10_000;
  const LIST_PAGE_MAX = 10_000;
  const counts = { diffPageMax: DIFF_PAGE_MAX, listPageMax: LIST_PAGE_MAX };
  const listings: FakePlatinum['listings'] = [];
  /** Changes every diff answer adds to the ones it computes. */
  const diffAlso: DiffChange[] = [];
  const emptyFolders: string[] = [];
  /** Volume name → the id `opensByName` gave it. */
  const named = new Map<string, string>();
  /** Volume id → its history setting (`retention`, plan task P2.2) as `PATCH /v1/volumes/<id>` set it; absent is storage's default (null). */
  const retentions = new Map<string, unknown>();
  let createdSeq = 0;
  let commitHold: { landed: (id: string) => void; released: Promise<void> } | null = null;
  let versionSeq = 0;
  let uploadSeq = 0;
  /** A new version id in Platinum's form, after every id a test seeds (`vc_000…n`). */
  const newVersionId = () => `vc_9${String(++versionSeq).padStart(25, '0')}`;
  const headOf = (versions: Map<string, Map<string, string | Uint8Array>>) => [...versions.keys()].at(-1)!;
  const sameBytes = (a: string | Uint8Array | undefined, b: string | Uint8Array | undefined) =>
    a !== undefined && b !== undefined && Buffer.compare(Buffer.from(a as Uint8Array), Buffer.from(b as Uint8Array)) === 0;
  /** The folders of a version: every parent folder of its files. */
  const foldersOf = (files: Map<string, unknown>) => new Set([...files.keys()].flatMap((path) => path.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
  const isFolderIn = (files: Map<string, unknown>, path: string) => [...files.keys()].some((p) => p.startsWith(`${path}/`));
  function landOn(volumeId: string, files: Map<string, string | Uint8Array>, removes: string[], modes: Map<string, number | undefined> = new Map()): string {
    const versions = volumes.get(volumeId)!;
    const head = headOf(versions);
    const next = new Map(versions.get(head)!);
    for (const path of removes) next.delete(path);
    for (const [path, body] of files) next.set(path, body);
    const id = newVersionId();
    versions.set(id, next);
    // Modes: the head's carry over; a written file takes the plan's, or Platinum's 0o644 when its old copy named one.
    const before = modesAt.get(head);
    const after = new Map([...(before ?? [])].filter(([path]) => next.has(path)));
    for (const path of files.keys()) {
      const mode = modes.get(path);
      if (mode !== undefined) after.set(path, mode);
      else if (after.has(path)) after.set(path, 0o644);
    }
    if (after.size) modesAt.set(id, after);
    return id;
  }
  let inFlight = 0;
  let maxInFlight = 0;
  const state = { slow: false, listPage: null as number | null, diffPage: null as number | null };
  let faults: Array<{ match: RegExp; status: number; code: string; times: number; at?: string; volume?: string }> = [];
  let held: { match: RegExp | null; queue: Array<() => void>; ignoreAbort: boolean; volume: string | null } | null = null;
  const realFetch = globalThis.fetch;
  const original = { PLATINUM_API_URL: config.PLATINUM_API_URL, PLATINUM_API_KEY: config.PLATINUM_API_KEY };
  const refuse = (status: number, code: string) => Response.json({ error: code, code }, { status });
  const size = (body: string | Uint8Array) => (typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength);
  /** What fetch rejects with when the request's signal aborted. */
  const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException('This operation was aborted', 'AbortError');

  /** Waits in `queue` until the gate releases it; fails as fetch does when `signal` aborts first. */
  function hold(queue: Array<() => void>, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const stop = () => {
        const at = queue.indexOf(go);
        if (at >= 0) queue.splice(at, 1);
        reject(abortReason(signal!));
      };
      const go = () => {
        signal?.removeEventListener('abort', stop);
        resolve();
      };
      queue.push(go);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  async function handle(url: URL, method: string, signal: AbortSignal | undefined, body: unknown): Promise<Response> {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (state.slow) await new Promise((resolve) => setTimeout(resolve, 0));
      return await answer(url, method, signal, body);
    } finally {
      inFlight--;
    }
  }

  /** The block upload of a config save; null for any other call. */
  function upload(volumeId: string, rest: string[], method: string, body: unknown): Response | Promise<Response> | null {
    const versions = volumes.get(volumeId);
    if (!versions) return null;
    const route = rest.join('/');
    const head = headOf(versions);
    const json = (raw: unknown) => JSON.parse(typeof raw === 'string' ? raw : '{}') as Record<string, unknown>;
    if (method === 'GET' && rest.length === 0) return Response.json({ id: volumeId, type: 'block', head_commit_id: head, retention: retentions.get(volumeId) ?? null });
    if (method === 'POST' && route === 'files/upload') {
      const plan = json(body) as { files: Array<{ path: string; blocks: string[] }>; removes?: string[]; base_id?: string; on_behalf_of?: { kind: string; id: string; label: string }; message?: string };
      const id = `up_${++uploadSeq}`;
      const removes = (plan.removes ?? []).map((p) => p.replace(/^\//, ''));
      writes.push({ op: 'plan', upload: id, ...(plan.base_id ? { base_id: plan.base_id } : {}), removes, files: plan.files.map((f) => f.path.replace(/^\//, '')) });
      if (knobs.mergePending && plan.base_id !== undefined) return Response.json({ error: 'head_moved', code: 'head_moved', merge_pending: true }, { status: 409 });
      if (!legacy.noBaseEcho && plan.base_id !== undefined && plan.base_id !== head) return refuse(409, 'head_moved');
      if (!legacy.noRemovesCount && removes.some((p) => !versions.get(head)!.has(p))) return refuse(409, 'path_not_found');
      uploads.set(id, { volumeId, files: plan.files, removes: legacy.noRemovesCount ? [] : removes, said: { on_behalf_of: plan.on_behalf_of, message: plan.message } });
      const missing = [...new Set(plan.files.flatMap((f) => f.blocks))].filter((b) => !blocks.has(b));
      return Response.json({
        upload_id: id,
        missing,
        ...(legacy.noBaseEcho || plan.base_id === undefined ? {} : { base_id: plan.base_id }),
        ...(legacy.noRemovesCount ? {} : { removes: removes.length }),
      });
    }
    const id = rest[2] ?? '';
    if (method === 'PUT' && rest[0] === 'files' && rest[1] === 'upload' && rest[3] === 'blocks') {
      if (!uploads.has(id)) return refuse(404, 'upload_not_found');
      blocks.set(rest[4]!, new Uint8Array(body as Uint8Array));
      return new Response(null, { status: 204 });
    }
    if (method === 'DELETE' && rest[0] === 'files' && rest[1] === 'upload' && rest.length === 3) {
      writes.push({ op: 'cancel', upload: id });
      uploads.delete(id);
      return Response.json({ upload_id: id });
    }
    if (method === 'POST' && rest[0] === 'files' && rest[1] === 'upload' && rest[3] === 'commit') {
      const staged = uploads.get(id);
      const { base_id } = json(body) as { base_id?: string };
      if (!staged) {
        const repeat = ended.get(id);
        writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: repeat ? 'repeat' : 'not_found' });
        return repeat ? repeat() : refuse(404, 'upload_not_found');
      }
      const fault = commitFaults.shift();
      hooks.beforeCommit?.(volumeId);
      if (fault && !fault.land) {
        // Lost before it reached the commit: the upload stays staged.
        writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: `fault_${fault.status}` });
        return refuse(fault.status, fault.code);
      }
      uploads.delete(id);
      if (!legacy.noBaseEcho && base_id !== undefined && base_id !== headOf(versions)) {
        writes.push({ op: 'commit', upload: id, base_id, outcome: 'head_moved' });
        ended.set(id, () => refuse(409, 'head_moved'));
        return refuse(409, 'head_moved');
      }
      const files = new Map(staged.files.map((f) => [f.path.replace(/^\//, ''), new Uint8Array(Buffer.concat(f.blocks.map((b) => blocks.get(b)!)))]));
      const head = headOf(versions);
      const atHead = versions.get(head)!;
      if (knobs.noopWhenUnchanged && staged.removes.length === 0 && [...files].every(([path, bytes]) => sameBytes(atHead.get(path), bytes))) {
        writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: 'noop' });
        const answer = { commit_id: head, outcome: 'noop', head_commit_id: head };
        ended.set(id, () => Response.json(answer));
        return Response.json(answer);
      }
      const landed = landOn(volumeId, files, staged.removes, new Map(staged.files.map((f) => [f.path.replace(/^\//, ''), f.mode])));
      if (staged.said.on_behalf_of) onBehalfOf.set(landed, staged.said.on_behalf_of);
      if (staged.said.message) messages.set(landed, staged.said.message);
      writes.push({ op: 'commit', upload: id, ...(base_id ? { base_id } : {}), outcome: 'fast' });
      const answer = { commit_id: landed, outcome: 'fast', head_commit_id: landed };
      ended.set(id, () => Response.json(answer));
      if (fault) {
        fault.after?.(volumeId);
        return refuse(fault.status, fault.code);
      }
      if (commitHold) {
        const hold = commitHold;
        commitHold = null;
        hold.landed(landed);
        return hold.released.then(() => Response.json(answer));
      }
      return Response.json(answer);
    }
    return null;
  }

  /**
   * `GET …/diff?from=&to=&limit=&cursor=`: the changes from version `from` (by
   * default the version before `to`) to `to`, as Platinum's diff answers them:
   * a path whose bytes or mode differ, each side `{type, size, mode, mtime}`
   * (null where the version lacks the path), sorted by path, `limit` per page
   * (1,000 by default, at most `diffPageMax`) after the path `cursor` names.
   * It computes a folder change only with `diffsFolders` (with no sides), and
   * pairs a removed and an added file of the same bytes into one `renamed`
   * change only when `pairsRenames` is on. `diffs` answers given changes (with
   * no sides) for a version against the version before it; `diffAlso` adds
   * changes to every answer.
   */
  function diff(volumeId: string, query: URLSearchParams): Response {
    const versions = volumes.get(volumeId)!;
    const ids = [...versions.keys()];
    const to = query.get('to') ?? '';
    const at = ids.indexOf(to);
    if (at < 0) return refuse(404, 'commit_not_found');
    const parent = at > 0 ? ids[at - 1]! : null;
    const from = query.get('from') ?? parent;
    if (from === null) return refuse(400, 'bad_request');
    if (!versions.has(from)) return refuse(404, 'commit_not_found');
    const given = from === parent ? diffs.get(to) : undefined;
    const changes = given
      ? given.map((c): DiffChange => ({ status: c.status, path: `/${c.path}`, old_path: c.old_path ? `/${c.old_path}` : null, type: c.type, before: null, after: null }))
      : computedDiff(versions.get(from)!, versions.get(to)!, from, to);
    const all = [...changes, ...diffAlso].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const limit = Math.min(Number(query.get('limit')) || 1_000, counts.diffPageMax, state.diffPage ?? Number.POSITIVE_INFINITY);
    const cursor = query.get('cursor');
    const rest = cursor ? all.filter((c) => c.path > `/${cursor.replace(/^\/+/, '')}`) : all;
    const page = rest.slice(0, limit);
    return Response.json({ from_commit_id: from, to_commit_id: to, changes: page, next_cursor: rest.length > limit ? page.at(-1)!.path : null });
  }

  /** The changes {@link diff} computes from version `from` (files `older`) to `to` (files `newer`), unsorted. */
  function computedDiff(older: Map<string, string | Uint8Array>, newer: Map<string, string | Uint8Array>, from: string, to: string): DiffChange[] {
    const modeOf = (id: string, path: string) => modesAt.get(id)?.get(path) ?? modes.get(path);
    const side = (id: string, files: Map<string, string | Uint8Array>, path: string) => {
      const body = files.get(path);
      return body === undefined ? null : { type: 'file', size: size(body), mode: modeOf(id, path) ?? 0o644, mtime: LISTED_MTIME };
    };
    let changes: DiffChange[] = [...new Set([...older.keys(), ...newer.keys()])]
      .filter((path) => !sameBytes(older.get(path), newer.get(path)) || modeOf(from, path) !== modeOf(to, path))
      // With `diffsFolders`, a file that became a folder (or the reverse) is one change of the folder's path, below.
      .filter((path) => !(knobs.diffsFolders && (older.has(path) ? isFolderIn(newer, path) : isFolderIn(older, path))))
      .map((path): DiffChange => {
        const [before, after] = [side(from, older, path), side(to, newer, path)];
        return { status: !before ? 'added' : !after ? 'deleted' : 'modified', path: `/${path}`, old_path: null, type: 'file', before, after };
      });
    if (knobs.pairsRenames) {
      for (const gone of changes.filter((c) => c.status === 'deleted')) {
        const moved = changes.find((c) => c.status === 'added' && sameBytes(older.get(gone.path.slice(1)), newer.get(c.path.slice(1))));
        if (!moved) continue;
        changes = changes.filter((c) => c !== gone && c !== moved);
        changes.push({ status: 'renamed', path: moved.path, old_path: gone.path, type: 'file', before: gone.before, after: moved.after });
      }
    }
    if (knobs.diffsFolders) {
      const folder = (path: string, status: DiffChange['status'], type: DiffChange['type']): DiffChange => ({ status, path: `/${path}`, old_path: null, type, before: null, after: null });
      const [before, after] = [foldersOf(older), foldersOf(newer)];
      for (const f of after) if (!before.has(f)) changes.push(folder(f, older.has(f) ? 'modified' : 'added', 'dir'));
      for (const f of before) if (!after.has(f)) changes.push(newer.has(f) ? folder(f, 'modified', 'file') : folder(f, 'deleted', 'dir'));
    }
    return changes;
  }

  /** `PUT /v1/volumes/<name>`: the volume of that name, created with one empty version (its creation commit) on first use. */
  function openByName(name: string): Response {
    let id = named.get(name);
    if (!id) {
      id = `vol_cfg${++createdSeq}`;
      named.set(name, id);
      volumes.set(id, new Map([[`vc_8${String(createdSeq).padStart(25, '0')}`, new Map()]]));
    }
    const versions = volumes.get(id)!;
    return Response.json({ id, type: 'block', head_commit_id: headOf(versions), logical_bytes: 0, file_count: 0, last_commit_at: null, retention: retentions.get(id) ?? null });
  }

  /** `PATCH /v1/volumes/<id>`: the volume's history setting (`retention`), which its reads then answer. */
  function patchVolume(id: string, body: unknown): Response {
    const versions = volumes.get(id);
    if (!versions) return refuse(404, 'volume_not_found');
    const { retention = null } = JSON.parse(typeof body === 'string' ? body : '{}') as { retention?: unknown };
    retentions.set(id, retention);
    return Response.json({ id, type: 'block', head_commit_id: headOf(versions), retention });
  }

  /** `DELETE /v1/volumes/<id>`: the volume and its name are gone; the next open of that name makes a new volume. */
  function deleteVolume(id: string, missingOk: boolean): Response {
    retentions.delete(id);
    if (!volumes.delete(id)) return missingOk ? new Response(null, { status: 204 }) : refuse(404, 'volume_not_found');
    for (const [name, held] of named) if (held === id) named.delete(name);
    return new Response(null, { status: 204 });
  }

  /** A Drive's single write ({@link FakePlatinum.storesDriveWrites}): the body lands at `path` of the head `files`. */
  function driveWrite(files: Map<string, string | Uint8Array>, path: string, overwrite: boolean, body: unknown): Response {
    const name = path.replace(/^\/+/, '');
    if (!overwrite && files.has(name)) return refuse(409, 'already_exists');
    const bytes = body instanceof Uint8Array ? new Uint8Array(body) : body instanceof ArrayBuffer ? new Uint8Array(body) : new TextEncoder().encode(typeof body === 'string' ? body : '');
    files.set(name, bytes);
    return Response.json({ path: `/${name}`, size: bytes.byteLength });
  }

  /** A Drive's single delete ({@link FakePlatinum.storesDriveWrites}): the file at `path`, or every file below it, leaves the head `files`. */
  function driveRemove(files: Map<string, string | Uint8Array>, path: string): Response {
    const name = path.replace(/^\/+/, '');
    const gone = [...files.keys()].filter((p) => p === name || p.startsWith(`${name}/`));
    if (gone.length === 0) return refuse(404, 'not_found');
    for (const p of gone) files.delete(p);
    return new Response(null, { status: 204 });
  }

  /** A Drive's move ({@link FakePlatinum.storesDriveWrites}): the file at `src`, or every file below it, takes `dst`'s place in the head `files`. */
  function driveMove(files: Map<string, string | Uint8Array>, body: unknown): Response {
    const { src = '', dst = '' } = JSON.parse(typeof body === 'string' ? body : '{}') as { src?: string; dst?: string };
    const [from, to] = [src.replace(/^\/+/, ''), dst.replace(/^\/+/, '')];
    const moved = [...files.keys()].filter((p) => p === from || p.startsWith(`${from}/`));
    if (moved.length === 0) return refuse(404, 'not_found');
    if ([...files.keys()].some((p) => p === to || p.startsWith(`${to}/`))) return refuse(409, 'already_exists');
    for (const p of moved) {
      files.set(`${to}${p.slice(from.length)}`, files.get(p)!);
      files.delete(p);
    }
    return Response.json({ src, dst });
  }

  async function answer(url: URL, method: string, signal: AbortSignal | undefined, body: unknown): Promise<Response> {
    const [, , , volumeId, ...rest] = url.pathname.split('/').map(decodeURIComponent); // /v1/volumes/<id>/…
    const joined = rest.join('/');
    const route =
      joined === 'files/content' ? 'content' : joined === 'files' ? 'list' : joined === 'files/stat' ? 'stat' : joined === 'diff' ? 'diff' : rest[0] === 'commits' ? 'commits' : 'other';
    const path = url.searchParams.get('path') ?? '/';
    const call = `${route} ${path}`;
    calls.push(call);
    const asked = route === 'diff' ? { from: url.searchParams.get('from'), limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : null } : {};
    reads.push({ route, path, at: url.searchParams.get(route === 'diff' ? 'to' : 'at'), ...asked });
    if (held && (!held.match || held.match.test(call)) && (held.volume === null || held.volume === volumeId)) await hold(held.queue, held.ignoreAbort ? undefined : signal);
    const fault = faults.find(
      (f) => f.times > 0 && f.match.test(call) && (f.at === undefined || f.at === url.searchParams.get('at')) && (f.volume === undefined || f.volume === volumeId),
    );
    if (fault) {
      fault.times--;
      return refuse(fault.status, fault.code);
    }
    if (knobs.opensByName && method === 'PUT' && rest.length === 0 && volumeId?.startsWith('kc-')) return openByName(volumeId);
    if (method === 'DELETE' && rest.length === 0) return deleteVolume(volumeId ?? '', url.searchParams.get('missing_ok') === 'true');
    if (method === 'PATCH' && rest.length === 0) return patchVolume(volumeId ?? '', body);
    const versions = volumes.get(volumeId ?? '');
    if (!versions) return refuse(404, 'volume_not_found');
    const written = upload(volumeId!, rest, method, body);
    if (written) return await written;
    if (rest[0] === 'commits' && method === 'GET') return commitsAnswer([...versions.keys()], rest[1], url.searchParams, onBehalfOf, messages, knobs.dropAttribution, knobs.dropParentIds);
    if (rest[0] === 'diff' && rest.length === 1 && method === 'GET') return diff(volumeId!, url.searchParams);
    const at = url.searchParams.get('at') ?? '';
    const files = versions.get(at);
    if (!files) return refuse(404, 'commit_not_found');
    if (knobs.storesDriveWrites && method === 'PUT' && route === 'content' && !url.searchParams.has('at')) return driveWrite(files, path, url.searchParams.get('overwrite') !== 'false', body);
    if (knobs.storesDriveWrites && method === 'DELETE' && route === 'list' && !url.searchParams.has('at')) return driveRemove(files, path);
    if (knobs.storesDriveWrites && method === 'POST' && joined === 'files/move') return driveMove(files, body);
    if (method !== 'GET') return refuse(501, 'fake_route_missing');
    if (path.includes('\0') || Buffer.byteLength(path) > 4096 || path.split('/').some((name) => Buffer.byteLength(name) > 255)) return refuse(400, 'bad_request');
    if (route === 'stat') {
      const name = path.replace(/^\//, '');
      const body = files.get(name);
      if (body === undefined) {
        // As Platinum: a folder is an entry of the version's index too.
        const folder = emptyFolders.some((f) => f === name || f.startsWith(`${name}/`)) || [...files.keys()].some((p) => p.startsWith(`${name}/`));
        if (!name || !folder) return refuse(404, 'path_not_found');
        return Response.json({ path: `/${name}`, type: 'dir', size: 0, mtime: LISTED_MTIME, mode: 0o40755, uid: 0, gid: 0, symlink_target: null, version: null, commit_id: at });
      }
      const bits = modesAt.get(at)?.get(name) ?? modes.get(name) ?? 0o644;
      return Response.json({ path: `/${name}`, type: 'file', size: size(body), mtime: LISTED_MTIME, mode: 0o100000 | bits, uid: 0, gid: 0, symlink_target: null, version: null, commit_id: at });
    }
    if (route === 'content') {
      const name = path.replace(/^\//, '');
      const body = files.get(name);
      if (body !== undefined) return new Response(body as BodyInit);
      // Platinum looks the whole path up in the version's file index: a folder is an entry that is not a file; any other path is no entry.
      return [...files.keys()].some((p) => p.startsWith(`${name}/`)) ? refuse(409, 'not_a_file') : refuse(404, 'path_not_found');
    }
    if (route === 'list') {
      const folder = path.replace(/^\/+|\/+$/g, '');
      if (files.has(folder)) return refuse(409, 'not_a_directory');
      const under = folder ? `${folder}/` : '';
      const recursive = url.searchParams.get('recursive') === 'true';
      const inside = [...files].filter(([p]) => p.startsWith(under));
      if (folder && inside.length === 0) return refuse(404, 'path_not_found');
      const entries: Array<{ path: string; type: string; size?: number; mtime: number; mode?: number }> = inside
        .filter(([p]) => recursive || !p.slice(under.length).includes('/'))
        .map(([p, body]) => {
          const mode = knobs.listsNoMode ? undefined : (modesAt.get(at)?.get(p) ?? modes.get(p));
          return { path: `/${p}`, type: 'file', ...(unsized.has(p) ? {} : { size: size(body) }), mtime: LISTED_MTIME, ...(mode !== undefined ? { mode } : {}) };
        });
      const asked = url.searchParams.get('limit');
      const logged = { path, at, recursive, limit: asked === null ? null : Number(asked) };
      if (!knobs.pagesListings) {
        // A page of `listPage` files from the cursor (an offset here; opaque to the client); every file when it is null.
        const start = Number(url.searchParams.get('cursor') ?? 0);
        const end = state.listPage === null ? entries.length : start + state.listPage;
        const page = entries.slice(start, end);
        listings.push({ ...logged, entries: page.length });
        return Response.json({ entries: page, next_cursor: end < entries.length ? String(end) : null });
      }
      // As Platinum: each folder under the listed one is an entry too, every entry in path order, one page of `limit` after `cursor`.
      const folders = new Set<string>();
      for (const [p] of inside) {
        const segments = p.slice(under.length).split('/').slice(0, -1);
        for (let depth = 1; depth <= (recursive ? segments.length : Math.min(1, segments.length)); depth++) folders.add(`/${under}${segments.slice(0, depth).join('/')}`);
      }
      for (const empty of emptyFolders.filter((f) => f.startsWith(under))) {
        const segments = empty.slice(under.length).split('/');
        for (let depth = 1; depth <= (recursive ? segments.length : 1); depth++) folders.add(`/${under}${segments.slice(0, depth).join('/')}`);
      }
      const byPath = (a: { path: string }, b: { path: string }) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));
      const all = [...entries, ...[...folders].map((folderPath) => ({ path: folderPath, type: 'dir', size: 0, mtime: LISTED_MTIME }))].sort(byPath);
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 1_000, 1), counts.listPageMax);
      const cursor = url.searchParams.get('cursor');
      const rest = cursor ? all.filter((e) => byPath(e, { path: cursor }) > 0) : all;
      const page = rest.slice(0, limit);
      listings.push({ ...logged, entries: page.length });
      return Response.json({ entries: page, next_cursor: rest.length > limit ? page.at(-1)!.path : null });
    }
    return refuse(501, 'fake_route_missing');
  }

  return {
    volumes,
    retentions,
    calls,
    reads,
    modes,
    modesAt,
    unsized,
    onBehalfOf,
    messages,
    diffs,
    writes,
    legacy,
    get beforeCommit() {
      return hooks.beforeCommit;
    },
    set beforeCommit(hook) {
      hooks.beforeCommit = hook;
    },
    land(volumeId, files, removes = [], modes = {}) {
      return landOn(volumeId, new Map(Object.entries(files)), removes, new Map(Object.entries(modes)));
    },
    failCommit(status, code, opts = {}) {
      commitFaults.push({ status, code, land: opts.land === true, ...(opts.after ? { after: opts.after } : {}) });
    },
    get noopWhenUnchanged() {
      return knobs.noopWhenUnchanged;
    },
    set noopWhenUnchanged(value: boolean) {
      knobs.noopWhenUnchanged = value;
    },
    get dropAttribution() {
      return knobs.dropAttribution;
    },
    set dropAttribution(value: boolean) {
      knobs.dropAttribution = value;
    },
    get dropParentIds() {
      return knobs.dropParentIds;
    },
    set dropParentIds(value: boolean) {
      knobs.dropParentIds = value;
    },
    get listsNoMode() {
      return knobs.listsNoMode;
    },
    set listsNoMode(value: boolean) {
      knobs.listsNoMode = value;
    },
    get mergePending() {
      return knobs.mergePending;
    },
    set mergePending(value: boolean) {
      knobs.mergePending = value;
    },
    get diffsFolders() {
      return knobs.diffsFolders;
    },
    set diffsFolders(value: boolean) {
      knobs.diffsFolders = value;
    },
    holdCommitAnswer() {
      let landed!: (id: string) => void;
      let release!: () => void;
      const landedP = new Promise<string>((resolve) => (landed = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      commitHold = { landed, released };
      return { landed: landedP, release };
    },
    get slow() {
      return state.slow;
    },
    get opensByName() {
      return knobs.opensByName;
    },
    set opensByName(value: boolean) {
      knobs.opensByName = value;
    },
    diffAlso,
    emptyFolders,
    get pairsRenames() {
      return knobs.pairsRenames;
    },
    set pairsRenames(value: boolean) {
      knobs.pairsRenames = value;
    },
    get diffPageMax() {
      return counts.diffPageMax;
    },
    set diffPageMax(value: number) {
      counts.diffPageMax = value;
    },
    get pagesListings() {
      return knobs.pagesListings;
    },
    get listPageMax() {
      return counts.listPageMax;
    },
    set listPageMax(value: number) {
      counts.listPageMax = value;
    },
    set pagesListings(value: boolean) {
      knobs.pagesListings = value;
    },
    get storesDriveWrites() {
      return knobs.storesDriveWrites;
    },
    set storesDriveWrites(value: boolean) {
      knobs.storesDriveWrites = value;
    },
    listings,
    async respond(request) {
      const url = new URL(request.url);
      const [, v1, segment, volumeId = '', ...rest] = url.pathname.split('/').map(decodeURIComponent);
      if (v1 !== 'v1' || segment !== 'volumes') return null;
      const method = request.method.toUpperCase();
      const opens = knobs.opensByName && method === 'PUT' && rest.length === 0 && volumeId.startsWith('kc-');
      if (!opens && !volumes.has(volumeId)) return null;
      const isBlock = method === 'PUT' && rest[0] === 'files' && rest[1] === 'upload' && rest[3] === 'blocks';
      const body = method === 'GET' || method === 'HEAD' ? undefined : isBlock ? new Uint8Array(await request.arrayBuffer()) : await request.text();
      return handle(url, method, undefined, body);
    },
    set slow(value: boolean) {
      state.slow = value;
    },
    get listPage() {
      return state.listPage;
    },
    set listPage(value: number | null) {
      state.listPage = value;
    },
    get diffPage() {
      return state.diffPage;
    },
    set diffPage(value: number | null) {
      state.diffPage = value;
    },
    get maxInFlight() {
      return maxInFlight;
    },
    resetInFlight() {
      maxInFlight = inFlight;
    },
    inject(match, status, code, times = 1, opts = {}) {
      faults.push({ match, status, code, times, ...(opts.at !== undefined ? { at: opts.at } : {}), ...(opts.volume !== undefined ? { volume: opts.volume } : {}) });
    },
    clearFaults() {
      faults = [];
    },
    gate(match, opts) {
      const gate = { match: match ?? null, queue: [] as Array<() => void>, ignoreAbort: opts?.ignoreAbort === true, volume: opts?.volume ?? null };
      held = gate;
      return {
        pending: () => gate.queue.length,
        release: () => {
          if (held === gate) held = null;
          for (const go of gate.queue.splice(0)) go();
        },
      };
    },
    install() {
      config.PLATINUM_API_URL = PT;
      config.PLATINUM_API_KEY = 'pt_synthetic_config_compiled';
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.origin !== PT) return realFetch(input, init);
        // As fetch: a request whose signal aborted is never sent.
        if (init?.signal?.aborted) throw abortReason(init.signal);
        return handle(url, (init?.method ?? 'GET').toUpperCase(), init?.signal ?? undefined, init?.body);
      }) as typeof fetch;
    },
    uninstall() {
      globalThis.fetch = realFetch;
      config.PLATINUM_API_URL = original.PLATINUM_API_URL;
      config.PLATINUM_API_KEY = original.PLATINUM_API_KEY;
      faults = [];
      hooks.beforeCommit = null;
      legacy.noBaseEcho = false;
      legacy.noRemovesCount = false;
      commitFaults.length = 0;
      knobs.noopWhenUnchanged = false;
      knobs.dropAttribution = false;
      knobs.dropParentIds = false;
      knobs.listsNoMode = false;
      knobs.mergePending = false;
      knobs.opensByName = false;
      knobs.pairsRenames = false;
      knobs.pagesListings = false;
      knobs.diffsFolders = false;
      knobs.storesDriveWrites = false;
      counts.diffPageMax = DIFF_PAGE_MAX;
      counts.listPageMax = LIST_PAGE_MAX;
      state.listPage = null;
      diffAlso.length = 0;
      emptyFolders.length = 0;
      state.diffPage = null;
      diffs.clear();
      commitHold = null;
    },
  };
}

/**
 * A synthetic workspace whose config volume holds `versions` (version id →
 * path → content) in `fake`; its head is the last version.
 */
export async function workspaceWithVolume(
  fake: FakePlatinum,
  label: string,
  versions: Record<string, Record<string, string | Uint8Array>>,
) {
  const { seedProject } = await import('./integration-fixtures');
  const { insertConfigVolumeRow } = await import('../../projects/config-volume/rows');
  const { findConfigVolume } = await import('../../projects/config-volume');
  const p = await seedProject(label);
  const volumeId = `vol_${label.replace(/[^a-z0-9]/g, '')}`;
  fake.volumes.set(volumeId, new Map(Object.entries(versions).map(([id, files]) => [id, new Map(Object.entries(files))])));
  await insertConfigVolumeRow({ projectId: p.project_id, volumeId, headVersionId: Object.keys(versions).at(-1) ?? null, region: null });
  const cv = (await findConfigVolume(p.project_id))!;
  return { projectId: p.project_id, cv };
}
