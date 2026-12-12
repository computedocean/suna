/**
 * Where anonymous reads of a public bucket go on the S3 storage backend
 * (`KORTIX_STORAGE_BACKEND=s3`). Pure and config-free, so `config.ts` can
 * refuse to start without one and `bucket-storage.ts` can build URLs from it.
 */
export interface StoragePublicBaseInput {
  publicUrl?: string;
  publicEndpoint?: string;
  endpoint?: string;
  region?: string;
}

/**
 * An absolute origin, path-style (`<base>/<bucket>/<key>`): the public URL,
 * else the public endpoint, else the endpoint, else the regional AWS host of
 * `region`. Empty when none of them gives one: the caller refuses that, since
 * a relative URL would be fetched from the web origin.
 */
export function storagePublicBase(input: StoragePublicBaseInput): string {
  for (const candidate of [input.publicUrl, input.publicEndpoint, input.endpoint]) {
    const value = (candidate ?? '').trim().replace(/\/+$/, '');
    if (/^https?:\/\/[^/]+/i.test(value)) return value;
  }
  const region = (input.region ?? '').trim();
  return /^[a-z0-9-]+$/.test(region) ? `https://s3.${region}.amazonaws.com` : '';
}

/** Why the S3 storage backend cannot start with these settings, or null. */
export function storageBackendProblem(raw: Record<string, unknown>): { var: string; message: string } | null {
  if (String(raw.KORTIX_STORAGE_BACKEND ?? '').trim() !== 's3') return null;
  const str = (key: string) => String(raw[key] ?? '').trim();
  const base = storagePublicBase({
    publicUrl: str('KORTIX_STORAGE_S3_PUBLIC_URL'),
    publicEndpoint: str('KORTIX_STORAGE_S3_PUBLIC_ENDPOINT'),
    endpoint: str('KORTIX_STORAGE_S3_ENDPOINT'),
    region: str('KORTIX_STORAGE_S3_REGION'),
  });
  if (!base) {
    return {
      var: 'KORTIX_STORAGE_S3_PUBLIC_URL',
      message:
        'Required with KORTIX_STORAGE_BACKEND=s3 when no endpoint or region is set: public file URLs need an absolute origin',
    };
  }
  if (str('KORTIX_STORAGE_S3_ENDPOINT') && !(str('KORTIX_STORAGE_S3_ACCESS_KEY_ID') && str('KORTIX_STORAGE_S3_SECRET_ACCESS_KEY'))) {
    return {
      var: 'KORTIX_STORAGE_S3_ACCESS_KEY_ID',
      message:
        'Required with KORTIX_STORAGE_S3_ENDPOINT: an S3-compatible endpoint has no AWS task role to fall back to',
    };
  }
  return null;
}
