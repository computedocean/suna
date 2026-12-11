/**
 * A credential a person mints by signing a device in stops working 90 days
 * after its last use: one in use stays signed in, an abandoned one stops
 * working (CASA ASVS 2.2.1). One rule, three credentials:
 *   - a CLI login: its `expires_at` moves out on each use (cli/device-grants.ts);
 *   - a Capture device a person paired (capture/devices.ts `deviceTokenExpired`);
 *   - a connected computer's setup token (tunnel/machine-credential.ts).
 * Keys a person creates on purpose (API keys, workspace keys, agent keys) and
 * IT-enrolled Capture devices keep their own lifecycle.
 */
export const LOGIN_IDLE_DAYS = 90;

const LOGIN_IDLE_MS = LOGIN_IDLE_DAYS * 86_400_000;

/** The oldest last use that still works at `now`. */
export function loginIdleCutoff(now = Date.now()): Date {
  return new Date(now - LOGIN_IDLE_MS);
}

/** True when `lastUsedAt` is more than 90 days before `now`. */
export function loginIdleExpired(lastUsedAt: Date, now = Date.now()): boolean {
  return lastUsedAt.getTime() < now - LOGIN_IDLE_MS;
}
