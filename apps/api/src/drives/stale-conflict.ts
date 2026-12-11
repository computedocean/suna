// A conflict copy that holds the newer save while the path holds an old
// version. Storage's drive merge keeps the newer write at a path and the
// other one beside it as a conflict copy. It orders the two writes by mtime,
// raised to the time of the side commit before the one that carries the
// write. A box resumed from sleep can commit a file it never changed (the
// version it was given before it slept) as its own write, at its wake:
// storage then dates that old text at the wake, and it wins over every save
// made while the box slept. The newer save becomes the conflict copy.
// (Platinum `hosts/host-agent/internal/volimg/merge.go`, `writeTime` and the
// drive-mode "both non-dirs" rule of `PlanJobOpts`.)
//
// The check reads the original path's history on the head line, newest
// first, and stops as soon as the case is decided. It answers `restored` (and
// writes the copy's text back to the path) only when all of these hold:
//
//  1. a `merge` commit put the kept text at the path;
//  2. right before that merge the path held the copy's text: the copy is the
//     version the merge displaced, not an older one;
//  3. the kept text was at the path before that, so the box sent back a
//     version head already had;
//  4. the kept file's mtime is older than the commit that put the copy's text
//     at the path, or equals the mtime of that earlier version: the box did
//     not write the old text again after the save (a revert it made itself).
//
// Anything else is `kept`: today's conflict copy, for a person. The check sees
// only the head line's last commits the caller lists (the scanner: 100); a
// case older than that window stays a conflict copy.

/** The storage calls the check needs, over one volume. */
export interface StaleConflictStore {
  /** Head-line commits, newest first. The scanner fetches them once per scan. */
  commits(): Promise<Array<{ id: string; kind: string }>>;
  /** The file's version, size and mtime (ms) at a commit (head when `at` is absent); null when it does not exist there. */
  stat(path: string, at?: string): Promise<{ version: string | null; size: number; mtime: number } | null>;
  read(path: string, at?: string): Promise<Uint8Array>;
  /** Writes the bytes only while the file is at `ifMatch`. */
  write(path: string, bytes: Uint8Array, ifMatch: string): Promise<void>;
}

/**
 * `restored`: the copy's text is back at the path (the caller removes the
 * copy). `equal`: the copy holds the path's bytes. `kept`: a real conflict.
 * null: not checked (a file too large to compare, or one gone).
 */
export type StaleConflictOutcome = 'restored' | 'equal' | 'kept' | null;

/** Larger files are left to a person: the check reads every version it compares. */
export const STALE_CHECK_LIMIT = 4 * 1024 * 1024;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** The commit time (ms) a storage version id carries: a ULID's first 10 characters. Null for anything else. */
export function ulidMs(version: string): number | null {
  const id = version.replace(/^vc_/, '').toUpperCase();
  if (id.length !== 26) return null;
  let ms = 0;
  for (const ch of id.slice(0, 10)) {
    const d = CROCKFORD.indexOf(ch);
    if (d < 0) return null;
    ms = ms * 32 + d;
  }
  return ms;
}

const equal = (a: Uint8Array, b: Uint8Array) => a.byteLength === b.byteLength && Buffer.from(a).equals(Buffer.from(b));

export async function settleStaleConflict(store: StaleConflictStore, copy: string, original: string): Promise<StaleConflictOutcome> {
  const [kept, aside] = await Promise.all([store.stat(original), store.stat(copy)]);
  if (!kept?.version || !aside || kept.size > STALE_CHECK_LIMIT || aside.size > STALE_CHECK_LIMIT) return null;
  const [keptBytes, asideBytes] = await Promise.all([store.read(original), store.read(copy)]);
  if (equal(keptBytes, asideBytes)) return 'equal';

  const commits = await store.commits();
  // Stat'ed one commit at a time, newest first; bytes read once per version, only when the size can match.
  const stats = new Map<number, Promise<Awaited<ReturnType<StaleConflictStore['stat']>>>>();
  const statAt = (i: number) => {
    if (!stats.has(i)) stats.set(i, store.stat(original, commits[i]!.id));
    return stats.get(i)!;
  };
  const bytes = new Map<string, Promise<Uint8Array>>();
  const holds = async (i: number, want: Uint8Array, wantVersion?: string): Promise<boolean> => {
    const v = await statAt(i);
    if (!v?.version || v.size !== want.byteLength) return false;
    if (wantVersion && v.version === wantVersion) return true;
    if (!bytes.has(v.version)) bytes.set(v.version, store.read(original, commits[i]!.id));
    return equal(await bytes.get(v.version)!, want);
  };

  // 1. The run of commits, newest first, at which the path holds the kept text; a merge began it.
  let k = 0;
  while (k < commits.length && (await holds(k, keptBytes, kept.version))) k++;
  if (k === 0 || k === commits.length || commits[k - 1]!.kind !== 'merge') return 'kept';
  // 2. Right before the merge, the path held the copy's text.
  if (!(await holds(k, asideBytes))) return 'kept';
  const displaced = (await statAt(k))!;
  const displacedAt = displaced.version ? ulidMs(displaced.version) : null;
  if (displacedAt === null) return 'kept';
  // 3. The kept text was at the path before that.
  let earlier: Awaited<ReturnType<StaleConflictStore['stat']>> = null;
  for (let i = k + 1; i < commits.length && !earlier; i++) {
    if (await holds(i, keptBytes)) earlier = await statAt(i);
  }
  if (!earlier) return 'kept';
  // 4. The box did not write the old text after the save it displaced.
  // Residual risk: the mtime is the guest's clock and the version time is
  // storage's; a guest clock still behind right after a resume can date a
  // real revert before the save and let it be restored over.
  if (!(kept.mtime < displacedAt || kept.mtime === earlier.mtime)) return 'kept';

  await store.write(original, asideBytes, kept.version);
  return 'restored';
}
