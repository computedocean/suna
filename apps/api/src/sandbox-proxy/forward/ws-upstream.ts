import { sessionSharedThroughSpace } from '../../projects/surface';
import { ingressTargetUrl } from '../../platform/providers/ingress-url';
import { canAccessPreviewSandbox, canAccessSandboxSession, previewAdminMfaRequired } from '../../shared/preview-ownership';
import { ADMIN_MFA_REQUIRED_CODE } from '../../shared/admin-mfa';
import { sessionStreamAccessCheck } from '../../shared/space-access';
import {
  buildSandboxUpstreamHeaders,
  loadSandbox,
  resolveSandboxIngress,
  routeSandboxIngress,
} from '../backend';
import { canonicalProxyPath } from '../proxy-path';
import { carriesSessionData } from '../session-data-ports';
import { isTerminalConnectPath } from '../terminal-input';
import { extendDeadlineOnTerminalInput } from './upstream';
import { resumeAndReloadSandbox, shouldWakeStoppedSandboxForWsAttach } from './wake';

// === WebSocket upstream resolution =============================================
//
// Resolves the upstream WS URL + auth headers for a preview WebSocket. The
// actual upgrade + byte-piping happens at the Bun.serve level (ws-proxy.ts);
// this reuses the exact same ownership gate, service key, and signed
// user-context as the HTTP forwarder so the security posture is identical.

export async function resolvePreviewWsUpstream(opts: {
  sandboxId: string;
  upstreamPort: number;
  userId: string;
  remainingPath: string;
  queryString: string;
  /** The caller's own session when the credential is bound to one, or null for a
   *  principal that is not session-bound. REQUIRED — fail closed, never default. */
  callerSessionId: string | null;
  /** The caller's AGENT/SANDBOX token binding. Only the trigger-session manager
   *  override reads it (connectors/share.ts). REQUIRED, same reasoning. */
  boundCredentialSessionId: string | null;
  /** The client marked this attach as user-initiated (`wake=1`): the panel's
   *  first connect, or "Reconnect now". Automatic backoff retries never set it.
   *  See `shouldWakeStoppedSandboxForWsAttach`. */
  wakeRequested?: boolean;
  /** The credential is a browser session at `aal2` (a WebSocket ticket's or
   *  preview cookie's claim): the only one that may use the platform-admin
   *  override. Absent = read from the current request. */
  adminMfaVerified?: boolean;
  /** The credential is the sandbox's own (`isSandboxAuthored`). Only an explicit
   *  `false` lets terminal input extend the deadline: absent fails closed. */
  sandboxAuthored?: boolean;
}): Promise<
  | {
      ok: true;
      url: string;
      headers: Record<string, string>;
      accessCheck: () => Promise<boolean>;
      /** Set on a person's terminal socket: call it for each input frame. */
      onTerminalInput?: () => void;
    }
  | { ok: false; status: number; message: string }
