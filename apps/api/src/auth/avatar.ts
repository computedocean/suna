import sharp from 'sharp';
import { bucketStorage, type BucketStorage } from '../object-store/bucket-storage';
import { getSupabase } from '../shared/supabase';

const avatars = () => bucketStorage('avatars', () => getSupabase().storage.from('avatars'));

export async function deleteAvatarsIn(bucket: BucketStorage, userId: string): Promise<void> {
  let previous = '';
  for (;;) {
    const { data, error } = await bucket.list(userId, { limit: 100 });
    if (error) throw error;
    if (!data?.length) return;
    const names = data.map(file => file.name).join('\n');
    if (names === previous) throw new Error('Avatar storage cleanup did not complete');
    previous = names;
    const removed = await bucket.remove(data.map(file => `${userId}/${file.name}`));
    if (removed.error) throw removed.error;
  }
}

export async function removeAvatar(userId: string) {
  await deleteAvatarsIn(avatars(), userId);
}

// Never accept a client-supplied path. Re-encode a bounded raster to strip
// metadata and keep active content out of the public avatars bucket.
export async function storeAvatar(userId: string, bytes: Uint8Array) {
  let png: Buffer;
  try {
    const image = sharp(bytes, { limitInputPixels: 24_000_000 });
    const { format } = await image.metadata();
    if (!['png', 'jpeg', 'webp', 'gif', 'heif'].includes(format ?? '')) return null;
    png = await image.rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
  } catch {
    return null;
  }
  const path = `${userId}/profile.png`;
  const bucket = avatars();
  const { error } = await bucket.upload(path, png, { contentType: 'image/png', upsert: true, cacheControl: '0' });
  if (error) throw error;
  const url = new URL(bucket.getPublicUrl(path).data.publicUrl);
  url.searchParams.set('v', crypto.randomUUID());
  return url.toString();
}
