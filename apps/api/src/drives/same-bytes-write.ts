// A conditional write whose base version changed while its bytes did not.
// Storage's If-Match compares versions, and a version is not a content
// identity: a session that mounts Files commits a file it pulled, unchanged,
// as its own write, and the merge makes that commit the file's version (seen
// live: an API save, then within 1-3 s a merge of the box's side commit with
// the same bytes and a new version). Every editor save on the old version
// then answered 409. Here a refused write looks for its base in the recent
// head commits; when the bytes at head equal the bytes at the base, it writes
// again on head's version. Any real change since the base still refuses.
// (Platinum should carry head's version when a box saves bytes it pulled
// unchanged; this is the Kortix-side mitigation.)

import { DriveStorageError, listVolumeCommits, readVolumeFile, statVolumeFile, writeVolumeFile, type DriveVolume } from './volumes';
import { STALE_CHECK_LIMIT } from './stale-conflict';

/** The storage calls the check needs, over one volume. */
export interface SameBytesStore {
  /** Head-line commits, newest first. */
  commits(): Promise<Array<{ id: string; kind: string }>>;
  /** The file's version and size at a commit; null when it does not exist there. */
  stat(path: string, at: string): Promise<{ version: string | null; size: number } | null>;
  read(path: string, at: string): Promise<Uint8Array>;
  /** The live file: its version (the download's ETag) and bytes, in one read; null when it is gone. */
  live(path: string): Promise<{ version: string | null; bytes: Uint8Array } | null>;
  /** Writes the bytes only while the file is at `ifMatch`; a stale `ifMatch` throws 409 `file_changed`. */
  write(path: string, bytes: Uint8Array<ArrayBuffer>, ifMatch: string): Promise<{ path?: string; size?: number; version?: string }>;
}

/** The head commits searched for the commit that carried the base. A save names a version a few seconds old. */
const LOOKBACK_COMMITS = 30;
/** Commits stat'ed at once while searching for the base. */
const STAT_BATCH = 10;
/**
 * Writes tried: the base, then each version that re-committed its bytes. A mounted session can
 * re-commit the same bytes every ~2 s for ~20 s after a write, so a retry may lose the race again.
 */
const ATTEMPTS = 6;

export function volumeSameBytesStore(volume: DriveVolume): SameBytesStore {
  return {
    commits: async () => (await listVolumeCommits(volume, LOOKBACK_COMMITS)).filter((c) => c.kind !== 'init'),
    stat: async (path, at) => {
      try {
        const st = await statVolumeFile(volume, path, at);
        return st.type === 'file' ? { version: st.version, size: st.size } : null;
      } catch (err) {
        if (err instanceof DriveStorageError && err.status === 404) return null;
        throw err;
      }
    },
    read: async (path, at) => new Uint8Array(await (await readVolumeFile(volume, path, undefined, at)).arrayBuffer()),
    live: async (path) => {
      try {
        const r = await readVolumeFile(volume, path);
        const tag = r.headers.get('etag');
        return { version: tag ? bareVersion(tag) : null, bytes: new Uint8Array(await r.arrayBuffer()) };
      } catch (err) {
        if (err instanceof DriveStorageError && err.status === 404) return null;
        throw err;
      }
    },
    write: (path, bytes, ifMatch) => writeVolumeFile(volume, path, bytes, { overwrite: true, ifMatch }),
  };
}

const isFileChanged = (err: unknown) => err instanceof DriveStorageError && err.code === 'file_changed';

/** Write `bytes` while the file still holds the bytes of version `base`. Otherwise throws 409 `file_changed`. */
export async function writeOnBase(store: SameBytesStore, path: string, bytes: Uint8Array<ArrayBuffer>, base: string) {
  let ifMatch = base;
  /** The base's bytes, once head showed them unchanged: later retries compare the live file to them. */
  let held: Uint8Array | null = null;
  for (let attempt = 1; ; attempt++) {
    try {
      return await store.write(path, bytes, ifMatch);
    } catch (err) {
      if (!isFileChanged(err) || attempt >= ATTEMPTS) throw err;
      let same: string | null = null;
      if (!held) {
        const found = await sameAtHead(store, path, base, true);
        if (found) [same, held] = [found.version, found.bytes];
      }
      // One read (bytes and version) keeps up with a box that re-commits every ~2 s (the commit
      // scan takes ~1 s and lost that race), and sees a live write head does not show yet.
      if (held && (!same || same === ifMatch)) {
        const now = await store.live(path).catch(() => null);
        same = now?.version && Buffer.from(now.bytes).equals(Buffer.from(held)) ? now.version : null;
      }
      if (!same || same === ifMatch) throw err;
      ifMatch = same;
    }
  }
}

/**
 * The file's version at head when its bytes equal those at version `base`;
 * null when they differ, `base` is not in the window, the file is larger than
 * {@link STALE_CHECK_LIMIT}, or storage fails: the caller's 409 stands.
 */
export async function unchangedSince(store: SameBytesStore, path: string, base: string): Promise<string | null> {
  return (await sameAtHead(store, path, base))?.version ?? null;
}

/** {@link unchangedSince}, with the bytes it compared. */
async function sameAtHead(store: SameBytesStore, path: string, base: string, withBytes = false): Promise<{ version: string; bytes: Uint8Array | null } | null> {
  try {
    const commits = await store.commits();
    const head = commits[0];
    if (!head) return null;
    const now = await store.stat(path, head.id);
    if (!now?.version || now.size > STALE_CHECK_LIMIT) return null;
    // Head is still at the base: only the live file moved past it.
    if (now.version === base) return { version: base, bytes: withBytes ? await store.read(path, head.id) : null };
    // Stats go out in batches, newest first: the storage round trip, not the scan, is the cost.
    const older = commits.slice(1);
    for (let i = 0; i < older.length; i += STAT_BATCH) {
      const batch = older.slice(i, i + STAT_BATCH);
      const stats = await Promise.all(batch.map((c) => store.stat(path, c.id)));
      for (const [j, then] of stats.entries()) {
        // The file did not exist yet: `base` is older than this window.
        if (!then) return null;
        if (then.version !== base) continue;
        if (then.size !== now.size) return null;
        const [a, b] = await Promise.all([store.read(path, batch[j]!.id), store.read(path, head.id)]);
        return Buffer.from(a).equals(Buffer.from(b)) ? { version: now.version, bytes: b } : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** An ETag as a bare version: no weak prefix, no quotes. */
export const bareVersion = (tag: string) => tag.trim().replace(/^W\//, '').replace(/^"|"$/g, '');

/**
 * The version a save that names `ifMatch` writes on, checked against the live
 * file (`live`: its current ETag, null when gone): `ifMatch` itself, or the
 * live version when a mounted session only re-committed the same bytes. Null:
 * the file changed since, or is gone.
 */
export async function baseOnLive(live: () => Promise<string | null>, store: SameBytesStore, path: string, ifMatch: string): Promise<string | null> {
  const current = await live();
  if (!current) return null;
  const want = bareVersion(ifMatch);
  if (bareVersion(current) === want) return want;
  const same = await unchangedSince(store, path, want);
  if (!same) return null;
  // The scan read head commits. A shared volume commits only every few
  // minutes, so the live file may hold a newer change head does not show yet:
  // the answer counts only while the live file is still at that version.
  const after = await live().catch(() => null);
  return after && bareVersion(after) === same ? same : null;
}
