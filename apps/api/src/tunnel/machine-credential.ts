/**
 * A machine's own credential: `Authorization: Bearer kortix_tnl_…` plus its
 * tunnel id. Verified exactly as the agent's WebSocket handshake does
 * (`tunnel/index.ts`): the tunnel row is looked up by id FIRST, so a random
 * id never reaches the costly scrypt verifier, then the token is checked
 * against the row's hash. An unpaired machine has no row; a rotated token no
 * longer matches. Both are refused.
 *
 * The setup token stops working 90 days after its last use, the rule of a
 * CLI login (shared/login-idle.ts). A use is its pairing or rotation, a relay
 * handshake, a heartbeat of the open relay socket, or a computer link: a
 * computer that stays online never expires.
 */
import { tunnelConnections } from '@kortix/db';
import { and, eq, gte } from 'drizzle-orm';
import { isTunnelToken, verifySecretKey } from '../shared/crypto';
import { db } from '../shared/db';
import { loginIdleCutoff, loginIdleExpired } from '../shared/login-idle';
import { createLastUsedTracker } from '../shared/throttled-last-used';
import { isUuid } from '../shared/validate';

export type MachineRow = typeof tunnelConnections.$inferSelect;

export type MachineCredential = { ok: true; machine: MachineRow } | { ok: false; expired: boolean };

const INVALID: MachineCredential = { ok: false, expired: false };

/** True when the setup token was last used more than 90 days before `now`. */
export function setupTokenExpired(machine: Pick<MachineRow, 'setupTokenLastUsedAt'>, now = Date.now()): boolean {
  return loginIdleExpired(machine.setupTokenLastUsedAt, now);
}

/**
 * Record a use of the machine's setup token: at most once per 15 min per
 * process, like a CLI login's `last_used_at`. The write never moves an
 * expired token's last use, so a refused machine cannot come back.
 */
export const noteSetupTokenUse = createLastUsedTracker((tunnelId) =>
  db
    .update(tunnelConnections)
    .set({ setupTokenLastUsedAt: new Date() })
    .where(and(eq(tunnelConnections.tunnelId, tunnelId), gte(tunnelConnections.setupTokenLastUsedAt, loginIdleCutoff()))),
);

/** The machine the credential proves, or why not. Never throws; never logs the token. */
export async function verifyMachineCredential(tunnelId: string | null | undefined, token: string | null | undefined): Promise<MachineCredential> {
  if (!tunnelId || !token || !isUuid(tunnelId) || !isTunnelToken(token)) return INVALID;
  try {
    const [machine] = await db.select().from(tunnelConnections).where(eq(tunnelConnections.tunnelId, tunnelId)).limit(1);
    if (!machine?.setupTokenHash || !verifySecretKey(token, machine.setupTokenHash)) return INVALID;
    if (setupTokenExpired(machine)) return { ok: false, expired: true };
    void noteSetupTokenUse(machine.tunnelId);
    return { ok: true, machine };
  } catch {
    return INVALID;
  }
}
