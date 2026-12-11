/**
 * The agent rule gate: every request an agent session makes to the Kortix API
 * is decided by its operation's rules before the handler runs
 * (`iam/kortix-rules.ts`). People, personal tokens and workspace keys are not
 * gated here; their IAM role decides in the handler, as it does for agents.
 *
 * Called by the auth middleware right after it accepts a session token, so it
 * covers every authenticated route, wherever its auth is mounted.
 *
 * Allow returns nothing. Block throws a coded 403. Ask hands the request to
 * the connector gateway as a `kortix` call and returns its answer: 202 with
 * the execution id while a person decides; the result when one already did.
 */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { CallResult } from '../connectors/gateway';
import { loadPlatformConnectorRules, loadProjectPoliciesFor } from '../connectors/project-policies';
import type { Policy } from '../connectors/policy';
import { config } from '../config';
import {
  type AgentBoundary,
  CONFIG_LEVEL_WRITE_OPERATIONS,
  KORTIX_CONNECTOR_SLUG,
  type KortixRuleDecision,
  decideKortixOperation,
  decideListOnly,
  isKortixPolicy,
} from '../iam/kortix-rules';
import { type Operation, operationById, pathParams, requestOperation } from '../shared/operation-registry';
import { enforcedSessionTrust } from '../iam/enforced-session-trust';
import { loadedProjectMetadata } from '../feature-flags/for-project';
import { resolveFeatureFlag } from '../feature-flags/registry';
import { agentListAllows, agentPolicySet } from '../iam/agent-scope';
import type { AgentGrant } from '@kortix/db';
import { isHumanOnlyAction } from '@kortix/shared/workspace-actions';
import { getAgentGrant } from './agent-scope';
import { getRequestOnBehalfOf } from './on-behalf-of';

/** What the agent tells the approver about a held call (the gateway's `approval_context`). */
export const APPROVAL_CONTEXT_HEADER = 'x-kortix-approval-context';

/**
 * True for a credential that acts as an agent: the token every agent session
 * holds, a workspace key that acts as an agent, and any other token that
 * carries an agent's grant (an older scoped agent token has no session). Each
 * runs under the agent's rules; a person's own token and a bot's key do not.
 * Handlers no longer re-check an agent's list (`assertAgentScope` moved here),
 * so every credential with a grant must pass this gate.
 */
function isAgentRequest(c: Context): boolean {
  if (c.get('authType') === 'pat' && Boolean(c.get('sessionId'))) return true;
  return Boolean(getAgentGrant(c)?.agent);
}

const isJson = (c: Context) => (c.req.header('content-type') ?? '').toLowerCase().includes('application/json');

/**
 * The request's arguments for rules with conditions: the body's keys, then
 * the query and path parameters, which win (a body key never stands in for a
 * parameter). The same view as the gateway's `kortixRuleArgs`. The body is
 * read whatever its content type says; null when one is there but is not a
 * JSON object, so a conditional rule applies as if it matched.
 */
async function requestArgs(c: Context, routePath: string): Promise<Record<string, unknown> | null> {
  const body = await boundaryArgs(c, routePath);
  if (body === null) return null;
  return { ...body, ...c.req.query(), ...pathParams(routePath, c.req.path) };
}

/**
 * What the handler reads, for the boundary: the body and the path
 * parameters, which win. Never the query string: a `?agent=` the handler
 * ignores must not name whose config the write changes. The body is read
 * whatever its content type says (a handler may parse a `text/plain` body as
 * JSON). null: a body that is there but is not a JSON object, which the
 * boundary reads as configuring any agent.
 */
async function boundaryArgs(c: Context, routePath: string): Promise<Record<string, unknown> | null> {
  const params = pathParams(routePath, c.req.path);
  const method = c.req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return params;
  // The body itself, not its headers: an HTTP/2 or in-process request carries
  // one with neither `content-length` nor `transfer-encoding`.
  const length = c.req.header('content-length');
  const hasBody = c.req.raw.body !== null && length !== '0';
  if (!hasBody) return params;
  const parsed = await c.req.json().catch(() => undefined);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return { ...(parsed as Record<string, unknown>), ...params };
}

