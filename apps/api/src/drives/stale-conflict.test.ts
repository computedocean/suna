// A box that slept with an old copy of a file sends it back at its wake, and
// storage's merge keeps it at the path over the newer API save (the save
// becomes the conflict copy). The check puts the newer save back. A real edit
// in the box, a revert the box made, and an older copy keep today's conflict
// copy.

import { expect, test } from 'bun:test';
import { settleStaleConflict, ulidMs, type StaleConflictStore } from './stale-conflict';

const P = '/Artifacts/deck/index.html';
const COPY = '/Artifacts/deck/index (conflict 2026-12-09 1011).html';
const COPY_B = '/Artifacts/deck/index (conflict 2026-12-09 1012).html';
const enc = (s: string) => new TextEncoder().encode(s);

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** A version id the way storage makes one: a ULID whose first 10 characters are its commit's time. */
function ulid(ms: number): string {
  let t = '';
  for (let i = 0, n = ms; i < 10; i++, n = Math.floor(n / 32)) t = CROCKFORD[n % 32] + t;
  return `${t}${'0'.repeat(16)}`;
}

const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
type Put = string | { text: string; mtime: number } | null;

/**
 * A volume's head line, oldest first, one commit a minute: each commit sets
 * some paths. A file's mtime is its commit's time unless the put names one
 * (a merge keeps the mtime the box's file had).
 */
function fakeStore(line: Array<{ kind: string; set: Record<string, Put> }>, versionOf: (ms: number, i: number) => string = ulid) {
  const state: Array<{ id: string; kind: string; files: Map<string, { version: string; text: string; mtime: number }> }> = [];
  let files = new Map<string, { version: string; text: string; mtime: number }>();
  line.forEach((c, i) => {
    const at = T0 + i * 60_000;
    const version = versionOf(at, i);
    files = new Map(files);
    for (const [path, put] of Object.entries(c.set)) {
      if (put === null) files.delete(path);
      else if (typeof put === 'string') files.set(path, { version, text: put, mtime: at });
      else files.set(path, { version, text: put.text, mtime: put.mtime });
    }
    state.push({ id: `vc_${version}`, kind: c.kind, files });
  });
  const writes: Array<{ path: string; text: string; ifMatch: string }> = [];
  const stats: string[] = [];
  const at = (id?: string) => (id ? state.find((s) => s.id === id)! : state[state.length - 1]!).files;
  const store: StaleConflictStore = {
    commits: async () => [...state].reverse().map(({ id, kind }) => ({ id, kind })),
    stat: async (path, id) => {
      if (id) stats.push(id);
      const f = at(id).get(path);
      return f ? { version: f.version, size: enc(f.text).byteLength, mtime: f.mtime } : null;
    },
    read: async (path, id) => enc(at(id).get(path)!.text),
    write: async (path, bytes, ifMatch) => {
      writes.push({ path, text: new TextDecoder().decode(bytes), ifMatch });
    },
  };
  return { store, writes, stats, head: () => at() };
}

const seed = '<section data-slide>1</section>'.repeat(8);
const save1 = '<section data-slide>1</section>'.repeat(10);
const save2 = '<section data-slide>1</section>'.repeat(12);
const SEED_MTIME = T0 - 5_000; // the box's copy keeps the mtime the seed had when it synced

test('a version id carries its commit time', () => {
  expect(ulidMs(ulid(T0))).toBe(T0);
  expect(ulidMs('not-a-ulid')).toBeNull();
});

