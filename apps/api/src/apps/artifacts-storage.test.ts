import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config';
import { __resetStorageStoresForTests, type BucketStorage } from '../object-store/bucket-storage';
import {
  AppArtifactTooLargeError,
  MAX_ARCHIVE_BYTES,
  createAppArtifactUploadUrl,
  downloadAppArtifact,
  writeBoundedStream,
} from './artifacts';

const settings = config as unknown as Record<string, unknown>;
const KEYS = [
  'KORTIX_STORAGE_BACKEND',
  'KORTIX_STORAGE_S3_ENDPOINT',
  'KORTIX_STORAGE_S3_REGION',
  'KORTIX_STORAGE_S3_FORCE_PATH_STYLE',
  'KORTIX_STORAGE_S3_ACCESS_KEY_ID',
  'KORTIX_STORAGE_S3_SECRET_ACCESS_KEY',
] as const;
let saved: Record<string, unknown>;
let dir: string;
beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((key) => [key, settings[key]]));
  __resetStorageStoresForTests();
  dir = await mkdtemp(join(tmpdir(), 'artifact-storage-'));
});
afterEach(async () => {
  Object.assign(settings, saved);
  await rm(dir, { recursive: true, force: true });
});

/** A body of `chunks` chunks of `size` bytes; `pulled()` counts the chunks the reader asked for. */
function body(chunks: number, size: number) {
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled === chunks) return controller.close();
      pulled++;
      controller.enqueue(new Uint8Array(size).fill(pulled));
    },
  });
  return { stream, pulled: () => pulled };
}

test('a body within the limit is written whole, with its size and SHA-256', async () => {
  const { stream } = body(3, 4);
  const destination = join(dir, 'source.tar.gz');
  const written = await writeBoundedStream(stream, destination, 12);
  const bytes = new Uint8Array(await readFile(destination));
  expect(written).toEqual({ sizeBytes: 12, sha256: createHash('sha256').update(bytes).digest('hex') });
});

test('a body past the limit stops reading at the first chunk over it and leaves no file', async () => {
  const { stream, pulled } = body(1000, 4);
  const destination = join(dir, 'source.tar.gz');
  await expect(writeBoundedStream(stream, destination, 10)).rejects.toThrow('exceeds 10 bytes');
  expect(pulled()).toBeLessThan(5);
  expect(existsSync(destination)).toBe(false);
});

test('the deployment download streams through the bound, never a whole-object read', async () => {
  let blobRead = false;
  const { stream } = body(2, 3);
  const bucket = {
    download: () => ({
      then: () => {
        blobRead = true;
        throw new Error('a whole-object read');
      },
      asStream: async () => ({ data: stream, error: null }),
    }),
  } as unknown as BucketStorage;
  const result = await downloadAppArtifact('a/p/x/source.tar.gz', join(dir, 'source.tar.gz'), bucket);
  expect(result.sizeBytes).toBe(6);
  expect(blobRead).toBe(false);
});

test('a declared size over the limit is refused before any URL is signed', async () => {
  await expect(createAppArtifactUploadUrl('acct', 'proj', 'art', 'application/gzip', MAX_ARCHIVE_BYTES + 1)).rejects.toBeInstanceOf(
    AppArtifactTooLargeError,
  );
});

test('on S3 a declared size is signed with create-only, and the client is told which headers to send', async () => {
  Object.assign(settings, {
    KORTIX_STORAGE_BACKEND: 's3',
    KORTIX_STORAGE_S3_ENDPOINT: 'https://objects.example.test',
    KORTIX_STORAGE_S3_REGION: 'test-region-1',
    KORTIX_STORAGE_S3_FORCE_PATH_STYLE: true,
    KORTIX_STORAGE_S3_ACCESS_KEY_ID: 'synthetic-access-key',
    KORTIX_STORAGE_S3_SECRET_ACCESS_KEY: 'synthetic-secret-key',
  });
  const declared = await createAppArtifactUploadUrl('acct', 'proj', 'art', 'application/gzip', 1234);
  expect(new URL(declared.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toBe(
    'content-length;content-type;host;if-none-match',
  );
  expect(declared.headers).toEqual({ 'content-type': 'application/gzip', 'if-none-match': '*' });
  // An older client declares no size: it cannot send signed headers it never got.
  const legacy = await createAppArtifactUploadUrl('acct', 'proj', 'art', 'application/gzip');
  expect(new URL(legacy.uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host');
  expect(legacy.headers).toBeUndefined();
});