/** The same request as `kortix` connector tool arguments: its parameters, and its JSON body as `body`. */
async function toolArgs(c: Context, routePath: string, operation: Operation): Promise<Record<string, unknown>> {
  const declared = operationById(operation.id);
  const params = pathParams(routePath, c.req.path);
  const query = c.req.query();
  const args: Record<string, unknown> = {};
  for (const p of declared?.parameters ?? []) {
    const value = p.in === 'path' ? params[p.name] : query[p.name];
    if (value !== undefined) args[p.name] = value;
  }
  if (declared?.body && isJson(c)) {
    const body = await c.req.json().catch(() => undefined);
    if (body !== undefined) args.body = body;
  }
  return args;
}

function json403(body: Record<string, unknown>, message: string): HTTPException {
  return new HTTPException(403, {
    message,
    res: new Response(JSON.stringify(body), { status: 403, headers: { 'content-type': 'application/json' } }),
  });
}

/**
 * People-only operations whose own route already refuses an agent with a code
 * clients read: the gate answers with that same body, so nothing changes for
 * them (the approvals view renders APPROVAL_REQUIRES_HUMAN as its own message).
 */
const CHANNEL_PERSON_STEP = {
  // projects/routes/project-spaces.ts SESSION_BOUND_CALLER
  error: "A person creates, joins or changes the visibility of a channel, in the channel list. A session changes a channel's name, description, agents and members for its person.",
  code: 'session_bound_caller',
};
const SPACE_PERSON_STEP = {
  // projects/routes/session-groups.ts SESSION_BOUND_CALLER
  error: 'A person shares or deletes a space, on its page. A session cannot.',
  code: 'session_bound_caller',
};
const PERSON_DECIDES_MESSAGES = { error: "Only the session's person decides who may message it", code: 'person_only' };
// projects/lib/bots/imessage.ts refuseSession
const IMESSAGE_PAIRING_PERSON = { error: 'A pairing is made by a person, not by a session.', code: 'bot_forbidden' };
// projects/routes/session-browser.ts personSession
const SESSION_BROWSER_PERSON = { error: 'Only a person watches or takes over a session’s browser.', code: 'session_browser_people_only' };
const PEOPLE_ONLY_REFUSALS: Record<string, { error: string; code?: string }> = {
  'approvals.resolve': {
    error: "This approval waits for a person: the session's launcher or a project manager approves or denies it.",
    code: 'APPROVAL_REQUIRES_HUMAN',
  },
  'spaces.create': CHANNEL_PERSON_STEP,
  'spaces.join': CHANNEL_PERSON_STEP,
  'session_groups.delete': SPACE_PERSON_STEP,
  'session_groups.sharing.set': SPACE_PERSON_STEP,
  // projects/routes/project-memory.ts
  'sessions.memory_usage.get': { error: 'Agents read and write memory as files in their /drives mounts.', code: 'use_files' },
  // projects/routes/peer-messages.ts, mode `person`
  'sessions.inbound.set': PERSON_DECIDES_MESSAGES,
  'sessions.peer_messages.approve': PERSON_DECIDES_MESSAGES,
  'sessions.peer_messages.deny': PERSON_DECIDES_MESSAGES,
  'bots.imessage.pairing.create': IMESSAGE_PAIRING_PERSON,
  'bots.imessage.handles.list': IMESSAGE_PAIRING_PERSON,
  'bots.imessage.handles.remove': IMESSAGE_PAIRING_PERSON,
  // projects/routes/session-asks.ts
  'asks.answer': { error: 'This ask waits for a person: the person the session works for answers it.', code: 'ASK_REQUIRES_HUMAN' },
  // projects/routes/session-browser.ts: the panel routes and the browser-defaults write
  'sessions.browser.get': SESSION_BROWSER_PERSON,
  'sessions.browser.live_url.create': SESSION_BROWSER_PERSON,
  'sessions.browser.takeover': SESSION_BROWSER_PERSON,
  'sessions.browser.release': SESSION_BROWSER_PERSON,
  'browser_defaults.set': { error: 'Only a person changes the workspace’s browser defaults.', code: 'session_browser_people_only' },
  // connectors/share.ts TURN_SHARE_AGENT_ERROR: the route answers it with no code.
  'sessions.turns.share.set': {
    error: "Publishing a response to the public web is the person's decision: the session owner or a project manager publishes it with Share on the response.",
  },
};

