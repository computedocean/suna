import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { insertElement, parseDeck, serializeDeck } from './deck-model';

import {
  assetPath,
  checkFile,
  createAssetUploads,
  fitSize,
  IMAGE_MAX_BYTES,
  isAssetRefusal,
  placeBox,
  referencedAssets,
  elementsUsing,
  sanitizeSvg,
  sha8,
  stripAssets,
  slugName,
  toBase64,
  VIDEO_MAX_BYTES,
} from './deck-assets';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  for (const key of ['DOMParser', 'XMLSerializer'] as const)
    Object.defineProperty(globalThis, key, {
      value: win[key],
      configurable: true,
      writable: true,
    });
});

const bytes = (s: string) => new TextEncoder().encode(s);

describe('sha8', () => {
  test('is the first 8 hex chars of the SHA-256 of the bytes', async () => {
    // sha256("abc") = ba7816bf8f01cfea…
    expect(await sha8(bytes('abc'))).toBe('ba7816bf');
  });
  test('the same bytes give the same hash, other bytes another', async () => {
    expect(await sha8(bytes('one'))).toBe(await sha8(bytes('one')));
    expect(await sha8(bytes('one'))).not.toBe(await sha8(bytes('two')));
  });
});

describe('slugName and assetPath', () => {
  test('lower case, dashes, no extension', () => {
    expect(slugName('My Photo (final).PNG')).toBe('my-photo-final');
    expect(slugName('  Über straße.jpg')).toBe('uber-strasse');
  });
  test('falls back to "file" and caps the length at 40', () => {
    expect(slugName('.png')).toBe('file');
    expect(slugName('日本.png')).toBe('file');
    expect(slugName(`${'a'.repeat(80)}.png`)).toHaveLength(40);
  });
  test('assets/<sha8>-<slug>.<ext>', () => {
    expect(assetPath('ba7816bf', 'Team Photo.JPEG', 'jpg')).toBe('assets/ba7816bf-team-photo.jpg');
  });
});

describe('checkFile', () => {
  const f = (name: string, type: string, size: number) => ({ name, type, size });
  test('accepts the image types up to 10 MB', () => {
    for (const [name, type, ext] of [
      ['a.png', 'image/png', 'png'],
      ['a.jpg', 'image/jpeg', 'jpg'],
      ['a.gif', 'image/gif', 'gif'],
      ['a.webp', 'image/webp', 'webp'],
      ['a.svg', 'image/svg+xml', 'svg'],
    ])
      expect(checkFile(f(name, type, 100), 'image')).toEqual({ ok: true, ext });
    expect(checkFile(f('a.png', 'image/png', IMAGE_MAX_BYTES), 'image').ok).toBe(true);
  });
  test('an empty type reads the extension', () => {
    expect(checkFile(f('a.webp', '', 100), 'image')).toEqual({ ok: true, ext: 'webp' });
  });
  test('refuses an empty file, a big file and another type', () => {
    expect(checkFile(f('a.png', 'image/png', 0), 'image')).toEqual({ ok: false, reason: 'empty' });
    expect(checkFile(f('a.png', 'image/png', IMAGE_MAX_BYTES + 1), 'image')).toEqual({
      ok: false,
      reason: 'size',
    });
    expect(checkFile(f('a.bmp', 'image/bmp', 10), 'image')).toEqual({ ok: false, reason: 'type' });
    expect(checkFile(f('a.mp4', 'video/mp4', 10), 'image')).toEqual({ ok: false, reason: 'type' });
  });
  test('videos: mp4 and webm up to the per-file limit', () => {
    expect(checkFile(f('a.mp4', 'video/mp4', 10), 'video')).toEqual({ ok: true, ext: 'mp4' });
    expect(checkFile(f('a.webm', 'video/webm', 10), 'video')).toEqual({ ok: true, ext: 'webm' });
    expect(checkFile(f('a.mov', 'video/quicktime', 10), 'video').ok).toBe(false);
    expect(checkFile(f('a.mp4', 'video/mp4', VIDEO_MAX_BYTES + 1), 'video')).toEqual({
      ok: false,
      reason: 'size',
    });
  });
});

