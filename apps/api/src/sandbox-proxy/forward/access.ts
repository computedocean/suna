import { sessionSharedThroughSpace } from '../../projects/surface';
import { HTTPException } from 'hono/http-exception';
import {
  DEAD_CREDENTIAL_BURST_SUPPRESSED,
  PREVIEW_SANDBOX_DENIED_MESSAGE,
} from '../../shared/dead-credential-log';
import { logWindowDecision, logWindowWarnDecision } from '../../shared/log-window';
import { PROJECT_ACTIONS, authorize } from '../../iam';
import { actorForUser } from '../../iam/actor';
import { logger } from '../../lib/logger';
import { setContextField } from '../../lib/request-context';
import {
  canAccessPreviewSandbox,
  canAccessSandboxSession,
  previewAdminMfaRequired,
  takeSessionAccessRefusal,
} from '../../shared/preview-ownership';
import { adminMfaRequiredError } from '../../shared/admin-mfa';
import type { SandboxRecord } from '../backend';
import { DEFAULT_AGENT_SENTINEL, jsonProxyError } from '../pre-prompt-env-sync';
import { classifyRuntimeRequest, stripInBoxProxyPrefix } from '../runtime-request';
import { carriesSessionData } from '../session-data-ports';
import { refusesNonComputerLink } from '../computer-link-path';
import { viewModeOn } from '../../config-releases/view-mode';

// Who may reach a sandbox through the proxy: the caller's access kind, the
// account/session ownership gates, the platform-only control paths that are
// refused outright, and the agent-switch authorization on a turn start.

export type PreviewProxyAccess =
  | {
      kind: 'principal';
      userId: string;
      /** The caller's own session when the credential is bound to one (a sandbox
       *  token). Kortix-as-a-Backend shares ONE userId across every end-user, so
       *  this is what separates them. Null means a non-session-bound principal.
       *  REQUIRED so a new entry point cannot silently omit it and fail open. */
      callerSessionId: string | null;
      /** The caller's AGENT/SANDBOX token binding — `callerKortixSessionId(c)`,
       *  never the raw `c.get('sessionId')`. Only the trigger-session manager
       *  override reads it (see connectors/share.ts). REQUIRED for the same
       *  reason as the two fields around it. */
      boundCredentialSessionId: string | null;
      /** True when the SANDBOX ITSELF authored this request (it holds a
       *  credential that produces a perfectly valid principal). Such a request
       *  may never extend the box's deadline — that is the self-renewal this
       *  design exists to delete. REQUIRED, same reasoning as callerSessionId:
       *  a new entry point must not be able to omit it and fail open. */
      sandboxAuthored: boolean;
      /** `userId` is a person starting turns directly through this proxy: a
       *  turn start binds the session token to them (`bindSessionTurnIdentity`).
       *  Set only by the direct client routes. Absent = keep the token's
       *  identity (server-side delivery binds in `continueSession`). */
      bindTurnIdentity?: boolean;
      /** The caller's agent grant holds `project.session.start` (no grant: true), so a
       *  session token reads the workspace files and log of a session it may message.
       *  Absent = false: it only ever widens a read. */
      agentMayMessage?: boolean;
      /** The credential is a browser session at `aal2`, the only one that may
       *  use the platform-admin override (CASA ASVS 3.3.1): a preview cookie or
       *  WebSocket ticket says so in its claim. Absent = read from the current
       *  request (`requestAdminMfaVerified`), which is false for every token. */
      adminMfaVerified?: boolean;
    }
  | { kind: 'public_share' };

export function principalUserId(access: PreviewProxyAccess): string {
  return access.kind === 'principal' ? access.userId : '';
}

