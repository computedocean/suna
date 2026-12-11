import { beforeEach, expect, mock, test } from 'bun:test';
import type { MiddlewareHandler } from 'hono';

const artifactId = '10000000-0000-4000-8000-000000000001';
const projectId = '10000000-0000-4000-8000-000000000002';
const csp = 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
let row: Record<string, unknown> | null;
let storageAvailable = true;
const reads: Array<{ path: string; at: string | null; range: string | undefined }> = [];
const config = { ARTIFACT_CONTENT_URL: '' };
const files = new Map<string, string>();
class StorageError extends Error { constructor(readonly status: number) { super('File unavailable'); } }
const mime = (path: string) => path.endsWith('.html') ? 'text/html; charset=utf-8' : path.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/octet-stream';
mock.module('../config', () => ({ config }));
mock.module('../channels/core/signed-state', () => ({ verifyChannelState: (_purpose: string, token: string) => token === 'valid' ? { a: artifactId } : token === 'commit' ? { a: artifactId, c: 'vc-fixed' } : null }));
mock.module('../middleware/rate-limit', () => ({ createArtifactContentRateLimitMiddleware: () => (async (_c, next) => next()) as MiddlewareHandler }));
mock.module('../sandbox-proxy/routes/public-share', () => ({ PUBLIC_SHARE_SANDBOX_CSP: csp }));
mock.module('../drives/volumes', () => ({
  DriveStorageError: StorageError,
  driveStorageAvailable: () => storageAvailable,
  // projects/config-volume/project-folder-import.ts imports these; never called here.
  listVolumeFilesPage: async () => ({ entries: [], next_cursor: null }),
  readVolumeFile: async () => new Response(null, { status: 404 }),
  writeVolumeFiles: async () => undefined,
}));
mock.module('./formats', () => ({ renderDoc: (text: string) => `<html><body><article>${text}</article></body></html>`, resolveArtifactKind: (r: { type: string }) => r.type === 'file' ? 'slides' : 'page' }));
mock.module('./service', () => ({
  artifactPrivateFolder: async () => null, contentServed: async () => true,
  artifactPublicContentUrl: (id: string) => `https://content.example.test/p/${id}/`, contentTypeFor: mime,
  getArtifactById: async () => row, normalizeArtifactPath: (path: string) => path,
  topLevelFiles: async (r: { type: string; entry: string }) => (r.type === 'file' ? ['deck.pdf', 'deck.pptx'] : [r.entry]),
  readArtifactFile: async (_row: unknown, path: string, at: string | null, range?: string) => {
    reads.push({ path, at, range });
    if (!files.has(path)) throw new StorageError(404);
    const body = files.get(path)!;
    return new Response(body, { status: range ? 206 : 200, headers: {
      'Content-Length': String(body.length), 'Content-Type': mime(path), ETag: '"original"',
      'Last-Modified': 'Thu, 29 Oct 2026 00:00:00 GMT', ...(range ? { 'Content-Range': `bytes 0-${body.length - 1}/${body.length}` } : {}),
    } });
  },
}));
const { artifactContentApp, registerArtifactContentRoutes } = await import('./content-routes');
registerArtifactContentRoutes();

beforeEach(() => {
  row = { artifactId, projectId, entry: 'index.html', type: 'html', visibility: 'public', title: 'Page', description: null, updatedAt: new Date('2026-10-29T00:00:00Z') };
  storageAvailable = true; reads.length = 0; config.ARTIFACT_CONTENT_URL = '';
  files.clear(); files.set('index.html', '<!doctype html><p>Page-owned content</p>'); files.set('style.css', 'body{color:red}'); files.set('clip.mp4', 'media');
});

const signed = (path = 'index.html', query = '', token = 'valid', headers?: HeadersInit) => artifactContentApp.request(`http://api.example.test/s/${token}/${path}${query}`, { headers });

test('a page is served byte for byte with the sandbox CSP, its validators and no frame-ancestors; ?annotate=1 changes nothing', async () => {
  for (const query of ['', '?annotate=1']) {
    const response = await signed('index.html', query, 'commit');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(files.get('index.html')!);
    expect(response.headers.get('Content-Security-Policy')).toBe(csp);
    expect(response.headers.get('ETag')).toBe('"original"');
    expect(response.headers.get('Cache-Control')).toBe('private, max-age=3600');
  }
  expect(reads).toEqual([{ path: 'index.html', at: 'vc-fixed', range: undefined }, { path: 'index.html', at: 'vc-fixed', range: undefined }]);
});

