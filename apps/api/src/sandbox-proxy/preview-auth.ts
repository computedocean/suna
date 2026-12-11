/**
 * Unified preview-token authentication.
 *
 * The preview proxy is reached three ways and each historically grew its own
 * token validator: the Hono `combinedAuth` middleware (path-based HTTP), the
 * subdomain handler, and the WebSocket upgrade. The latter two had drifted —
 * the subdomain path rejected CLI PATs and service-account tokens, the WS path
 * rejected service-account tokens — so the *same* credential could open one
 * edge of the proxy and be refused at another.
 *
 * This module is the single source of truth for "does this bare token grant
 * access to this sandbox", used by every NON-Hono edge (subdomain + WS). It
 * accepts exactly the set `combinedAuth` accepts for preview routes:
 *   - CLI Personal Access Tokens (kortix_pat_…)  → the minting user's id; a
 *     project-scoped one only for a sandbox of that project
 *     (`enforceTokenProjectScope`'s rule)
 *   - Service-account tokens       (kortix_sa_…)  → the service-account id
 *   - OAuth access tokens (kortix_oat_…, `kortix` scope) → the granting user's id
 *   - Kortix API/sandbox tokens    (kortix_…)     → the owning account id
 *   - Supabase JWTs                               → the user's id
 * and enforces sandbox ownership via `canAccessPreviewSandbox`.
 *
 * Returns the resolved *principal id* (the value callers thread through as the
 * downstream `userId` for signing X-Kortix-User-Context), or null on any
 * failure — callers respond 401.
 */

import { isKortixToken, isAccountToken, isServiceAccountToken } from '../shared/crypto';
import { validateSecretKey } from '../repositories/api-keys';
import { validateAccountToken } from '../repositories/account-tokens';
import { validateServiceAccountToken } from '../repositories/service-accounts';
import { isOAuthAccessToken, OAUTH_SCOPE_KORTIX, validateOAuthAccessToken } from '../oauth/access-token';
import { decodeSupabaseJwtPayload, verifySupabaseJwt } from '../shared/jwt-verify';
import { isInconclusiveVerifyFailure } from '../shared/jwt-verify-outcome';
import { getSupabase } from '../shared/supabase';
import { canAccessPreviewSandbox, previewAdminMfaRequired, resolveSandboxProjectId } from '../shared/preview-ownership';
import { bindAuditPrincipal } from '../shared/audit-scope';
import { previewActorFields } from './preview-audit';
import type { PreviewPrincipalKind } from './preview-session';
import { bearerToken } from '../shared/bearer-token';

async function sandboxBelongsToProject(sandboxId: string, projectId: string): Promise<boolean> {
  const sandboxProjectId = await resolveSandboxProjectId(sandboxId);
  return sandboxProjectId !== null && sandboxProjectId === projectId;
}

/**
 * Validate `token` and, if it grants access to `sandboxId`, return the
 * principal id to forward downstream. Returns null on any failure (invalid
 * token, or valid token without access to this sandbox).
 */
export interface PreviewPrincipal {
  /** The principal's id (user, service account, or account for a kortix key). */
  userId: string;
  /**
   * The session this credential is BOUND to, when it is a sandbox token. Null
   * for a laptop CLI PAT, a service account, or a JWT. Kortix-as-a-Backend
   * shares one `created_by` across every end-user, so this is the only thing
   * that distinguishes one end-user's sandbox from another's.
   */
  sessionId: string | null;
  /** What `userId` is. An account API key's `userId` is an ACCOUNT id. */
  principalKind: PreviewPrincipalKind;
  /**
   * The credential is the sandbox's own: a session-bound token or a sandbox
   * key. Such a caller never extends its own deadline.
   */
  sandboxAuthored: boolean;
  /**
   * The credential is a browser session at `aal2`: the only one that may use
   * the platform-admin override (CASA ASVS 3.3.1). False for every token. A
   * preview cookie and a WebSocket ticket minted for this principal carry it.
   */
  adminMfaVerified: boolean;
}

/** Why a preview credential was refused: `admin_mfa_required` names the TOTP step-up. */
export type PreviewPrincipalRefusal = 'unauthorized' | 'admin_mfa_required';

