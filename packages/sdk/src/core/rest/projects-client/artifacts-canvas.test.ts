import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { applyCanvasOps, getCanvas, type ArtifactKind, type ArtifactType, type CanvasOpsResult } from './artifacts';

const originalFetch = globalThis.fetch;
let calls: { url: string; method: string; body: unknown }[] = [];
let reply: unknown = {};

beforeEach(() => {
  calls = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const last = () => calls[calls.length - 1]!;
const BASE = 'http://test.local/workspaces/p1/artifacts/a1/canvas';

test('a canvas is a type and a kind of its own', () => {
  const type: ArtifactType = 'canvas';
  const kind: ArtifactKind = 'canvas';
  expect([type, kind]).toEqual(['canvas', 'canvas']);
});

test('getCanvas reads the outline by default and passes format and page', async () => {
  reply = { title: 'Plan', entry_version: 'v1', outline: '# Plan\n' };
  const read = await getCanvas('p1', 'a1');
  expect(last()).toMatchObject({ method: 'GET', url: BASE });
  expect(read.outline).toBe('# Plan\n');
  await getCanvas('p1', 'a1', { format: 'json', page: 'p2' });
  expect(last().url).toBe(`${BASE}?format=json&page=p2`);
});

test('applyCanvasOps posts the ops, who makes them and the version pin', async () => {
  reply = { entry_version: 'v2', results: [{ op: 'task.claim', ids: ['t1'] }], files: [], outline: '' };
  const done: CanvasOpsResult = await applyCanvasOps('p1', 'a1', {
    ops: [{ op: 'task.claim', id: 't1', by: 'agent:builder', lease_s: 300 }],
    by: 'agent:builder',
    base_version: 'v1',
  });
  expect(last()).toMatchObject({
    method: 'POST',
    url: BASE,
    body: { ops: [{ op: 'task.claim', id: 't1', by: 'agent:builder', lease_s: 300 }], by: 'agent:builder', base_version: 'v1' },
  });
  expect(done.entry_version).toBe('v2');
});