describe('fitSize and placeBox', () => {
  test('keeps the aspect and fits inside 60% of the slide (1152 × 648)', () => {
    expect(fitSize({ w: 4000, h: 3000 })).toEqual({ w: 864, h: 648 });
    expect(fitSize({ w: 3000, h: 1000 })).toEqual({ w: 1152, h: 384 });
  });
  test('a small image keeps its natural size', () => {
    expect(fitSize({ w: 300, h: 200 })).toEqual({ w: 300, h: 200 });
  });
  test('no size (an SVG without width/height) gets a 4:3 default', () => {
    expect(fitSize({ w: 0, h: 0 })).toEqual({ w: 800, h: 600 });
  });
  test('centered on the slide, or centered on a point and kept on the slide', () => {
    expect(placeBox({ w: 800, h: 600 })).toEqual({ x: 560, y: 240, w: 800, h: 600, rotate: 0 });
    expect(placeBox({ w: 200, h: 100 }, { x: 500, y: 500 })).toEqual({
      x: 400,
      y: 450,
      w: 200,
      h: 100,
      rotate: 0,
    });
    expect(placeBox({ w: 200, h: 100 }, { x: 1900, y: 10 })).toEqual({
      x: 1720,
      y: 0,
      w: 200,
      h: 100,
      rotate: 0,
    });
  });
});

describe('sanitizeSvg', () => {
  test('drops scripts, foreignObject, event attributes and script URLs', () => {
    const out = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" onload="alert(1)">
        <script>alert(2)</script>
        <foreignObject><div>x</div></foreignObject>
        <a xlink:href="javascript:alert(3)"><rect width="10" height="10" onclick="x()" fill="red"/></a>
        <a href="javascript:alert(4)"><circle r="2"/></a>
        <set attributeName="href" to="javascript:alert(5)"/>
        <image href="data:text/html,%3Cscript%3Ex%3C/script%3E"/>
      </svg>`,
    )!;
    expect(out).toContain('<rect');
    expect(out).toContain('fill="red"');
    for (const bad of ['<script', 'foreignObject', 'onload', 'onclick', 'javascript:', '<set', 'data:text/html'])
      expect(out).not.toContain(bad);
  });
  test('drops style, meta and link; use/image/feImage keep only #fragment hrefs', () => {
    const out = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">
        <style>@import url(https://x.test/a.css)</style><meta http-equiv="refresh" content="0"/><link rel="stylesheet" href="https://x.test/b.css"/>
        <defs><circle id="dot" r="1"/></defs>
        <use href="#dot"/><use xlink:href="https://x.test/s.svg#dot"/>
        <image href="https://x.test/p.png"/><filter><feImage href="https://x.test/f.png"/></filter>
      </svg>`,
    )!;
    for (const bad of ['<style', '<meta', '<link', 'x.test']) expect(out).not.toContain(bad);
    expect(out).toContain('href="#dot"');
  });
  test('refuses text that is not an SVG document', () => {
    expect(sanitizeSvg('<html><body>hi</body></html>')).toBeNull();
    expect(sanitizeSvg('not xml at all <')).toBeNull();
  });
});

describe('uploads', () => {
  test('pendingIn: the queued assets the deck points at; file() is encoded once', () => {
    const u = createAssetUploads();
    u.add('assets/aa-one.png', bytes('one'));
    u.add('assets/bb-two.png', bytes('two'));
    expect(u.pendingIn('<img src="assets/aa-one.png">')).toEqual(['assets/aa-one.png']);
    const f = u.file('assets/aa-one.png')!;
    expect(f.content_base64).toBe(toBase64(bytes('one')));
    expect(u.file('assets/aa-one.png')).toBe(f);
  });
  test('after a save the asset is uploaded: never sent again, still known', () => {
    const u = createAssetUploads();
    u.add('assets/aa-one.png', bytes('one'));
    u.done(['assets/aa-one.png']);
    expect(u.pendingIn('<img src="assets/aa-one.png">')).toEqual([]);
    expect(u.has('assets/aa-one.png')).toBe(true);
  });
  test('dedup by content hash: the same bytes under another name reuse the first path', () => {
    const u = createAssetUploads(['assets/aa112233-one.png']);
    expect(u.pathForHash('aa112233')).toBe('assets/aa112233-one.png');
    expect(u.add('assets/aa112233-one.png', bytes('one'))).toBe(false);
    expect(u.add('assets/cc445566-new.png', bytes('new'))).toBe(true);
    expect(u.pathForHash('cc445566')).toBe('assets/cc445566-new.png');
    expect(u.pathForHash('dd778899')).toBeNull();
  });
  test('a refused asset leaves the queue and is remembered as refused', () => {
    const u = createAssetUploads();
    u.add('assets/aa-one.png', bytes('one'));
    u.fail(['assets/aa-one.png']);
    expect(u.has('assets/aa-one.png')).toBe(false);
    expect(u.pathForHash('aa')).toBeNull();
    expect(u.pendingIn('<img src="assets/aa-one.png">')).toEqual([]);
    expect(u.failedIn('<img src="assets/aa-one.png">')).toEqual(['assets/aa-one.png']);
    // Added again (the user picks the file again): it is pending, not refused.
    expect(u.add('assets/aa-one.png', bytes('one'))).toBe(true);
    expect(u.failedIn('<img src="assets/aa-one.png">')).toEqual([]);
  });
  test('referencedAssets finds paths in src, poster and data-src', () => {
    const html = '<video src="assets/a.mp4" poster="assets/p.jpg"></video><img src="assets/x.png">';
    expect(referencedAssets(html, ['assets/a.mp4', 'assets/p.jpg', 'assets/zz.png'])).toEqual([
      'assets/a.mp4',
      'assets/p.jpg',
    ]);
  });
  test('toBase64 handles bytes over 64 KiB', () => {
    const big = new Uint8Array(200_000).map((_, i) => i % 251);
    expect(Buffer.from(toBase64(big), 'base64').equals(Buffer.from(big))).toBe(true);
  });
});