export type PreviewPrincipalResult = { principal: PreviewPrincipal } | { refusal: PreviewPrincipalRefusal };

/**
 * Admit `principal` when its account may reach the sandbox. A refusal of a
 * platform admin without a browser session at aal2 says `admin_mfa_required`:
 * only the TOTP step-up would admit them.
 */
async function admit(sandboxId: string, principal: PreviewPrincipal, byAccount = false): Promise<PreviewPrincipalResult> {
  const allowed = byAccount
    ? await canAccessPreviewSandbox({ previewSandboxId: sandboxId, accountId: principal.userId })
    : await canAccessPreviewSandbox({ previewSandboxId: sandboxId, userId: principal.userId, adminMfaVerified: principal.adminMfaVerified });
  if (allowed) return { principal };
  if (principal.principalKind === 'user' && (await previewAdminMfaRequired(principal.userId, principal.adminMfaVerified))) {
    return { refusal: 'admin_mfa_required' };
  }
  return UNAUTHORIZED;
}

const UNAUTHORIZED: PreviewPrincipalResult = { refusal: 'unauthorized' };

/**
 * Authenticate a preview credential (PAT, service-account token, account API
 * key, or Supabase JWT) for one sandbox, and return the principal it proves
 * with the session the credential is bound to.
 */
export async function authenticatePreviewPrincipalDetailed(
  token: string | null | undefined,
  sandboxId: string,
): Promise<PreviewPrincipal | null> {
  const result = await authenticatePreviewPrincipalResult(token, sandboxId);
  return 'principal' in result ? result.principal : null;
}

/**
 * The same check, with the reason for a refusal: a JSON route answers
 * `admin_mfa_required` to a platform admin who has not passed TOTP.
 */
