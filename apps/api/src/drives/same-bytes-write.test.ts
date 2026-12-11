// A conditional save whose base a mounted box re-committed with the same
// bytes lands; any real change since the base still refuses (409).

import { beforeEach, expect, test } from 'bun:test';
import { DriveStorageError } from './volumes';
import { baseOnLive, writeOnBase, type SameBytesStore } from './same-bytes-write';
import { STALE_CHECK_LIMIT } from './stale-conflict';

const P = '/Artifacts/deck/index.html';
const enc = (s: string) => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;
type Commit = { id: string; kind: string; version: string; text: string };

let head: Commit[];
let puts: string[];
/** Runs before each write is checked: a commit landing between the scan and the write. */
let beforeWrite: ((n: number) => void) | null;
let failing: 'commits' | 'stat' | null;
/** The live file ahead of head (a box's write not committed yet): its version and text. */
let ahead: { version: string; text: string } | null;

const store: SameBytesStore = {
  commits: async () => {
    if (failing === 'commits') throw new DriveStorageError(503, 'Drive storage is unavailable', 'drive_storage_unavailable');
    return head.map(({ id, kind }) => ({ id, kind }));
  },
  stat: async (_path, at) => {
    if (failing === 'stat') throw new DriveStorageError(503, 'Drive storage is unavailable', 'drive_storage_unavailable');
    const c = head.find((x) => x.id === at);
    return c ? { version: c.version, size: c.text.length } : null;
  },
  read: async (_path, at) => enc(head.find((x) => x.id === at)!.text),
  live: async () => (ahead ? { version: ahead.version, bytes: enc(ahead.text) } : head[0] ? { version: head[0].version, bytes: enc(head[0].text) } : null),
  write: async (_path, bytes, ifMatch) => {
    puts.push(ifMatch);
    beforeWrite?.(puts.length);
    if (ifMatch !== (ahead?.version ?? head[0]!.version)) throw new DriveStorageError(409, 'changed', 'file_changed');
    ahead = null;
    const version = `W${puts.length}`;
    head.unshift({ id: `vc_${version}`, kind: 'api', version, text: new TextDecoder().decode(bytes) });
    return { version };
  },
};

/** A mounted box commits the head's bytes again as its own write; the merge gives them version `v`. */
const recommit = (v: string) => head.unshift({ id: `vc_M${v}`, kind: 'merge', version: v, text: head[0]!.text });

beforeEach(() => {
  puts = [];
  beforeWrite = null;
  failing = null;
  ahead = null;
  head = [{ id: 'vc_A1', kind: 'api', version: 'A1', text: 'deck v1' }];
  recommit('S1');
});

test('a save on a version a mounted box re-committed with the same bytes lands', async () => {
  const written = await writeOnBase(store, P, enc('deck v2'), 'A1');
  expect(puts).toEqual(['A1', 'S1']);
  expect(head[0]!.text).toBe('deck v2');
  expect(written.version).toBe('W2');
});

test('a real change since the base refuses after one write', async () => {
  head.unshift({ id: 'vc_A2', kind: 'api', version: 'A2', text: 'deck by the agent' });
  await expect(writeOnBase(store, P, enc('deck v2'), 'A1')).rejects.toMatchObject({ status: 409, code: 'file_changed' });
  expect(puts).toEqual(['A1']);
  expect(head[0]!.text).toBe('deck by the agent');
});

test('a base no recent head commit carries refuses', async () => {
  await expect(writeOnBase(store, P, enc('deck v2'), 'unknown')).rejects.toMatchObject({ code: 'file_changed' });
  expect(head[0]!.text).toBe('deck v1');
});

test('a save on the current version writes once', async () => {
  await writeOnBase(store, P, enc('deck v2'), 'S1');
  expect(puts).toEqual(['S1']);
});

test('a real change that lands between the scan and the second write refuses', async () => {
  beforeWrite = (n) => { if (n === 2) head.unshift({ id: 'vc_A2', kind: 'api', version: 'A2', text: 'deck by the agent' }); };
  await expect(writeOnBase(store, P, enc('deck v2'), 'A1')).rejects.toMatchObject({ status: 409, code: 'file_changed' });
  expect(puts).toEqual(['A1', 'S1']);
  expect(head[0]!.text).toBe('deck by the agent');
});