function refusal(operation: Operation, decision: KortixRuleDecision, boundary?: AgentBoundary): HTTPException {
  const known = decision.source === 'exposure' ? PEOPLE_ONLY_REFUSALS[operation.id] : undefined;
  if (known) return json403({ ...known, operation: operation.id }, known.error);
  const code =
    decision.source === 'exposure'
      ? 'operation_not_for_agents'
      : decision.source === 'agent_permissions'
        ? 'agent_scope_insufficient'
        : decision.source === 'untrusted'
          ? 'untrusted_session'
          : decision.source === 'boundary'
            ? 'agent_boundary'
            : 'policy_block';
  const message =
    decision.source === 'exposure'
      ? `"${operation.id}" is for people only. Ask a person in the workspace to do it.`
      : decision.source === 'untrusted'
        ? `This session read a message from someone outside the workspace, so it may not run "${operation.id}". A person in the workspace can do it.`
        : decision.source === 'boundary'
          ? boundary?.kind === 'call'
            ? `This agent may not call that agent ("${operation.id}")${boundary.unattended ? ': it runs with no person behind it' : ''}. A person can allow it under "Call other agents" on the agent's Kortix page.`
            : `This agent may not configure that agent ("${operation.id}"). A person can allow it under "Configure other agents" on the agent's Kortix page.`
        : decision.source === 'agent_permissions'
        ? `This agent may not run "${operation.id}" (action "${operation.action}"): its Kortix API access does not include it. A person turns it on, or adds the action to its kortix_permissions, on the agent's Kortix API page.`
        : `A rule blocks "${operation.id}" for agents${decision.rule ? ` (match "${decision.rule.match}")` : ''}.`;
  return json403(
    { error: true, status: 403, code, operation: operation.id, action: operation.action, source: decision.source, message },
    message,
  );
}

/** The gateway's answer to a held or run `kortix` call, as this route's response. */
function gatewayAnswer(operation: Operation, result: CallResult): Response {
  if (result.status === 'pending_approval') {
    return Response.json(
      {
        ok: false,
        status: 'pending_approval',
        operation: operation.id,
        reason: result.reason,
        execution_id: result.executionId ?? null,
        approval_url: result.approvalUrl ?? null,
        approval_summary: result.approvalSummary ?? null,
        approval_instructions: result.approvalInstructions ?? null,
        // Kortix runs the call after approval; the caller must not repeat it.
        ...(result.runsOnApproval ? { runs_on_approval: true } : {}),
      },
      { status: 202 },
    );
  }
  if (result.status === 'ok') {
    if (result.upstreamError) {
      throw json403(
        { error: true, status: 403, code: 'approved_call_failed', operation: operation.id, message: result.upstreamError },
        result.upstreamError,
      );
    }
    // A person approved this exact call before: the gateway ran it, as this caller.
    const ran = (result.data ?? {}) as { status?: number; data?: unknown };
    return Response.json(ran.data ?? null, { status: typeof ran.status === 'number' ? ran.status : 200 });
  }
  const reason = typeof result.reason === 'string' ? result.reason : 'policy_block';
  const detail = 'message' in result && typeof result.message === 'string' ? result.message : '';
  const message = detail || `"${operation.id}" was refused: ${reason}.`;
  throw json403({ error: true, status: 403, code: reason, operation: operation.id, action: operation.action, message }, message);
}