test('a doc entry renders; CSS and media keep their Range reads', async () => {
  row!.type = 'doc'; row!.entry = 'report.md'; files.set('report.md', '# Report');
  expect(await (await signed('report.md')).text()).toContain('<article># Report</article>');
  row!.type = 'html'; row!.entry = 'index.html';
  for (const path of ['style.css', 'clip.mp4']) {
    const response = await signed(path, '', 'valid', { Range: 'bytes=0-3' });
    expect(response.status).toBe(206); expect(response.headers.has('Content-Range')).toBe(true);
    expect(response.headers.get('ETag')).toBe('"original"'); expect(await response.text()).toBe(files.get(path)!);
  }
});

test('an invalid token, a missing artifact and a Kortix without a Drive answer 404 without a read', async () => {
  expect((await signed('index.html', '', 'invalid')).status).toBe(404);
  row = null; expect((await signed()).status).toBe(404);
  row = { artifactId, projectId, type: 'html', entry: 'index.html', visibility: 'public' }; storageAvailable = false;
  expect((await signed()).status).toBe(404);
  expect((await artifactContentApp.request(`http://api.example.test/meta/${artifactId}`)).status).toBe(404);
  expect(reads).toHaveLength(0);
});

test('a public page and its metadata are served while a Drive is stored', async () => {
  const page = await artifactContentApp.request(`http://api.example.test/p/${artifactId}/index.html`);
  const meta = await artifactContentApp.request(`http://api.example.test/meta/${artifactId}`);
  expect(page.status).toBe(200); expect(await page.text()).toBe(files.get('index.html')!);
  expect(meta.status).toBe(200); expect((await meta.json()).artifact_id).toBe(artifactId);
});

test('the dedicated content origin adds allow-same-origin', async () => {
  config.ARTIFACT_CONTENT_URL = 'http://api.example.test';
  expect((await signed()).headers.get('Content-Security-Policy')).toBe(`${csp} allow-same-origin`);
});

test('?download=1 sends any file as an attachment under its own name; a doc as its Markdown', async () => {
  row!.type = 'file'; row!.entry = 'Q3 board deck.pptx'; files.set('Q3 board deck.pptx', 'PK-synthetic');
  const deck = await signed(encodeURIComponent('Q3 board deck.pptx'), '?download=1');
  expect(deck.status).toBe(200);
  expect(await deck.text()).toBe('PK-synthetic');
  expect(deck.headers.get('Content-Disposition')).toBe(`attachment; filename="Q3 board deck.pptx"; filename*=UTF-8''Q3%20board%20deck.pptx`);
  // Without it the entry is served inline, as the viewer reads it.
  expect((await signed(encodeURIComponent('Q3 board deck.pptx'))).headers.has('Content-Disposition')).toBe(false);
  row!.type = 'doc'; row!.entry = 'report.md'; files.set('report.md', '# Report');
  const doc = await signed('report.md', '?download=1');
  expect(await doc.text()).toBe('# Report');
  expect(doc.headers.get('Content-Disposition')).toContain('filename="report.md"');
});

test('a non-ASCII name keeps an ASCII fallback and its UTF-8 form', async () => {
  row!.type = 'file'; row!.entry = 'Prévision "2027".xlsx'; files.set('Prévision "2027".xlsx', 'PK');
  const sheet = await signed(encodeURIComponent('Prévision "2027".xlsx'), '?download=1');
  expect(sheet.headers.get('Content-Disposition')).toBe(`attachment; filename="Pr_vision _2027_.xlsx"; filename*=UTF-8''Pr%C3%A9vision%20%222027%22.xlsx`);
});

test('a public file artifact names its entry, kind and files for the share page', async () => {
  row!.type = 'file'; row!.entry = 'deck.pptx';
  const meta = await (await artifactContentApp.request(`http://api.example.test/meta/${artifactId}`)).json();
  // The files list the deck's PDF copy, so the share page offers both downloads.
  expect(meta).toMatchObject({ type: 'file', kind: 'slides', entry: 'deck.pptx', files: ['deck.pdf', 'deck.pptx'] });
});

test('a public doc lists its files too: the share page offers its Markdown', async () => {
  row!.type = 'doc'; row!.entry = 'report.md';
  const meta = await (await artifactContentApp.request(`http://api.example.test/meta/${artifactId}`)).json();
  expect(meta.files).toEqual(['report.md']);
});