/**
 * Ship one `[preview] session access refused` line through the shared
 * log-noise throttle (shared/dead-credential-log.ts); responses are never
 * throttled — every refused request still 403s and still lands in the
 * request-completion logs for exact accounting. A session-bound client
 * polling a designed-refused surface emitted one warn per request: 416 lines
 * in 14 h from ONE client against one box, 5.88x the pattern's baseline
 * (KRTX-4683). First line per window ships; the next window's line carries
 * `suppressed`; severity follows the window's volume (KRTX-4454) so designed
 * churn ships at info and cannot keep a 0-baseline warn pattern alive for the
 * infra sweep, while a client hammering the gate stays warn.
 */
export function reportSessionAccessRefusal(payload: Record<string, unknown>, now = Date.now()): void {
  const message = '[preview] session access refused';
  const { log, suppressed } = logWindowDecision(message, now);
  if (!log) return;
  const fields = { ...payload, suppressed };
  // The escalation shares the hourly warn cap of the other burst-band sites
  // (logWindowWarnDecision): a grind hour cannot ship every window's line at
  // warn and re-trip the infra-sweep's 10/h new-warn-pattern bar (KRTX-4674).
  if (suppressed >= DEAD_CREDENTIAL_BURST_SUPPRESSED && logWindowWarnDecision(message, now)) logger.warn(message, fields);
  else logger.info(message, fields);
}

/**
 * Bind the provider-facing sandbox identifier to its canonical Kortix scope.
 * The request audit middleware runs after the proxy handler returns and reads
 * this request-local context. Without this binding, `/v1/p/...` activity is
 * present only in the account log and disappears from project/session history.
 */
export function bindSandboxRequestContext(
  record: { accountId: string; projectId: string; sessionId: string },
  sandboxId: string,
): void {
  setContextField('accountId', record.accountId);
  setContextField('projectId', record.projectId);
  setContextField('sessionId', record.sessionId);
  setContextField('sandboxId', sandboxId);
}

/**
 * Account-membership gate for a principal: throws 403 when the caller may not
 * reach this box, `admin_mfa_required` when only a platform admin's TOTP
 * step-up would admit them.
 */
export async function assertPreviewSandboxAccess(
  access: PreviewProxyAccess,
  sandboxId: string,
  userId: string,
  record: SandboxRecord,
): Promise<void> {
  if (access.kind !== 'principal') return;
  const allowed = await canAccessPreviewSandbox({
    previewSandboxId: sandboxId,
    userId,
    sandbox: { sandboxId: record.sandboxId, accountId: record.accountId, projectId: record.projectId },
    adminMfaVerified: access.adminMfaVerified,
  });
  if (!allowed) {
    if (await previewAdminMfaRequired(userId, access.adminMfaVerified)) throw adminMfaRequiredError();
    throw new HTTPException(403, {
      message: `${PREVIEW_SANDBOX_DENIED_MESSAGE}, userId: ${userId}, sandboxId: ${sandboxId}`,
    });
  }
}

/**
 * The session-visibility gate, then the two control paths no proxied caller may
 * reach. Throws 403 for a session the caller may not see; returns the refusal
 * response for a blocked control path; null when the request may continue.
 */