/**
 * "Ask": hand the request to the connector gateway as a `kortix` call. The
 * gateway decides it again with the same rules, holds it, posts the approval
 * card and answers with the execution id; after approval it runs the call
 * once, as this caller, and resumes the session.
 */
async function askThroughGateway(c: Context, operation: Operation, routePath: string): Promise<Response> {
  // Loaded on the ask path only: auth stays free of the connector stack.
  const [{ resolvePrincipal }, { makeDbGatewayDeps }, { handleCall }, { callPolicySetOf }, { withPlatformConnector }] =
    await Promise.all([
      import('../connectors/http-principal'),
      import('../connectors/db-deps-gateway'),
      import('../connectors/gateway'),
      import('../connectors/principal-access'),
      import('../connectors/kortix-agent/ensure'),
    ]);
  // Resolving the principal reconciles the agent's grant from kortix.yaml: a
  // repository that cannot be read leaves the call unheld, never run.
  const principal = await resolvePrincipal(c).catch(() => {
    const message = `"${operation.id}" needs a person's approval, and Kortix could not hold it now. Try again shortly.`;
    throw new HTTPException(503, {
      message,
      res: new Response(JSON.stringify({ error: true, status: 503, code: 'approval_unavailable', operation: operation.id, message, retryable: true }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': '10' },
      }),
    });
  });
  if (!principal) {
    const message = `"${operation.id}" needs a person to approve it, and this caller cannot hold a call.`;
    throw json403({ error: true, status: 403, code: 'approval_required', operation: operation.id, message }, message);
  }
  const args = await toolArgs(c, routePath, operation);
  const call = () =>
    handleCall(makeDbGatewayDeps(principal), {
      projectId: principal.projectId,
      accountId: principal.accountId,
      subject: principal.subject,
      sessionId: principal.sessionId,
      actingTokenId: principal.tokenId ?? null,
      connectorSlug: KORTIX_CONNECTOR_SLUG,
      actionPath: operation.id,
      args,
      approvalExecutionId: null,
      approvalContext: c.req.header(APPROVAL_CONTEXT_HEADER) ?? null,
      policySet: callPolicySetOf(principal, KORTIX_CONNECTOR_SLUG),
      // The grant this gate decided with, so the gateway's decision is the gate's.
      agentGrant: getAgentGrant(c),
    });
  return gatewayAnswer(operation, await withPlatformConnector(principal.projectId, principal.accountId, KORTIX_CONNECTOR_SLUG, call));
}

/**
 * The agents a write configures or calls, for the boundary. Loaded on first
 * use: the target readers (manifest, runtime triggers) are a large graph that
 * every request through auth would otherwise load.
 */
async function boundaryOf(operationId: string, caller: string, c: Context, path: string, projectId: string | null): Promise<AgentBoundary | undefined> {
  const { agentBoundaryKind, agentBoundaryTargets } = await import('../projects/surface');
  const kind = agentBoundaryKind(operationId);
  if (!kind) return undefined;
  const args = await boundaryArgs(c, path);
  const resolved = args ? await agentBoundaryTargets(operationId, args, projectId) : { kind, targets: ['*'] };
  if (!resolved) return undefined;
  // No person behind the request (a trigger run, an agent's workspace key): it
  // calls another agent only where a person allowed it.
  const unattended = resolved.kind === 'call' && getRequestOnBehalfOf(c) === null;
  return { caller, ...resolved, ...(unattended ? { unattended } : {}) };
}

/**
 * Whether the agent's config grants decide this config write instead of its
 * list (Drive-style Access Plan A2.3): the operation is one of
 * `CONFIG_LEVEL_WRITE_OPERATIONS`, the list leaves its action out but is not
 * Off, and the workspace is seeded (`path_access` on and `path_access_seed`
 * set). It runs no statement: it reads the project metadata only when the
 * request has loaded it already (the session trust check,
 * iam/enforced-session-trust.ts). A key outside a session has not loaded it,
 * so its list decides, as on a workspace that is not seeded.
 */
