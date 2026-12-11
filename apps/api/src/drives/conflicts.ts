// Conflict copies on drives. When two writers change one file of a drive at
// once, storage keeps both: the other version lands beside the original as
// "<name> (conflict <date> <time>)<ext>". Storage reports only some of these
// (a merge's side commit); copies made inside a sandbox arrive as plain new
// files. So the scanner reads the drive itself: whenever a drive's head moved,
// it lists the drive and records every conflict copy it finds, and closes the
// record once the copy is gone.

import { logger } from '../lib/logger';
import { driveConflicts, drives, sessionSandboxes } from '@kortix/db';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { db } from '../shared/db';
import { conflictOriginal } from './access';
import { createDriveBackoff } from './backoff';
import { noteDriveIndexDue } from './search-index/due';
import { DRIVE_MOUNTS_METADATA_KEY, type DriveRow, driveVolume, recordedDriveMounts, refreshDriveNotes } from './service';
import { settleStaleConflict, type StaleConflictOutcome, type StaleConflictStore } from './stale-conflict';
import {
  DriveStorageError,
  type DriveVolume,
  getDriveVolume,
  isKortixInternalPath,
  isMissingVolume,
  listVolumeCommits,
  listVolumeFiles,
  readVolumeFile,
  removeVolumeFile,
  statVolumeFile,
  writeVolumeFile,
} from './volumes';

/** Drives written through the API lately: scanned even when no session mounts them. */
// replica-local: a hint for the scanner on this replica. The scanner also
// scans every drive a session mounts, so only conflicts made by API writes
// alone through another replica wait for a write or a mount seen here.
const recentWrites = new Map<string, number>();
const RECENT_MS = 15 * 60_000;

export function noteDriveWrite(driveId: string): void {
  noteDriveIndexDue(driveId);
  recentWrites.set(driveId, Date.now());
  if (recentWrites.size > 5_000) {
    const cutoff = Date.now() - RECENT_MS;
    for (const [id, at] of recentWrites) if (at < cutoff) recentWrites.delete(id);
  }
}

/** Drives worth a scan now: mounted by a running session, or written through the API lately. */
export async function activeDriveIds(): Promise<string[]> {
  const ids = new Set<string>();
  const cutoff = Date.now() - RECENT_MS;
  for (const [id, at] of recentWrites) {
    if (at >= cutoff) ids.add(id);
    else recentWrites.delete(id);
  }
  const rows = await db
    .select({ metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.status, 'active'), sql`${sessionSandboxes.metadata} ? ${DRIVE_MOUNTS_METADATA_KEY}`));
  for (const r of rows) for (const m of recordedDriveMounts(r.metadata)) ids.add(m.driveId);
  return [...ids];
}

/**
 * Scan one drive when its head moved since the last scan. Returns the
 * conflict copies it found for the first time.
 */