export async function refuseSessionOrControlAccess(input: {
  access: PreviewProxyAccess;
  record: SandboxRecord;
  sandboxId: string;
  userId: string;
  callerSessionId: string | null;
  boundCredentialSessionId: string | null;
  upstreamPort: number;
  remainingPath: string;
  queryString: string;
  origin: string;
  method: string;
}): Promise<Response | null> {
  const { access, record, sandboxId, userId, callerSessionId, boundCredentialSessionId, upstreamPort, remainingPath, queryString, origin, method } = input;
  // A session token reads the session log and the workspace files of a session
  // that spawned it, or of one it may message (`kortix sessions log|cp|files`):
  // the REST read routes allow both, so this gate must too. A read only; every
  // write, prompt and control request stays strict.
  const spawnAncestorRead =
    boundCredentialSessionId !== null &&
    (isSessionLogRead(upstreamPort, method, remainingPath) || isWorkspaceFileRead(upstreamPort, method, remainingPath))
      ? async () => {
          const surface = await import('../../projects/surface');
          if (await surface.isSpawnAncestor(record.projectId, boundCredentialSessionId, record.sessionId)) return true;
          return surface.sessionTokenMayMessage({
            userId,
            accountId: record.accountId,
            projectId: record.projectId,
            sessionId: record.sessionId,
            agentMayPrompt: access.kind === 'principal' && access.agentMayMessage === true,
            boundCredentialSessionId,
          });
        }
      : undefined;
  // Every port serves this session: the daemon its conversation + owner-synced
  // secrets, a dev server or 3211 its workspace. Gate on SESSION visibility (mirrors loadVisibleSession on the
  // REST side), not just account membership — closes the window where a member
  // whose access was revoked/downgraded replays captured ids on the data path.
  if (
    access.kind === 'principal' &&
    !(await canAccessSandboxSession({
      sessionId: record.sessionId,
      projectId: record.projectId,
      accountId: record.accountId,
      userId,
      callerSessionId: callerSessionId ?? null,
      boundCredentialSessionId,
      spawnAncestorRead,
      sharedThroughSpace: () => sessionSharedThroughSpace(record.projectId, userId, record.sessionId),
    }))
  ) {
    // Name the branch. See `takeSessionAccessRefusal`: six branches can refuse
    // here and the constant message named none of them, which is why 6,970
    // server-side delivery refusals in 48h were undiagnosable.
    const refusal = takeSessionAccessRefusal({
      sessionId: record.sessionId,
      userId,
      callerSessionId: callerSessionId ?? null,
      boundCredentialSessionId,
      spawnAncestorRead,
    });
    reportSessionAccessRefusal({
      userId,
      port: upstreamPort,
      ...(refusal ?? {
        sessionId: record.sessionId,
        projectId: record.projectId,
        detail: 'no recorded verdict (served from the visibility cache)',
      }),
    });
    throw new HTTPException(403, {
      message: 'Not authorized to access this session',
    });
  }
  // /kortix/env is a platform-only control endpoint that writes the sandbox's
  // live secret env. The API reaches it server-to-server (postEnvToDaemon),
  // never through this user-facing proxy — block it so an account member can't
  // inject arbitrary env into a sandbox by POSTing /v1/p/<id>/8000/kortix/env.
  if (carriesSessionData(upstreamPort) && /^\/kortix\/env(?:$|[/?#])/.test(remainingPath)) {
    return jsonProxyError({ error: 'not found' }, 404, origin);
  }
  // /kortix/link is a person's computer's socket, opened only by its machine
  // credential on the WebSocket edge (computer-link-socket.ts). No HTTP caller
  // and no other credential reaches it.
  if (refusesNonComputerLink(upstreamPort, remainingPath)) {
    return jsonProxyError({ error: 'only a computer may link' }, 403, origin);
  }
  // `/kortix/refresh?base=1` force-resets the session's branch onto the base tip
  // — `git checkout -B <branch> <sha>`, where the branch IS the session id — so
  // it discards every commit the session made and deletes the files they added.
  //
  // The path itself must stay open: the SDK's `restart` mode is a plain
  // `/kortix/refresh`, and users legitimately reach it. Only the destructive
  // flag is refused, and refused HERE because this is the layer that knows the
  // request came from a user at all. No API path sends the flag any more; an
  // older daemon that still honors it must never get it from a user.
  //
  // The daemon enforces this independently (it also demands the stripped
  // service-call header) — a destructive primitive should not depend on a remote
  // allowlist staying correct.
  // An ask exists so the agent yields to a person: the box's own credential
  // never decides one here, as `POST /asks/:askId/answer` refuses it. Without
  // this the proxy also records the agent's reply as decided by the launcher.
  if (access.kind === 'principal' && access.sandboxAuthored && isProxiedAskDecision(upstreamPort, method, remainingPath)) {
    return jsonProxyError({ error: "This ask waits for a person: the person the session works for answers it.", code: 'ASK_REQUIRES_HUMAN' }, 403, origin);
  }
  if (isProxiedBaseReset(upstreamPort, remainingPath, queryString)) {
    console.warn(`[PREVIEW] Refused base=1 branch reset on ${sandboxId} from a proxied caller`);
    return jsonProxyError(
      {
        error: 'base reset is not available through the sandbox proxy',
        code: 'BASE_RESET_FORBIDDEN',
      },
      403,
      origin,
    );
  }
  return null;
}

/**
 * Is this a read of the box's session log (`GET /kortix/runtime/log`, or one message of it)?
 *
 * Daemon port (8000) only: 4096/4097 are an old OpenCode box's own server, which this
 * rule never covered. Matches the path as sent, never the `/proxy/{port}`-stripped one: kortixd pipes
 * `/proxy/<any port>/…` to that user port, so stripping would call a read of a
 * user's own dev server a log read.
 */
/**
 * Does this request only read the session's workspace files: a `GET` or `HEAD`
 * of the daemon's `/file` (list, content, raw, status) or `/find` routes? The
 * path is the canonical one (`canonicalProxyPath`), so an encoded spelling
 * cannot pass for a read.
 */
export function isWorkspaceFileRead(upstreamPort: number, method: string, remainingPath: string): boolean {
  const verb = method.toUpperCase();
  if ((verb !== 'GET' && verb !== 'HEAD') || upstreamPort !== 8000) return false;
  return /^\/(?:file(?:\/(?:content|raw|status))?|find(?:\/file)?)\/?$/.test(remainingPath.split('?')[0]!);
}

export function isSessionLogRead(upstreamPort: number, method: string, remainingPath: string): boolean {
  if (method !== 'GET' || upstreamPort !== 8000) return false;
  return /^\/kortix\/runtime\/log(?:\/messages\/[^/?#]+)?\/?$/.test(remainingPath);
}

/**
 * Does this request decide an ask on the session runtime: a permission reply, a
 * question reply or dismissal, or the session grants (`*` allows every call)?
 */
export function isProxiedAskDecision(upstreamPort: number, method: string, remainingPath: string): boolean {
  if (!carriesSessionData(upstreamPort)) return false;
  const kind = classifyRuntimeRequest(method, remainingPath).kind;
  if (kind === 'permission-reply' || kind === 'question-answer') return true;
  return method.toUpperCase() === 'PUT' && /^\/kortix\/runtime\/sessions\/[^/?#]+\/grants\/?$/.test(stripInBoxProxyPrefix(remainingPath));
}

/**
 * Is this a proxied attempt at the daemon's DESTRUCTIVE branch reset?
 *
 * `/kortix/refresh?base=1` runs `git checkout -B <branch> <sha>` in the box, and
 * the branch IS the session id — so it discards every commit the session made
 * and deletes the files they added. No API path sends the flag any more; an
 * older daemon that still honors it must never get it from a user.
 *
 * The PATH stays open on purpose: a plain `/kortix/refresh` is the SDK's
 * `restart` mode and users legitimately reach it. Only the flag is refused.
 *
 * Pure + exported so the gate is unit-tested without provisioning a box — the
 * same reason `shouldAutoResumeStoppedSandbox` is.
 */
export function isProxiedBaseReset(
  upstreamPort: number,
  remainingPath: string,
  queryString: string,
): boolean {
  if (!carriesSessionData(upstreamPort)) return false;
  // Strip the in-box `/proxy/{port}` prefix, as the connector gate does — a
  // request that reaches the daemon that way is the same request.
  const path = stripInBoxProxyPrefix(remainingPath);
  if (!/^\/kortix\/refresh(?:$|[/?#])/.test(path)) return false;
  return new URLSearchParams(queryString).get('base') === '1';
}

/**
 * May this caller run the agent this prompt names? Response to refuse, or null.
 *
 * Hoisted out of the forward loop so it runs BEFORE the connector gate. The
 * connector gate reads the requested agent's manifest, and a caller who may not
 * run agent B must not learn which connectors B requires by naming it — the
 * refusal list carries connector ids, names and strategies.
 *
 * Running it here also fixes a defect it had where it sat: below
 * `claimPromptDelivery`, so a 403 burned the Idempotency-Key and the retry after
 * being granted access came back as a silent duplicate.
 */
export async function agentSwitchRefusal(
  record: { accountId: string; projectId: string; agentName?: string | null },
  requestedAgent: string | null,
  userId: string | undefined,
  sandboxId: string,
  origin?: string,
): Promise<Response | null> {
  const sessionAgent = record.agentName ?? DEFAULT_AGENT_SENTINEL;
  if (!isConcreteAgentSwitch(requestedAgent, sessionAgent)) return null;
  const switchedToAgent = requestedAgent as string;
  if (!userId) {
    // A switch is an authorization decision and there is no principal to decide
    // about — a share-token forward, say. Refuse rather than run another agent
    // on nobody's authority.
    return jsonProxyError(
      {
        error: `You don't have permission to run the agent '${switchedToAgent}'.`,
        code: 'AGENT_NOT_AUTHORIZED',
        requested_agent: switchedToAgent,
      },
      403,
      origin,
    );
  }

  // No Hono context here — this runs inside the proxy forward loop, whose only
  // identity is the resolved `userId`. The question is an OBJECT-grant one
  // ("is this agent scoped to you"), which no credential can widen, so the
  // role-only actor is the same authority this call already had.
  const verdict = await authorize(
    actorForUser(userId, record.accountId),
    PROJECT_ACTIONS.PROJECT_AGENT_READ,
    {
      type: 'project',
      id: record.projectId,
      resource: { type: 'agent', id: switchedToAgent },
    },
  );
  if (verdict.allowed) return null;
  console.warn(
    `[PREVIEW] Refused prompt on ${sandboxId}: caller may not run agent '${switchedToAgent}' (${verdict.reason})`,
  );
  return jsonProxyError(
    {
      error: `You don't have permission to run the agent '${switchedToAgent}'.`,
      code: 'AGENT_NOT_AUTHORIZED',
      requested_agent: switchedToAgent,
    },
    403,
    origin,
  );
}

/**
 * The `409 agent_switch_needs_new_session` of a turn start that switches a
 * view-mode session to another agent (OQ2 / AD32,
 * `AGENT_SWITCH_NEEDS_NEW_SESSION` in config-releases/view.ts), or null.
 * Every prompt delivery to a box passes here: the inbox drain
 * (`postPrompt`), a client's own turn start, and the box's own. `project` is
 * the row the undeclared-agent check read for this switch: none, no switch.
 * View mode is read off its metadata, so outside it this answers null with
 * no query and no import.
 */
export async function viewSwitchRefusal(
  project: { manifestPath?: string | null; metadata?: unknown } | undefined,
  record: { projectId: string; agentName?: string | null },
  requestedAgent: string | null,
  origin?: string,
): Promise<Response | null> {
  if (!project || !requestedAgent || !viewModeOn(project)) return null;
  const { viewAgentSwitchRefusal } = await import('../../config-releases/view');
  const refusal = await viewAgentSwitchRefusal({ projectId: record.projectId, manifestPath: project.manifestPath, metadata: project.metadata }, record.agentName ?? null, requestedAgent, 'turn');
  return refusal ? jsonProxyError({ ...refusal, requested_agent: requestedAgent }, 409, origin) : null;
}

// A concrete agent different from the session's own is a SWITCH: authorize it
// exactly like the legacy `default` path below. The legacy `default` sentinel
// is non-binding: clients can echo a resolved default before the session's
// agent has loaded, so that path still requires agent authorization.
function isConcreteAgentSwitch(requestedAgent: string | null, sessionAgent: string): boolean {
  if (!requestedAgent) return false;
  // Asking for the sentinel is asking for "this session's own agent" — never a
  // switch, and there is no concrete agent to authorize.
  if (requestedAgent === DEFAULT_AGENT_SENTINEL) return false;
  // NOTE: there is deliberately NO `sessionAgent === DEFAULT_AGENT_SENTINEL`
  // carve-out here. There used to be, and it was an authorization bypass
  // (CWE-863): the body's `agent` is only stripped when the REQUESTED agent is
  // the sentinel (see the `bodyWithoutPromptAgent` call site), so a
  // `default`-bound session naming a CONCRETE agent really did run that agent
  // and really did have the token re-minted to its connector/Kortix-CLI grant —
  // while skipping the `project.agent.read` check entirely. Anyone who could
  // use a default-bound session could therefore run any agent in the project.
  //
  // The carve-out was written for the old 409 refusal, where it was right: the
  // client resolves "the default" to a concrete name for display and echoes it
  // back, and refusing that ordinary echo 409'd every new session. It is wrong
  // for an authorization check. Authorizing the echo is correct and cheap — the
  // caller genuinely is asking to run that agent, and a member entitled to it
  // passes exactly as they do on the concrete-to-concrete path.
  return requestedAgent !== sessionAgent;
}

/**
 * The agent boundary for a turn a sandbox's own credential starts through this
 * proxy: running another agent there (a body that switches agent, or another
 * session's turn) is a call, decided as the API decides it (`@call`,
 * `@call.<name>`; Block by default with no person behind the caller's token).
 * Response to refuse, or null. Turns a person starts are not an agent's call.
 */
export async function agentCallRefusal(
  access: PreviewProxyAccess,
  record: { projectId: string; sessionId: string; agentName?: string | null },
  requestedAgent: string | null,
  origin?: string,
): Promise<Response | null> {
  if (access.kind !== 'principal' || !access.sandboxAuthored || !access.callerSessionId) return null;
  const sessionAgent = record.agentName ?? DEFAULT_AGENT_SENTINEL;
  const switched = isConcreteAgentSwitch(requestedAgent, sessionAgent);
  const sameSession = access.callerSessionId === record.sessionId;
  if (sameSession && !switched) return null;
  const [{ db }, { accountTokens, readStoredAgentGrant }, { and, eq, isNull }, { decideAgentBoundaryFor }, { resolveHandlerAgent, loadProjectRow }] =
    await Promise.all([
      import('../../shared/db'),
      import('@kortix/db'),
      import('drizzle-orm'),
      import('../../connectors/project-policies'),
      import('../../projects/surface'),
    ]);
  const [token] = await db
    .select({ projectId: accountTokens.projectId, agentGrant: accountTokens.agentGrant, onBehalfOfUserId: accountTokens.onBehalfOfUserId })
    .from(accountTokens)
    .where(and(eq(accountTokens.sessionId, access.callerSessionId), eq(accountTokens.status, 'active'), isNull(accountTokens.revokedAt)))
    .limit(1);
  const grant = token ? readStoredAgentGrant(token.agentGrant) : null;
  if (!token?.projectId || !grant?.agent) return null;
  let target = switched ? (requestedAgent as string) : sessionAgent;
  if (target === DEFAULT_AGENT_SENTINEL) {
    const row = await loadProjectRow(record.projectId);
    target = row ? await resolveHandlerAgent(row as never, 'default') : '*';
  }
  // Another workspace's agent by name could match a rule here for a different agent: any agent.
  const targets = record.projectId === token.projectId ? [target] : ['*'];
  const decided = await decideAgentBoundaryFor(token.projectId, grant, targets, { unattended: token.onBehalfOfUserId === null });
  if (decided.action === 'always_run') return null;
  return jsonProxyError(
    {
      error: `This agent may not call the agent '${target}'. A person can allow it under "Call other agents" on the agent's page.`,
      code: 'agent_boundary',
      requested_agent: target,
    },
    403,
    origin,
  );
}