async function pathWritesByLevel(operation: Operation, grant: AgentGrant | null, projectId: string | null): Promise<boolean> {
  if (!CONFIG_LEVEL_WRITE_OPERATIONS.has(operation.id)) return false;
  if (!projectId || !grant || !Array.isArray(grant.permissions) || grant.permissions.length === 0) return false;
  if (agentListAllows(grant, operation.action)) return false;
  const loaded = loadedProjectMetadata(projectId);
  if (!loaded) return false;
  const metadata = await loaded;
  if (metadata === undefined || !resolveFeatureFlag(metadata, 'path_access')) return false;
  const { pathAccessSeedOf } = await import('../iam/path-access');
  return pathAccessSeedOf(metadata) !== null;
}

/** Decide the request: nothing for allow, a Response for ask, a thrown 403 for block. */
export async function gateAgentOperation(c: Context): Promise<Response | undefined> {
  if (!isAgentRequest(c)) return undefined;
  const matched = requestOperation(c);
  if (!matched) return undefined;
  const { operation, path } = matched;
  // An internal operation is the platform's own RPC (the sandbox daemon reading
  // its config release, the turn stream, a secret broker), not an agent tool:
  // its handler checks the credential, as before the gate existed.
  if (operation.exposure === 'internal') return undefined;
  // A people-only credential or money action (HUMAN_ONLY): the IAM wall in
  // the handler refuses it with its own answer (`agent_human_only_action`), as before the gate.
  if (operation.exposure === 'human' && isHumanOnlyAction(operation.action)) return undefined;
  const projectId = (c.get('tokenProjectId') as string | undefined) ?? null;
  const grant = getAgentGrant(c);
  if (config.KORTIX_AGENT_RULES === false) {
    // The kill switch: the checks from before the rules, and nothing read from the database.
    const listOnly = decideListOnly(operation, grant);
    c.set('operation', operation);
    if (listOnly.action === 'always_run') return undefined;
    throw refusal(operation, listOnly);
  }
  // The same rules the gateway reads for a call through the `kortix`
  // connector, so the rules page, the gateway and a direct call agree.
  const setName = agentPolicySet(grant, KORTIX_CONNECTOR_SLUG);
  const [stored, own, trust] = await Promise.all([
    projectId ? loadProjectPoliciesFor(projectId) : Promise.resolve([] as Policy[]),
    projectId
      ? loadPlatformConnectorRules(projectId, KORTIX_CONNECTOR_SLUG, setName, grant?.agent ?? null)
      : Promise.resolve({ connectorPolicies: [] as Policy[], setPolicies: setName ? null : undefined }),
    // A key outside a session read no outside message: it acts with the agent's own trust.
    c.get('sessionId') ? enforcedSessionTrust(projectId, c.get('sessionId') as string) : Promise.resolve('principal' as const),
  ]);
  const projectPolicies = stored.filter(isKortixPolicy);
  const conditional = [...projectPolicies, ...own.connectorPolicies, ...(own.setPolicies ?? [])].some(
    (p) => (p.conditions?.length ?? 0) > 0 || p.conditionsInvalid,
  );
  // Whose config this write changes: its own, or another agent's (projects/lib/agent-boundary-targets.ts).
  const boundary = grant?.agent ? await boundaryOf(operation.id, grant.agent, c, path, projectId) : undefined;
  const byLevel = await pathWritesByLevel(operation, grant, projectId);
  const decision = decideKortixOperation({
    operation,
    grant,
    projectPolicies,
    setPolicies: own.setPolicies,
    connectorPolicies: own.connectorPolicies,
    trust,
    ...(boundary ? { boundary } : {}),
    ...(byLevel ? { pathWritesByLevel: true } : {}),
    ...(conditional ? await (async () => {
      const args = await requestArgs(c, path);
      return args ? { args, argsAvailable: true } : { argsAvailable: false };
    })() : {}),
  });
  c.set('operation', operation);
  if (decision.action === 'always_run') return undefined;
  if (decision.action === 'require_approval') return askThroughGateway(c, operation, path);
  throw refusal(operation, decision, boundary);
}
