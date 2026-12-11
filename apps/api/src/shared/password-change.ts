/**
 * "Was this credential issued before the person's last password change?"
 *
 * A password change, reset or recovery ends every other session (CASA ASVS
 * 2.2.2). GoTrue deletes the other Supabase sessions; the `auth.users` trigger
 * `revoke_login_credentials_on_password_change` (packages/db/migrations)
 * revokes every Kortix credential that has a row, in the same transaction, and
 * records the time in `kortix.password_changes`.
 *
 * This module serves the credentials that have no row: a stateless cookie or
 * an open socket that carries the time it was issued. One issued before the
 * change is refused: the sandbox preview cookie (`sandbox-proxy/preview-origin.ts`),
 * the App access cookie (`apps/public-proxy-access.ts`) and the Chrome
 * extension socket (`chrome/ws.ts`).
 *
 * Each replica keeps the answer per person for `CACHE_MS`, so a change
 * reaches every replica within that window. A failed read throws and is not
 * kept: the caller decides.
 */
import { eq } from 'drizzle-orm';
import { passwordChanges } from '@kortix/db';
import { db } from './db';
import { isUuid } from './validate';

const CACHE_MS = 30_000;
const CACHE_MAX = 10_000;

// replica-local: a read-through copy of one row per person. An entry lives at
// most CACHE_MS, which bounds how long a password change takes to void this
// replica's stateless credentials.
const cache = new Map<string, { changedAtMs: number | null; readAtMs: number }>();

type Loader = (userId: string) => Promise<Date | null>;

async function readChangedAt(userId: string): Promise<Date | null> {
  const [row] = await db
    .select({ changedAt: passwordChanges.changedAt })
    .from(passwordChanges)
    .where(eq(passwordChanges.userId, userId))
    .limit(1);
  return row?.changedAt ?? null;
}

let loader: Loader = readChangedAt;

/** The person's last password change in epoch milliseconds, or null when none is recorded. Throws when the read fails. */
export async function passwordChangedAtMs(userId: string, nowMs = Date.now()): Promise<number | null> {
  if (!isUuid(userId)) return null;
  const hit = cache.get(userId);
  if (hit && nowMs - hit.readAtMs < CACHE_MS) return hit.changedAtMs;
  const changedAt = await loader(userId);
  const changedAtMs = changedAt ? changedAt.getTime() : null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(userId, { changedAtMs, readAtMs: nowMs });
  return changedAtMs;
}

/**
 * True when a credential `userId` was issued at `issuedAtMs` predates their
 * last password change. A credential that records whole seconds passes
 * `seconds * 1000`, the start of its second: one issued in the second of the
 * change counts as issued before it. It is refused and the client mints a new
 * one, so no credential from before the change survives it. Throws when the
 * read fails.
 */
export async function issuedBeforePasswordChange(userId: string, issuedAtMs: number, nowMs = Date.now()): Promise<boolean> {
  const changedAt = await passwordChangedAtMs(userId, nowMs);
  return changedAt !== null && issuedAtMs < changedAt;
}

/** Test seam: replace the row read (null restores it) and clear the cache. */
export function __setPasswordChangeLoaderForTests(next: Loader | null): void {
  loader = next ?? readChangedAt;
  cache.clear();
}
