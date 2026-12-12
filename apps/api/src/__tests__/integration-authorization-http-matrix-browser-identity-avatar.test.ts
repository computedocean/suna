import { afterEach, expect, mock } from 'bun:test';
import sharp from 'sharp';
import type { BucketStorage } from '../object-store/bucket-storage';
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Keep real GoTrue credential admission and avatar processing. Only the
// object-storage adapter is replaced, and it cannot contact a provider.
const origin = 'https://storage.example.test';
// replica-local: the offline bucket belongs to this test process and clears after each cell.
const objects = new Map<string, Blob>();
const bucket: Pick<BucketStorage, 'list' | 'remove' | 'upload' | 'getPublicUrl'> = {
  async list(prefix) {
    const names = [...objects.keys()].filter(key => key.startsWith(`${prefix}/`));
    return { data: names.map(key => ({ name: key.slice(prefix.length + 1) })), error: null };
  },
  async remove(paths) {
    for (const path of paths) objects.delete(path);
    return { data: [], error: null };
  },
  async upload(path, bytes, options) {
    objects.set(path, new Blob([Uint8Array.from(bytes)], { type: options?.contentType }));
    return { data: { path }, error: null };
  },
  getPublicUrl: path => ({ data: { publicUrl: `${origin}/avatars/${path}` } }),
};
const storage = await import('../object-store/bucket-storage');
mock.module('../object-store/bucket-storage', () => ({ ...storage, bucketStorage(name: string) {
  if (name !== 'avatars') throw new Error(`Unexpected storage bucket: ${name}`);
  return bucket;
} }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
const raster = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#0099cc' } }).jpeg().toBuffer();
const rawImage = { rawBody: new Blob([Uint8Array.from(raster)]), headers: { 'content-type': 'application/octet-stream' } };
const avatarPath = (userId: string) => `${userId}/profile.png`;
const oldImage = new Blob(['synthetic old bytes']);
afterEach(() => objects.clear());

registerAuthorizationMatrix('browser-identity-avatar', {
  'auth.avatar.upload': async (cell: AuthorizationMatrixCell) => {
    const path = avatarPath(cell.userId);
    const otherPath = avatarPath(crypto.randomUUID());
    objects.set(otherPath, oldImage);
    const refused = await cell.request('auth.avatar.upload', rawImage);
    expect(refused.status).toBe(cell.sessionCaller ? 403 : 401);
    expect([...objects.keys()]).toEqual([otherPath]);
    if (cell.caller !== 'person') return;

    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected local browser sign-in');
    const response = await cell.request('auth.avatar.upload', { ...rawImage, credential: signIn.token });
    expect(response.status).toBe(200);
    const { publicUrl } = await response.json();
    const url = new URL(publicUrl);
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe(`/avatars/${path}`);
    expect(url.searchParams.get('v')).toMatch(/^[a-f0-9-]{36}$/);
    expect([...objects.keys()].sort()).toEqual([path, otherPath].sort());
    expect(objects.get(otherPath)).toBe(oldImage);
    const saved = objects.get(path);
    if (!saved) throw new Error('Expected the signed-in person’s avatar');
    expect(saved.type).toBe('image/png');
    const { format, width, height } = await sharp(Buffer.from(await saved.arrayBuffer())).metadata();
    expect({ format, width, height }).toEqual({ format: 'png', width: 3, height: 2 });
  },
  'auth.avatar.delete': async (cell: AuthorizationMatrixCell) => {
    objects.clear(); // The upload contract shares this cell; seed a fresh bucket for deletion.
    const path = avatarPath(cell.userId);
    const previousPath = `${cell.userId}/legacy.webp`;
    const otherPath = avatarPath(crypto.randomUUID());
    objects.set(path, oldImage).set(previousPath, oldImage).set(otherPath, oldImage);
    const before = [...objects];
    const refused = await cell.request('auth.avatar.delete');
    expect(refused.status).toBe(cell.sessionCaller ? 403 : 401);
    expect([...objects]).toEqual(before);
    if (cell.caller !== 'person') return;

    const signIn = cell.browserSession;
    if (!signIn) throw new Error('Expected local browser sign-in');
    const response = await cell.request('auth.avatar.delete', { credential: signIn.token });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect([...objects.keys()]).toEqual([otherPath]);
    expect(objects.get(otherPath)).toBe(oldImage);
  },
}, { browserAuth: true });