export async function scanDriveConflicts(drive: DriveRow): Promise<string[]> {
  if (!drive.platinumVolumeId) return [];
  let head: string | null;
  try {
    const info = await getDriveVolume(driveVolume(drive), AbortSignal.timeout(5_000));
    // A shared volume is live: nothing merges, so storage makes no conflict
    // copy to find, and a conflict found while it was a block volume can no
    // longer be resolved by a merge. Close the open ones (their copies stay as
    // ordinary files), or they would stay open forever.
    if (info.type === 'sharedfs') {
      await closeOpenConflicts(drive.driveId);
      return [];
    }
    head = info.head_commit_id ?? null;
  } catch (err) {
    if (isMissingVolume(err)) return [];
    throw err;
  }
  if (head && head === drive.conflictScanHead) return [];
  const entries = await listVolumeFiles(driveVolume(drive), '/', true, AbortSignal.timeout(30_000));
  const found = new Map<string, string>();
  for (const e of entries) {
    if (isKortixInternalPath(e.path)) continue;
    const original = conflictOriginal(e.path);
    if (original) found.set(e.path, original);
  }
  const open = await db
    .select({ path: driveConflicts.path, resolvedAt: driveConflicts.resolvedAt })
    .from(driveConflicts)
    .where(eq(driveConflicts.driveId, drive.driveId));
  const known = new Map(open.map((r) => [r.path, r.resolvedAt]));
  // New copies first: they are the ones the old-version check is for. A copy
  // known and closed (a duplicate, or one whose remove failed) is back on the
  // list after every head move and is never checked again.
  const candidates = [...found.keys()]
    .filter((p) => !known.has(p) || known.get(p) !== null)
    .sort((a, b) => Number(known.has(a)) - Number(known.has(b)));
  const now = new Date();
  const sizes = new Map(entries.map((e) => [e.path, Number(e.size ?? -1)]));
  const fresh: string[] = [];
  const stale = staleConflictCheck(drive);
  // A new copy past the check budget gets no row: the scan head stays where
  // it was, so the next pass lists it again and checks it.
  let deferred = false;
  for (const path of candidates) {
    // A merge that kept an old version a box sent back (a box that woke with
    // its stale copy, drives/stale-conflict.ts): the newer text in the copy
    // goes back to the path and the copy goes. Recorded closed.
    const settled = known.has(path) ? null : await stale.settle(path, found.get(path)!);
    if (settled === 'deferred') {
      deferred = true;
      continue;
    }
    if (settled === 'restored') {
      await db
        .insert(driveConflicts)
        .values({ driveId: drive.driveId, path, originalPath: found.get(path)!, resolvedAt: now })
        .onConflictDoUpdate({
          target: [driveConflicts.driveId, driveConflicts.path],
          set: { resolvedAt: now, detectedAt: now, originalPath: found.get(path)! },
        });
      continue;
    }
    // A copy byte-for-byte equal to the version kept at the path loses
    // nothing: storage can leave several for one race. Record it closed so
    // nobody is asked to resolve a duplicate.
    const redundant =
      settled === 'equal' || (settled !== 'kept' && (await sameBytes(driveVolume(drive), path, found.get(path)!, sizes).catch(() => false)));
    if (!redundant) fresh.push(path);
    // New, or back after it was resolved: a new conflict, so a dismissal of the old one no longer applies.
    await db
      .insert(driveConflicts)
      .values({ driveId: drive.driveId, path, originalPath: found.get(path)!, resolvedAt: redundant ? now : null })
      .onConflictDoUpdate({
        target: [driveConflicts.driveId, driveConflicts.path],
        set: {
          resolvedAt: redundant ? now : null,
          dismissedAt: null,
          dismissedBy: null,
          detectedAt: now,
          originalPath: found.get(path)!,
        },
      });
  }
  const gone = [...known.entries()].filter(([path, resolvedAt]) => resolvedAt === null && !found.has(path)).map(([p]) => p);
  if (gone.length) {
    await db
      .update(driveConflicts)
      .set({ resolvedAt: now })
      .where(and(eq(driveConflicts.driveId, drive.driveId), inArray(driveConflicts.path, gone), isNull(driveConflicts.resolvedAt)));
  }
  if (!deferred) await db.update(drives).set({ conflictScanHead: head }).where(eq(drives.driveId, drive.driveId));
  return fresh;
}

/** How many head-line commits the old-version check reads back: a case older than this stays a conflict copy. */
const STALE_CHECK_COMMITS = 100;
/** How many new conflict copies one scan of a drive checks for an old version; the rest wait for the next pass. */
const STALE_CHECKS_PER_SCAN = 3;
/** A path restored this recently is not restored again: two writers that keep sending text back stay a conflict for a person. */
const RESTORE_GUARD_MS = 10 * 60_000;
// replica-local: a loop guard on this replica. A scan on another replica may
// restore a path once more inside the window; the guard only stops a loop.
const restoredAt = new Map<string, number>();

/**
 * The old-version check for one scan of one drive: the head line is fetched
 * once, at most {@link STALE_CHECKS_PER_SCAN} copies are checked (the rest
 * answer `deferred`, for the next pass), and a path
 * restored in the last {@link RESTORE_GUARD_MS} is not restored again. Never
 * throws: a failed check is today's conflict copy (null).
 */