test('a second same-bytes re-commit between the scan and the write: the third write lands', async () => {
  beforeWrite = (n) => { if (n === 2) recommit('S2'); };
  await writeOnBase(store, P, enc('deck v2'), 'A1');
  expect(puts).toEqual(['A1', 'S1', 'S2']);
  expect(head[0]!.text).toBe('deck v2');
});

test('a box that re-commits the same bytes before every write: the save still lands', async () => {
  // Seen live: each API write starts ~9 same-bytes re-commits, 2 s apart, from a mounted session.
  beforeWrite = (n) => { if (n >= 2 && n <= 4) recommit(`S${n}`); };
  await writeOnBase(store, P, enc('deck v2'), 'A1');
  expect(puts).toEqual(['A1', 'S1', 'S2', 'S3', 'S4']);
  expect(head[0]!.text).toBe('deck v2');
});

test('the live file re-written with the same bytes before head shows it: the save lands', async () => {
  ahead = { version: 'L1', text: 'deck v1' };
  await writeOnBase(store, P, enc('deck v2'), 'S1');
  expect(puts).toEqual(['S1', 'L1']);
  expect(head[0]!.text).toBe('deck v2');
});

test('the live file changed before head shows it: the 409 stands', async () => {
  ahead = { version: 'L1', text: 'deck by the agent' };
  await expect(writeOnBase(store, P, enc('deck v2'), 'S1')).rejects.toMatchObject({ code: 'file_changed' });
  expect(puts).toEqual(['S1']);
});

test('a real change during the re-commits still refuses', async () => {
  beforeWrite = (n) => {
    if (n === 2) recommit('S2');
    if (n === 3) head.unshift({ id: 'vc_A2', kind: 'api', version: 'A2', text: 'deck by the agent' });
  };
  await expect(writeOnBase(store, P, enc('deck v2'), 'A1')).rejects.toMatchObject({ status: 409, code: 'file_changed' });
  expect(puts).toEqual(['A1', 'S1', 'S2']);
  expect(head[0]!.text).toBe('deck by the agent');
});

for (const step of ['commits', 'stat'] as const) {
  test(`a storage failure while listing ${step} keeps the 409, not a 5xx`, async () => {
    failing = step;
    await expect(writeOnBase(store, P, enc('deck v2'), 'A1')).rejects.toMatchObject({ status: 409, code: 'file_changed' });
    expect(puts).toEqual(['A1']);
  });
}

test('a file larger than the check limit is not compared: the 409 stands', async () => {
  const big = 'x'.repeat(STALE_CHECK_LIMIT + 1);
  head = [{ id: 'vc_A1', kind: 'api', version: 'A1', text: big }];
  recommit('S1');
  await expect(writeOnBase(store, P, enc('deck v2'), 'A1')).rejects.toMatchObject({ code: 'file_changed' });
  expect(puts).toEqual(['A1']);
});

// The live file's version, as the download's ETag names it (quoted). A shared
// volume commits only every few minutes, so the live file can be ahead of head.
let live: string | null;
const liveVersion = async () => live;

test('baseOnLive: a quoted If-Match on the live version answers it bare', async () => {
  live = '"S1"';
  expect(await baseOnLive(liveVersion, store, P, '"S1"')).toBe('S1');
});

test('baseOnLive: a same-bytes re-commit at head that is also live answers the live version', async () => {
  live = '"S1"';
  expect(await baseOnLive(liveVersion, store, P, '"A1"')).toBe('S1');
});

test('baseOnLive: head re-committed the same bytes but the live file is at another version: null', async () => {
  live = '"S1"';
  let reads = 0;
  const moving = async () => (++reads === 1 ? live : '"L9"');
  expect(await baseOnLive(moving, store, P, '"A1"')).toBeNull();
});

test('baseOnLive: no live file: null', async () => {
  live = null;
  expect(await baseOnLive(liveVersion, store, P, '"A1"')).toBeNull();
});