test("a public link serves a deck without its review comments; the signed view keeps them", async () => {
  const deck = '<!doctype html><body><section class="slide"><p>Plan</p></section><template data-comments="">[{"id":"c1","author_id":"synthetic-user","text":"internal"}]</template></body>';
  files.set('index.html', deck);
  const pub = await (await artifactContentApp.request(`http://api.example.test/p/${artifactId}/index.html`)).text();
  expect(pub).toContain('<p>Plan</p>');
  expect(pub).not.toContain('data-comments');
  expect(pub).not.toContain('internal');
  expect(await (await signed('index.html')).text()).toBe(deck);
});

test('a public link and its download serve a deck without speaker notes; the signed view keeps them', async () => {
  const deck = '<!doctype html><body><section class="slide"><h1>Plan</h1><aside class="notes">say the secret number</aside></section>'
    + '<section class="slide two"><p>Next</p><aside class=\'slide-notes x notes\'>second note</aside></section>'
    + '<section class="slide"><aside class="notesy">kept</aside></section></body>';
  files.set('index.html', deck);
  for (const query of ['', '?download=1']) {
    const pub = await (await artifactContentApp.request(`http://api.example.test/p/${artifactId}/index.html${query}`)).text();
    expect(pub).toContain('<h1>Plan</h1>');
    expect(pub).toContain('<p>Next</p>');
    expect(pub).not.toContain('secret number');
    expect(pub).not.toContain('second note');
    expect(pub).toContain('<aside class="notesy">kept</aside>');
  }
  expect(await (await signed('index.html')).text()).toBe(deck);
});

test('a nested close tag inside the comments or notes does not end the cut early', async () => {
  files.set('index.html', '<body><template data-comments=""><template>a</template>leaked-comment</template>'
    + '<section class="slide"><aside class="notes"><aside>x</aside>leaked-note</aside><p>Kept</p></section></body>');
  const pub = await (await artifactContentApp.request(`http://api.example.test/p/${artifactId}/index.html`)).text();
  expect(pub).toBe('<body><section class="slide"><p>Kept</p></section></body>');
});

test('a Range read of the public entry through another path reads it whole and cuts the notes', async () => {
  files.set('index.html', '<body><section class="slide"><aside class="notes">ranged-note</aside><p>Kept</p></section></body>');
  reads.length = 0;
  const res = await artifactContentApp.request(`http://api.example.test/p/${artifactId}/index`, { headers: { range: 'bytes=40-200' } });
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('<body><section class="slide"><p>Kept</p></section></body>');
  expect(reads.filter((r) => r.path === 'index.html').map((r) => r.range)).toEqual([undefined]);
});

test('a quoted attribute value with > does not hide a notes aside from the cut', async () => {
  files.set('index.html', '<body><section class="slide"><aside title="a>b" class="notes">quoted-note</aside><p>Kept</p></section></body>');
  const pub = await (await artifactContentApp.request(`http://api.example.test/p/${artifactId}/index.html`)).text();
  expect(pub).toBe('<body><section class="slide"><p>Kept</p></section></body>');
});

test('a public link cuts comments and notes from every HTML file in the folder, download and Range included', async () => {
  const copy = '<body><section class="slide"><aside class="notes">copy-note</aside><p>Kept</p></section>'
    + '<template data-comments="">[{"id":"c1","text":"copy-comment"}]</template></body>';
  files.set('deck (copy).html', copy);
  files.set('nested/page.html', copy);
  for (const path of ['deck%20(copy).html', 'nested/page.html', 'nested/page']) {
    for (const query of ['', '?download=1']) {
      reads.length = 0;
      const res = await artifactContentApp.request(`http://api.example.test/p/${artifactId}/${path}${query}`, { headers: { range: 'bytes=10-50' } });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('<body><section class="slide"><p>Kept</p></section></body>');
      expect(reads.filter((r) => r.path.endsWith('.html')).map((r) => r.range)).toEqual([undefined]);
    }
  }
  expect(await (await signed('nested/page.html')).text()).toBe(copy);
  // A non-HTML file keeps its Range read on the public link.
  reads.length = 0;
  const css = await artifactContentApp.request(`http://api.example.test/p/${artifactId}/style.css`, { headers: { range: 'bytes=0-3' } });
  expect(css.status).toBe(206);
  expect(reads[0]?.range).toBe('bytes=0-3');
});
