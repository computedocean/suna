// The computer link on the preview proxy: the daemon's `/kortix/link` socket.
//
// A person's computer (the computer agent) dials
// `/v1/p/<external id>/8000/kortix/link` with its machine credential,
// `Authorization: Bearer kortix_tnl_…` and `X-Tunnel-Id`, and the daemon's
// ticket in `X-Kortix-Daemon-Ticket`. Nothing rides the URL (CASA ADA 2.1.1).
// That credential is a preview principal on exactly that path and port and
// nowhere else; no other credential reaches that path. The socket is forwarded
// with the signed user context of the machine's owner and the daemon's ticket,
// both in headers (the daemon checks both).
//
// Wire contract: packages/api-contract/src/computer-link.ts.

import { COMPUTER_LINK_PATH } from '@kortix/api-contract/computer-link';
import { KORTIX_DAEMON_TICKET_HEADER } from '@kortix/api-contract/websocket-auth';
import { auditLinkSocket, authorizeComputerLinkSocket } from '../computer-link/service';
import { loadLinkMachine } from '../computer-link/store';
import { logger } from '../lib/logger';
import { bindAuditPrincipal } from '../shared/audit-scope';
import { bearerToken } from '../shared/bearer-token';
import { fingerprintTunnelCredentialHash, isTunnelToken } from '../shared/crypto';
import { errorMessage } from '../shared/error-message';
import { verifyMachineCredential } from '../tunnel/machine-credential';
import { loadSandbox } from './backend';
import { resolvePreviewWsUpstream } from './forward';
import { canonicalProxyPath } from './proxy-path';
import { pathnameOf } from './computer-link-path';
import type { PreviewWsData } from './ws-proxy';

/** The only port the computer credential reaches: the daemon. */
export const COMPUTER_LINK_PORT = 8000;

type Prepared = { ok: true; data: PreviewWsData } | { ok: false; status: number; message: string };

const UNAUTHORIZED = { ok: false, status: 401, message: 'unauthorized' } as const;
/** 90 days without use (tunnel/machine-credential.ts): the person connects the computer again. */
const CREDENTIAL_EXPIRED = { ok: false, status: 401, message: 'this computer was not used for 90 days; connect it again' } as const;
const NOT_THIS_COMPUTER = { ok: false, status: 403, message: "not the session person's computer" } as const;

/** The machine credential of an upgrade request, or null when it carries none. Header only, never a query. */
export function computerCredentialOf(headers: Headers | undefined): { token: string; tunnelId: string | null } | null {
  if (!headers) return null;
  const token = bearerToken(headers.get('authorization'))?.trim();
  if (!token || !isTunnelToken(token)) return null;
  return { token, tunnelId: headers.get('x-tunnel-id') };
}

/**
 * Authenticate and authorize a computer's link socket, then resolve its
 * upstream. 401 for any credential failure, and for the machine credential on
 * any other path or port (as an invalid token). 403 when the machine is valid
 * but this session is not its owner's private session.
 */
export async function prepareComputerLinkUpgrade(input: {
  sandboxId: string;
  port: number;
  remainingPath: string;
  search: string;
  credential: { token: string; tunnelId: string | null };
  /** The daemon's ticket, from `X-Kortix-Daemon-Ticket`. The daemon refuses the link without it. */
  daemonTicket?: string | null;
}): Promise<Prepared> {
  const canonical = canonicalProxyPath(input.remainingPath, true);
  if (input.port !== COMPUTER_LINK_PORT || canonical === null || pathnameOf(canonical) !== COMPUTER_LINK_PATH) {
    return UNAUTHORIZED;
  }
  const verified = await verifyMachineCredential(input.credential.tunnelId, input.credential.token);
  if (!verified.ok) return verified.expired ? CREDENTIAL_EXPIRED : UNAUTHORIZED;
  const { machine } = verified;
  const credentialFingerprint = machine.setupTokenHash ? fingerprintTunnelCredentialHash(machine.setupTokenHash) : null;
  bindAuditPrincipal({
    actorType: 'system',
    actorUserId: null,
    authoritativeSource: 'tunnel_agent',
    authMethod: { kind: 'tunnel_setup_token', tunnel_id: machine.tunnelId },
  });

  const record = await loadSandbox(input.sandboxId);
  if (!record) return NOT_THIS_COMPUTER;
  const session = { sessionId: record.sessionId, projectId: record.projectId, accountId: record.accountId };
  const audit = (outcome: 'success' | 'denied', ownerUserId: string | null, why?: string) =>
    auditLinkSocket({ tunnelId: machine.tunnelId, credentialFingerprint, session, ownerUserId, outcome, why });

  const verdict = await authorizeComputerLinkSocket({ machine, session });
  if (!verdict.ok) {
    await audit('denied', null, verdict.why);
    return NOT_THIS_COMPUTER;
  }

  // The daemon reads its own ticket from a header (below). The URL carries no
  // credential: ws-proxy.ts refuses the upgrade before it gets here.
  const query = new URLSearchParams(input.search);
  for (const own of ['token', 'ticket', 'ws_ticket', 'preview_ticket', 'public_share', 'wake']) query.delete(own);
  const queryString = query.toString() ? `?${query.toString()}` : '';

  // The owner's principal, never sandbox-authored, never session-bound: the
  // sandbox-access and session-visibility gates run for the owner.
  let upstream: Awaited<ReturnType<typeof resolvePreviewWsUpstream>>;
  try {
    upstream = await resolvePreviewWsUpstream({
      sandboxId: input.sandboxId,
      upstreamPort: COMPUTER_LINK_PORT,
      userId: verdict.ownerUserId,
      remainingPath: canonical,
      queryString,
      callerSessionId: null,
      boundCredentialSessionId: null,
      wakeRequested: false,
      sandboxAuthored: false,
    });
  } catch (err) {
    // The same answer the other upgrades give (ws-proxy.ts `resolveUpgradeForPrincipal`).
    logger.warn('[computer-link] upstream resolve failed', { error: errorMessage(err) });
    upstream = { ok: false, status: 502, message: 'failed to resolve sandbox upstream' };
  }
  if (!upstream.ok) {
    await audit('denied', verdict.ownerUserId, `upstream_${upstream.status}`);
    return upstream.status === 403 ? NOT_THIS_COMPUTER : upstream;
  }

  // Re-asked every 60 s while open: the owner's session gate, the machine
  // still paired with the same credential, and the link rule. Any failure
  // closes the link.
  const hash = machine.setupTokenHash;
  const accessCheck = async (): Promise<boolean> => {
    try {
      if (!(await upstream.accessCheck())) return false;
      const current = await loadLinkMachine(machine.tunnelId);
      if (!current || !hash || current.setupTokenHash !== hash) return false;
      return (await authorizeComputerLinkSocket({ machine: current, session })).ok;
    } catch {
      return false;
    }
  };

  await audit('success', verdict.ownerUserId);
  return {
    ok: true,
    data: {
      type: 'preview-ws',
      url: upstream.url,
      headers: input.daemonTicket ? { ...upstream.headers, [KORTIX_DAEMON_TICKET_HEADER]: input.daemonTicket } : upstream.headers,
      ingress: { sandboxId: input.sandboxId, port: COMPUTER_LINK_PORT },
      accessCheck,
      // No `onTerminalInput`: link traffic never keeps the sandbox awake.
    },
  };
}
