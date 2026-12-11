import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { createArtifact, saveArtifact, shareArtifactPath, updateArtifact, type Artifact, type ArtifactKind, type ArtifactType } from './artifacts';

const originalFetch = globalThis.fetch;
let calls: { url: string; method: string; body: unknown; keepalive?: boolean }[] = [];
let reply: unknown = {};

beforeEach(() => {
  calls = [];
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string; keepalive?: boolean } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined, keepalive: opts.keepalive });
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const last = () => calls[calls.length - 1]!;
const BASE = 'http://test.local/workspaces/p1/artifacts';

test('publish, share, save and update send the kind the caller names', async () => {
  const kind: ArtifactKind = 'slides';
  await createArtifact('p1', { kind, files: { 'index.html': { content: '<title>Deck</title>' } } });
  expect(last()).toMatchObject({ method: 'POST', url: BASE, body: { kind: 'slides' } });
  await shareArtifactPath('p1', { path: '/Users/a/Artifacts/table', kind: 'sheet' });
  expect(last()).toMatchObject({ method: 'POST', url: `${BASE}/share`, body: { kind: 'sheet' } });
  await saveArtifact('p1', 'a1', { kind: 'page', files: {} });
  expect(last()).toMatchObject({ method: 'PUT', url: `${BASE}/a1`, body: { kind: 'page' } });
  await updateArtifact('p1', 'a1', { kind: 'pdf' });
  expect(last()).toMatchObject({ method: 'PATCH', url: `${BASE}/a1`, body: { kind: 'pdf' } });
});

test('an artifact carries the kind the server resolved; an older server omits it', async () => {
  reply = { artifact_id: 'a1', kind: 'sheet' };
  const updated: Artifact = await updateArtifact('p1', 'a1', {});
  expect(updated.kind).toBe('sheet');
  reply = { artifact_id: 'a1' };
  const older: Artifact = await updateArtifact('p1', 'a1', {});
  expect(older.kind).toBeUndefined();
});

test('a file artifact publishes its document and names the entry', async () => {
  const type: ArtifactType = 'file';
  reply = { artifact_id: 'a1', type, kind: 'slides', entry: 'Pitch.pptx' };
  const created = await createArtifact('p1', {
    entry: 'Pitch.pptx',
    files: { 'Pitch.pptx': { content_base64: 'UEsDBA==' }, 'Pitch.pdf': { content_base64: 'JVBERi0=' } },
  });
  expect(last()).toMatchObject({ method: 'POST', url: BASE, body: { entry: 'Pitch.pptx' } });
  expect(created.type).toBe('file');
  expect(created.kind).toBe('slides');
});

test('a save asked to outlive the page goes out with keepalive, only while its body fits the 64 KB keepalive limit', async () => {
  await saveArtifact('p1', 'a1', { files: { 'index.html': { content: 'small' } } }, { keepalive: true });
  expect(last()).toMatchObject({ method: 'PUT', url: `${BASE}/a1`, keepalive: true });
  await saveArtifact('p1', 'a1', { files: { 'index.html': { content: 'x'.repeat(70_000) } } }, { keepalive: true });
  expect(last().keepalive).toBeFalsy();
  await saveArtifact('p1', 'a1', { files: { 'index.html': { content: 'small' } } });
  expect(last().keepalive).toBeFalsy();
});

test('keepalive saves share one budget: a second one over the limit while the first is in flight goes out plain', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const inits: { keepalive?: boolean }[] = [];
  globalThis.fetch = mock(async (_url: unknown, opts: { keepalive?: boolean } = {}) => {
    inits.push({ keepalive: opts.keepalive });
    if (inits.length === 1) await held;
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const body = { files: { 'index.html': { content: 'x'.repeat(35_000) } } };
  const first = saveArtifact('p1', 'a1', body, { keepalive: true });
  await new Promise((r) => setTimeout(r, 0));
  await saveArtifact('p1', 'a1', body, { keepalive: true });
  expect(inits.map((i) => !!i.keepalive)).toEqual([true, false]);
  release();
  await first;
  // The first one settled: its bytes are free again.
  await saveArtifact('p1', 'a1', body, { keepalive: true });
  expect(inits.map((i) => !!i.keepalive)).toEqual([true, false, true]);
});

test('a refused save rejects with the server code and leaves the message to the editor (no global error toast)', async () => {
  const onError = mock(() => {});
  configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok', onError });
  globalThis.fetch = mock(async () =>
    new Response(JSON.stringify({ error: 'assets/a.png is larger than 16 MB', code: 'file_too_large' }), {
      status: 413,
      headers: { 'content-type': 'application/json' },
    }),
  ) as unknown as typeof fetch;
  const err = await saveArtifact('p1', 'a1', { files: { 'assets/a.png': { content_base64: 'AA==' } } }).catch((e) => e);
  expect(err).toMatchObject({ status: 413, code: 'file_too_large' });
  expect(onError).not.toHaveBeenCalled();
});