export async function authenticatePreviewPrincipalResult(
  token: string | null | undefined,
  sandboxId: string,
): Promise<PreviewPrincipalResult> {
  if (!token) return UNAUTHORIZED;
  try {
    // CLI Personal Access Token — carries the minting user's real id, and for a
    // SANDBOX token also the session it was minted for.
    if (isAccountToken(token)) {
      const r = await validateAccountToken(token);
      if (!r.isValid || !r.userId) return UNAUTHORIZED;
      // Name the caller now, before the ownership check can refuse it.
      bindAuditPrincipal(
        previewActorFields({
          kind: 'user',
          principalId: r.userId,
          sandboxAuthored: r.sessionId != null,
          method: 'account_token',
          callerSessionId: r.sessionId ?? null,
        }),
      );
      // A project-scoped token reaches only sandboxes of its own project — the
      // same rule `enforceTokenProjectScope` applies on the Hono path form. A
      // lookup miss or another project refuses.
      if (r.projectId && !(await sandboxBelongsToProject(sandboxId, r.projectId))) return UNAUTHORIZED;
      // A token carries no second factor: never the platform-admin override.
      return admit(sandboxId, {
        userId: r.userId,
        sessionId: r.sessionId ?? null,
        principalKind: 'user',
        sandboxAuthored: r.sessionId != null,
        adminMfaVerified: false,
      });
    }

    // Service-account token — a non-human IAM principal (synthetic id).
    if (isServiceAccountToken(token)) {
      const r = await validateServiceAccountToken(token);
      if (!r.isValid || !r.serviceAccountId) return UNAUTHORIZED;
      bindAuditPrincipal(
        previewActorFields({
          kind: 'service_account',
          principalId: r.serviceAccountId,
          sandboxAuthored: false,
          method: 'service_account',
        }),
      );
      return admit(sandboxId, {
        userId: r.serviceAccountId,
        sessionId: null,
        principalKind: 'service_account',
        sandboxAuthored: false,
        adminMfaVerified: false,
      });
    }

    // OAuth access token (kortix_oat_…) — an App acting as its viewer, or a
    // "Sign in with Kortix" client. Same rule as combinedAuth: only the
    // `kortix` scope makes it a credential. Before this branch it fell into the
    // API-key lookup below and every WebSocket or preview-subdomain request
    // answered 401 while `/v1/p/...` over HTTP accepted the same token.
    if (isOAuthAccessToken(token)) {
      const r = await validateOAuthAccessToken(token);
      if (!r.isValid || !r.userId || !r.scopes?.includes(OAUTH_SCOPE_KORTIX)) return UNAUTHORIZED;
      bindAuditPrincipal(
        previewActorFields({ kind: 'user', principalId: r.userId, sandboxAuthored: false, method: 'oauth' }),
      );
      // A workspace-bound token reaches only sandboxes of its workspace, as a workspace key.
      if (r.boundWorkspaceId && !(await sandboxBelongsToProject(sandboxId, r.boundWorkspaceId))) return UNAUTHORIZED;
      return admit(sandboxId, {
        userId: r.userId,
        sessionId: null,
        principalKind: 'user',
        sandboxAuthored: false,
        adminMfaVerified: false,
      });
    }

    // Kortix API / sandbox token — ownership is checked against the account.
    if (isKortixToken(token)) {
      const r = await validateSecretKey(token);
      if (!r.isValid || !r.accountId) return UNAUTHORIZED;
      bindAuditPrincipal(
        previewActorFields({
          kind: 'account',
          principalId: r.accountId,
          // A sandbox key is the sandbox itself calling its own preview.
          sandboxAuthored: r.type === 'sandbox',
          method: r.type === 'sandbox' ? 'sandbox_token' : 'api_key',
        }),
      );
      return admit(
        sandboxId,
        { userId: r.accountId, sessionId: null, principalKind: 'account', sandboxAuthored: r.type === 'sandbox', adminMfaVerified: false },
        true,
      );
    }

    // Supabase JWT — fast local verify, network fallback when the local
    // verifier cannot reach a verdict. Route on the SAME predicate as both auth
    // middlewares: a hand-listed reason set here once omitted
    // `unsupported-alg:HS256`, so every preview origin answered "Sign in" to a
    // valid legacy-signed session while `/v1/p/...` served it.
    const local = await verifySupabaseJwt(token);
    if (local.ok) {
      bindAuditPrincipal(
        previewActorFields({ kind: 'user', principalId: local.userId, sandboxAuthored: false, method: 'jwt' }),
      );
      const adminMfaVerified = local.payload?.aal === 'aal2';
      return admit(sandboxId, {
        userId: local.userId,
        sessionId: null,
        principalKind: 'user',
        sandboxAuthored: false,
        adminMfaVerified,
      });
    }
    if (!isInconclusiveVerifyFailure(local.reason)) return UNAUTHORIZED;

    const supabase = getSupabase();
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return UNAUTHORIZED;
    bindAuditPrincipal(
      previewActorFields({ kind: 'user', principalId: user.id, sandboxAuthored: false, method: 'jwt' }),
    );
    // The network verified the token; its own claims carry the level.
    const adminMfaVerified = decodeSupabaseJwtPayload(token)?.aal === 'aal2';
    return admit(sandboxId, {
      userId: user.id,
      sessionId: null,
      principalKind: 'user',
      sandboxAuthored: false,
      adminMfaVerified,
    });
  } catch (err) {
    console.warn('[preview-auth] token validation error:', (err as Error)?.message || err);
    return UNAUTHORIZED;
  }
}

/**
 * Extract the candidate token from a preview request, in priority order:
 * Authorization: Bearer → X-Kortix-Token → __preview_session cookie.
 * Mirrors the order used by `combinedAuth` for preview routes.
 *
 * Never a query parameter (CASA ADA 2.1.1): a session token in a URL reaches
 * access logs and history. A browser opens a preview with the one-time
 * `?preview_ticket=` instead (`preview-origin.ts`), and the origin still strips
 * a stray `?token=` so it never reaches the sandbox app.
 */
export function extractPreviewToken(req: Request, _url: URL): string | null {
  const authHeader = req.headers.get('Authorization');
  const bearer = bearerToken(authHeader);
  if (bearer !== null) return bearer;
  const ktHeader = req.headers.get('X-Kortix-Token');
  if (ktHeader) return ktHeader;
  const cookieHeader = req.headers.get('Cookie') || '';
  const m = cookieHeader.match(/(?:^|;\s*)__preview_session=([^;]+)/);
  if (m) {
    try {
      return decodeURIComponent(m[1]);
    } catch (err) {
      if (!(err instanceof URIError)) throw err;
    }
  }
  return null;
}