> {
  const { userId, queryString } = opts;
  let sandboxId = opts.sandboxId;
  // Same single spelling as the HTTP forwarder (`../proxy-path.ts`).
  const remainingPath = canonicalProxyPath(opts.remainingPath, carriesSessionData(opts.upstreamPort));
  if (remainingPath === null) return { ok: false, status: 400, message: 'invalid request path' };
  const callerSessionId = opts.callerSessionId;
  const boundCredentialSessionId = opts.boundCredentialSessionId;

  let record = await loadSandbox(sandboxId);
  if (!record) return { ok: false, status: 404, message: 'sandbox not found' };
  sandboxId = record.externalId;

  const ingressRequest = {
    port: opts.upstreamPort,
    path: remainingPath,
    transport: 'websocket' as const,
  };
  const upstreamPort = routeSandboxIngress(record, ingressRequest).effectivePort;

  if (!(await canAccessPreviewSandbox({ previewSandboxId: sandboxId, userId, adminMfaVerified: opts.adminMfaVerified }))) {
    if (await previewAdminMfaRequired(userId, opts.adminMfaVerified)) {
      return { ok: false, status: 403, message: ADMIN_MFA_REQUIRED_CODE };
    }
    return { ok: false, status: 403, message: 'not authorized' };
  }
  // Both session-data ports carry the conversation — gate on session visibility,
  // not just account membership (see forwardToSandbox). A provider whose
  // ingress passes :4096 through (Daytona did) would leave the PTY/opencode WS
  // leg ungated if this keyed on 8000 alone — the same hole closed on the HTTP
  // side, one function further down the file.
  const { projectId: spaceProjectId, sessionId: spaceSessionId } = record;
  if (
    !(await canAccessSandboxSession({
      sessionId: record.sessionId,
      projectId: record.projectId,
      accountId: record.accountId,
      userId,
      callerSessionId: callerSessionId ?? null,
      boundCredentialSessionId,
      sharedThroughSpace: () => sessionSharedThroughSpace(spaceProjectId, userId, spaceSessionId),
    }))
  ) {
    return {
      ok: false,
      status: 403,
      message: 'not authorized for this session',
    };
  }
  if (record.status !== 'active') {
    // A user-initiated terminal attach resumes a parked box, exactly like a
    // session mutation does on the HTTP path. Without this the socket can only
    // loop: the browser sees 1006, retries, and nothing ever wakes the sandbox.
    if (
      shouldWakeStoppedSandboxForWsAttach(record.status, remainingPath, {
        wakeRequested: opts.wakeRequested === true,
      })
    ) {
      // The resume only CLAIMS the wake: the row stays 'stopped' until the
      // provider confirms the box, which measured 16-31 s locally and ~60 s on
      // dev. Until then this returns 503 and the client dials again; a browser
      // sees each refusal as 1006 and asks `GET /kortix/pty` for the reason.
      record = await resumeAndReloadSandbox(sandboxId, record, '[preview-ws]');
    }
    if (record.status !== 'active') {
      return { ok: false, status: 503, message: `sandbox not ready (status: ${record.status})` };
    }
  }

  const ingress = await resolveSandboxIngress(record, ingressRequest);
  const previewUrl = ingress.url;
  const wsBase = previewUrl
    .replace(/\/$/, '')
    .replace(/^http:/i, 'ws:')
    .replace(/^https:/i, 'wss:');
  const headers = await buildSandboxUpstreamHeaders({
    sandboxId,
    userId,
    serviceKey: record.serviceKey,
    providerHeaders: ingress.headers,
    adminMfaVerified: opts.adminMfaVerified,
  });

  const upstreamUrl = new URL(
    ingressTargetUrl({ url: wsBase, queryToken: ingress.queryToken }, remainingPath + queryString),
  );
  // The signed user context rides `X-Kortix-User-Context` only, never the
  // query (CASA ADA 2.1.1): Platinum's edge forwards client headers on a
  // WebSocket upgrade (platinum #3509, 2026-11-18).
  for (const [key, value] of Object.entries(ingress.websocket?.queryDefaults ?? {})) {
    if (!upstreamUrl.searchParams.has(key)) upstreamUrl.searchParams.set(key, value);
  }

  // The socket re-checks the same session gate while it is open, with the
  // shared stream rules: no query in a project without a
  // private channel, and a failed read closes only a private channel's session.
  const accessCheck = sessionStreamAccessCheck(record.projectId, record.sessionId, () =>
    canAccessSandboxSession({
      sessionId: record.sessionId,
      projectId: record.projectId,
      accountId: record.accountId,
      userId,
      callerSessionId: callerSessionId ?? null,
      boundCredentialSessionId,
      sharedThroughSpace: () => sessionSharedThroughSpace(record.projectId, userId, record.sessionId),
    }),
  );
  // A person typing in the terminal keeps the box, as a person using its
  // preview does. The sandbox's own credential never extends its own deadline,
  // and no other socket path counts: an app socket can send frames on a timer.
  const onTerminalInput =
    opts.sandboxAuthored === false && isTerminalConnectPath(remainingPath)
      ? () => extendDeadlineOnTerminalInput(sandboxId)
      : undefined;
  return { ok: true, url: upstreamUrl.toString(), headers, accessCheck, onTerminalInput };
}
