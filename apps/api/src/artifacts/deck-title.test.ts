// A rename writes the deck's <title> on the entry's version it read. A mounted box that
// re-commits the same bytes in between must not refuse it; a real change still leaves the file.

import { beforeEach, expect, test } from 'bun:test';
import { DriveStorageError } from '../drives/volumes';
import type { SameBytesStore } from '../drives/same-bytes-write';
import { rewriteDeckTitle } from './deck-title';

const P = '/Artifacts/deck/index.html';
const page = (t: string) => `<!doctype html><html><head><title>${t}</title></head><body><section class="slide"></section></body></html>`;
const enc = (s: string) => new TextEncoder().encode(s) as Uint8Array<ArrayBuffer>;
type Commit = { id: string; kind: string; version: string; text: string };

let head: Commit[];
let puts: string[];
let betweenReadAndWrite: (() => void) | null;

const store: SameBytesStore = {
  commits: async () => head.map(({ id, kind }) => ({ id, kind })),
  stat: async (_p, at) => {
    const c = head.find((x) => x.id === at);
    return c ? { version: c.version, size: c.text.length } : null;
  },
  read: async (_p, at) => enc(head.find((x) => x.id === at)!.text),
  live: async () => (head[0] ? { version: head[0].version, bytes: enc(head[0].text) } : null),
  write: async (_p, bytes, ifMatch) => {
    puts.push(ifMatch);
    if (ifMatch !== head[0]!.version) throw new DriveStorageError(409, 'changed', 'file_changed');
    const version = `W${puts.length}`;
    head.unshift({ id: `vc_${version}`, kind: 'api', version, text: new TextDecoder().decode(bytes) });
    return { version };
  },
};
const live = async () => {
  const at = { version: head[0]!.version, text: head[0]!.text };
  betweenReadAndWrite?.();
  return at;
};

beforeEach(() => {
  puts = [];
  betweenReadAndWrite = null;
  head = [{ id: 'vc_A1', kind: 'api', version: 'A1', text: page('Old') }];
});

test('writes the title on the version it read', async () => {
  expect(await rewriteDeckTitle(store, live, P, 'New & <b>')).toBe(true);
  expect(head[0]!.text).toBe(page('New &amp; &lt;b&gt;'));
  expect(puts).toEqual(['A1']);
});

test('a same-bytes re-commit between the read and the write: the title is still written', async () => {
  betweenReadAndWrite = () => head.unshift({ id: 'vc_MS1', kind: 'merge', version: 'S1', text: head[0]!.text });
  expect(await rewriteDeckTitle(store, live, P, 'New')).toBe(true);
  expect(head[0]!.text).toBe(page('New'));
  expect(puts).toEqual(['A1', 'S1']);
});

test('a real change between the read and the write leaves the file untouched', async () => {
  betweenReadAndWrite = () => head.unshift({ id: 'vc_A2', kind: 'api', version: 'A2', text: page('Agent edit') });
  await expect(rewriteDeckTitle(store, live, P, 'New')).rejects.toMatchObject({ status: 409, code: 'file_changed' });
  expect(head[0]!.text).toBe(page('Agent edit'));
});

test('nothing to write: the title already reads the name, or the file has no version', async () => {
  expect(await rewriteDeckTitle(store, live, P, 'Old')).toBe(false);
  expect(await rewriteDeckTitle(store, async () => ({ version: null, text: page('Old') }), P, 'New')).toBe(false);
  expect(puts).toEqual([]);
});