test('a box that wakes with its unchanged old copy does not keep it over the newer API save', async () => {
  const { store, writes, head } = fakeStore([
    { kind: 'api', set: { [P]: { text: seed, mtime: SEED_MTIME } } }, // created; the box syncs it, then sleeps
    { kind: 'api', set: { [P]: save1 } }, // editor saves while the box sleeps
    { kind: 'api', set: { [P]: save2 } },
    { kind: 'merge', set: { [P]: { text: seed, mtime: SEED_MTIME }, [COPY]: save2 } }, // the wake merge
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('restored');
  // The newest save is current again, written only while the stale version is there.
  expect(writes).toEqual([{ path: P, text: save2, ifMatch: head().get(P)!.version }]);
});

test('a real edit in the box keeps the conflict copy, whichever side the merge kept', async () => {
  const boxEdit = '<section data-slide>box</section>';
  const wonByBox = fakeStore([
    { kind: 'api', set: { [P]: seed } },
    { kind: 'api', set: { [P]: save1 } },
    { kind: 'merge', set: { [P]: boxEdit, [COPY]: save1 } },
  ]);
  expect(await settleStaleConflict(wonByBox.store, COPY, P)).toBe('kept');
  expect(wonByBox.writes).toEqual([]);

  const wonByApi = fakeStore([
    { kind: 'api', set: { [P]: seed } },
    { kind: 'api', set: { [P]: save1 } },
    { kind: 'merge', set: { [COPY]: boxEdit } },
  ]);
  expect(await settleStaleConflict(wonByApi.store, COPY, P)).toBe('kept');
  expect(wonByApi.writes).toEqual([]);
});

test('a revert the box made (an older text, written after the save it replaces) keeps the conflict copy', async () => {
  const merged = T0 + 2 * 60_000 + 30_000; // the box wrote the old text after the API save at T0+1 min
  const { store, writes } = fakeStore([
    { kind: 'api', set: { [P]: { text: seed, mtime: SEED_MTIME } } },
    { kind: 'api', set: { [P]: save1 } },
    { kind: 'merge', set: { [P]: { text: seed, mtime: merged }, [COPY]: save1 } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('kept');
  expect(writes).toEqual([]);
});

test('an older copy is never written back over a newer save: the path held something else right before the merge', async () => {
  const X = '<section data-slide>x</section>';
  const Y = '<section data-slide>y</section>';
  const { store, writes } = fakeStore([
    { kind: 'api', set: { [P]: { text: seed, mtime: SEED_MTIME } } },
    { kind: 'api', set: { [P]: X } },
    { kind: 'api', set: { [P]: Y } },
    { kind: 'merge', set: { [P]: { text: seed, mtime: SEED_MTIME }, [COPY]: X } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('kept');
  expect(writes).toEqual([]);
});

test('of two copies only the one with the text right before the merge is written back', async () => {
  const A = '<section data-slide>a</section>';
  const B = '<section data-slide>b</section>';
  const { store, writes } = fakeStore([
    { kind: 'api', set: { [P]: { text: seed, mtime: SEED_MTIME } } },
    { kind: 'api', set: { [P]: A } },
    { kind: 'api', set: { [P]: B } },
    { kind: 'merge', set: { [P]: { text: seed, mtime: SEED_MTIME }, [COPY]: A, [COPY_B]: B } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('kept');
  expect(await settleStaleConflict(store, COPY_B, P)).toBe('restored');
  expect(writes.map((w) => w.text)).toEqual([B]);
});

test('an old copy beside a text an API write put at the path stays for a person', async () => {
  const { store, writes } = fakeStore([
    { kind: 'api', set: { [P]: seed } },
    { kind: 'api', set: { [P]: save1 } },
    { kind: 'merge', set: { [COPY]: seed } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('kept');
  expect(writes).toEqual([]);
});

test('a copy with the same bytes as the path answers equal: the scanner closes it without reading again', async () => {
  const { store } = fakeStore([
    { kind: 'api', set: { [P]: seed } },
    { kind: 'merge', set: { [COPY]: seed } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('equal');
});

test('history is read newest first and only until the case is decided', async () => {
  const older = Array.from({ length: 50 }, (_, i) => ({ kind: 'api', set: { [`/other/${i}.md`]: `x${i}` } as Record<string, Put> }));
  const { store, stats } = fakeStore([
    ...older,
    { kind: 'api', set: { [P]: { text: seed, mtime: SEED_MTIME } } },
    { kind: 'api', set: { [P]: save1 } },
    { kind: 'merge', set: { [P]: { text: seed, mtime: SEED_MTIME }, [COPY]: save1 } },
  ]);
  expect(await settleStaleConflict(store, COPY, P)).toBe('restored');
  // merge, save1, seed: three commits stat'ed of 53.
  expect(stats.length).toBe(3);
});

test('a version id that is not a ULID carries no time: the copy stays', async () => {
  const { store, writes } = fakeStore(
    [
      { kind: 'api', set: { [P]: { text: seed, mtime: SEED_MTIME } } },
      { kind: 'api', set: { [P]: save1 } },
      { kind: 'merge', set: { [P]: { text: seed, mtime: SEED_MTIME }, [COPY]: save1 } },
    ],
    (_ms, i) => `v${i}`,
  );
  expect(await settleStaleConflict(store, COPY, P)).toBe('kept');
  expect(writes).toEqual([]);
});