describe('stripAssets', () => {
  test('removes the elements that point at the paths, keeps the rest', () => {
    const html = `<!doctype html><html data-kortix-deck="1"><head></head><body><section class="slide" data-slide="s1aaaaa"><img data-el="a1" src="assets/x.png"><video data-el="v1" src="assets/ok.mp4" poster="assets/x.png"></video><img data-el="a2" src="assets/ok.png"></section></body></html>`;
    const out = stripAssets(html, ['assets/x.png']);
    expect(out).not.toContain('assets/x.png');
    expect(out).toContain('assets/ok.png');
    expect(stripAssets(html, [])).toBe(html);
  });
  test('a slide background that points at the paths loses its background image', () => {
    const html = `<!doctype html><html data-kortix-deck="1"><head></head><body><section class="slide" data-slide="s1aaaaa" style="background-color:#000;background-image:url(assets/x.png);background-size:cover"><p data-el="p1">x</p></section></body></html>`;
    const out = stripAssets(html, ['assets/x.png']);
    expect(out).not.toContain('assets/x.png');
    expect(out).toContain('style="background-color:#000;background-size:cover"');
    expect(out).toContain('data-el="p1"');
  });
});

describe('isAssetRefusal', () => {
  test('a refusal of the file itself: too large, storage full, a bad file', () => {
    for (const code of ['file_too_large', 'publish_too_large', 'storage_limit_exceeded', 'invalid_file', 'invalid_path'])
      expect(isAssetRefusal({ status: 413, code })).toBe(true);
    expect(isAssetRefusal({ status: 415 })).toBe(true);
    expect(isAssetRefusal({ status: 507 })).toBe(true);
  });
  test('a conflict, a server error, a network error or an uncoded 400/413 is not the file', () => {
    for (const err of [{ status: 409, code: 'version_conflict' }, { status: 500 }, { status: 400 }, { status: 413 }, new Error('net'), null])
      expect(isAssetRefusal(err)).toBe(false);
  });
});

describe('elementsUsing', () => {
  test('the innermost element that holds the reference, not its group', () => {
    const doc = new DOMParser().parseFromString(
      '<section data-el="s"><div data-el="g1"><img data-el="i1" src="assets/x.png"><p data-el="t1">t</p></div><div class="media" data-el="m1"><img src="assets/x.png"></div><video data-el="v1" poster="assets/x.png"></video></section>',
      'text/html',
    );
    expect(elementsUsing(doc, ['assets/x.png']).sort()).toEqual(['i1', 'm1', 'v1']);
  });
});

describe('sanitizeSvg data images', () => {
  test('image and feImage keep a base64 PNG, JPEG, GIF or WebP data URL; nothing else', () => {
    const out = sanitizeSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><image href="data:image/png;base64,iVBORw0KGgo="/><filter><feImage href="data:image/webp;base64,UklGRg=="/></filter><image href="data:image/svg+xml;base64,PHN2Zz4="/><use href="data:image/png;base64,iVBORw0KGgo="/></svg>`,
    )!;
    expect(out).toContain('href="data:image/png;base64,iVBORw0KGgo="');
    expect(out).toContain('data:image/webp;base64');
    expect(out).not.toContain('svg+xml');
    expect(out.match(/data:image\/png/g)).toHaveLength(1);
  });
});

describe('stripAssets after an insert', () => {
  test('gives back the exact deck from before the insert (indentation included)', () => {
    const before = `<!doctype html><html data-kortix-deck="1"><head></head><body>
<section class="slide" data-slide="s1">
  <h1 data-el="t1">Title</h1>
</section>
</body></html>`;
    const withImg = insertElement(before, 's1', '<img data-el="i9" data-kind="image" src="assets/aa-big.png" alt="">').html;
    expect(withImg).toContain('assets/aa-big.png');
    expect(stripAssets(withImg, ['assets/aa-big.png'])).toBe(serializeDeck(parseDeck(before)));
  });
});