function staleConflictCheck(drive: DriveRow): { settle(copy: string, original: string): Promise<StaleConflictOutcome | 'deferred'> } {
  const volume = driveVolume(drive);
  let commits: ReturnType<StaleConflictStore['commits']> | null = null;
  const store: StaleConflictStore = {
    commits: () => (commits ??= listVolumeCommits(volume, STALE_CHECK_COMMITS).then((cs) => cs.filter((c) => c.kind !== 'init'))),
    stat: async (path, at) => {
      try {
        const st = await statVolumeFile(volume, path, at);
        return st.type === 'file' ? { version: st.version, size: st.size, mtime: st.mtime } : null;
      } catch (err) {
        if (err instanceof DriveStorageError && err.status === 404) return null;
        throw err;
      }
    },
    read: async (path, at) => new Uint8Array(await (await readVolumeFile(volume, path, undefined, at)).arrayBuffer()),
    // Platinum's one-file PUT takes no `on_behalf_of` / `message` (only the
    // block upload plan and /restore do): the restore shows in History as an
    // API save, and the log line below says why.
    write: async (path, bytes, ifMatch) => {
      await writeVolumeFile(volume, path, new Uint8Array(bytes), { overwrite: true, ifMatch });
    },
  };
  let budget = STALE_CHECKS_PER_SCAN;
  return {
    async settle(copy, original) {
      const key = `${drive.driveId}\0${original}`;
      const last = restoredAt.get(key);
      if (last !== undefined && Date.now() - last < RESTORE_GUARD_MS) {
        logger.info(`[drives] a merge on drive ${drive.driveId} kept an old version again within 10 min of a restore; left as a conflict copy`);
        return null;
      }
      if (budget <= 0) return 'deferred';
      budget--;
      let outcome: StaleConflictOutcome;
      try {
        outcome = await settleStaleConflict(store, copy, original);
      } catch (err) {
        logger.warn(`[drives] checking a conflict copy on drive ${drive.driveId} for an old version failed:`, {
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
      if (outcome !== 'restored') return outcome;
      restoredAt.set(key, Date.now());
      if (restoredAt.size > 5_000) {
        for (const [k, at] of restoredAt) if (Date.now() - at >= RESTORE_GUARD_MS) restoredAt.delete(k);
      }
      noteDriveWrite(drive.driveId);
      logger.info(`[drives] restored after a stale merge on drive ${drive.driveId}: the newer save is back at its path`);
      // The copy now holds the path's bytes. Removed with one retry; a copy
      // that stays is a duplicate, closed all the same.
      for (let attempt = 1; ; attempt++) {
        try {
          await removeVolumeFile(volume, copy, false);
          break;
        } catch (err) {
          if (attempt < 2) continue;
          logger.warn(`[drives] restored after a stale merge on drive ${drive.driveId}, but removing the conflict copy failed; it stays as a duplicate:`, {
            error: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }
      return 'restored';
    },
  };
}

/** Close every open conflict of a drive. One indexed UPDATE; nothing to do once they are closed. */
async function closeOpenConflicts(driveId: string): Promise<void> {
  await db
    .update(driveConflicts)
    .set({ resolvedAt: new Date() })
    .where(and(eq(driveConflicts.driveId, driveId), isNull(driveConflicts.resolvedAt)));
}

const SAME_BYTES_LIMIT = 4 * 1024 * 1024;

/** Whether a conflict copy holds exactly the bytes of the file it was made from (small files only). */
async function sameBytes(volume: DriveVolume, copy: string, original: string, sizes: Map<string, number>): Promise<boolean> {
  const a = sizes.get(copy);
  const b = sizes.get(original);
  if (a === undefined || b === undefined || a !== b || a < 0 || a > SAME_BYTES_LIMIT) return false;
  const [x, y] = await Promise.all([readVolumeFile(volume, copy), readVolumeFile(volume, original)]);
  const [bx, by] = await Promise.all([x.arrayBuffer(), y.arrayBuffer()]);
  return Buffer.from(bx).equals(Buffer.from(by));
}

/** Sessions whose running sandbox mounts one of these drives. */
async function sessionsMounting(driveIds: string[]): Promise<string[]> {
  if (!driveIds.length) return [];
  const rows = await db
    .select({ sessionId: sessionSandboxes.sessionId, metadata: sessionSandboxes.metadata })
    .from(sessionSandboxes)
    .where(and(eq(sessionSandboxes.status, 'active'), isNotNull(sessionSandboxes.externalId)));
  const wanted = new Set(driveIds);
  return rows.filter((r) => recordedDriveMounts(r.metadata).some((m) => wanted.has(m.driveId))).map((r) => r.sessionId);
}

let scanning = false;

/** A drive whose scan failed waits this long (doubling) before it is scanned again. */
const SCAN_BACKOFF_MAX_MS = 30 * 60_000;
const scanBackoff = createDriveBackoff(SCAN_BACKOFF_MAX_MS);

/** One pass over the active drives; new conflicts update the notes file of every session that mounts the drive. */
export async function runConflictScan(): Promise<void> {
  if (scanning) return;
  scanning = true;
  try {
    const ids = await activeDriveIds();
    if (!ids.length) return;
    const waiting = scanBackoff.waiting();
    const rows = (await db.select().from(drives).where(inArray(drives.driveId, ids))).filter(
      (d) => !waiting.has(d.driveId),
    );
    const changed: string[] = [];
    let i = 0;
    const worker = async () => {
      while (i < rows.length) {
        const drive = rows[i++]!;
        try {
          const fresh = await scanDriveConflicts(drive);
          scanBackoff.ok(drive.driveId);
          if (fresh.length) {
            changed.push(drive.driveId);
            logger.info(`[drives] ${fresh.length} new conflict copy(ies) on drive ${drive.driveId}`);
          }
        } catch (err) {
          const { firstFailure } = scanBackoff.fail(drive.driveId, err);
          if (firstFailure)
            logger.warn(`[drives] conflict scan of ${drive.driveId} failed:`, { error: err instanceof Error ? err.message : String(err) });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
    for (const sessionId of await sessionsMounting(changed)) void refreshDriveNotes(sessionId);
  } finally {
    scanning = false;
  }
}
