/**
 * The agent rules on the Kortix API: one decision per operation, allow, ask
 * or block, for every request an agent session makes. The `kortix` connector
 * is a connector like every other, so its rules use the connector rule engine
 * (`connectors/policy.ts`) with the operation id as the action path.
 *
 * Order (first answer wins):
 *   1. exposure `human`: block. An operation for people only.
 *   1b. the session is untrusted (shared/session-trust.ts): the untrusted
 *      rules, which no workspace rule can loosen.
 *   1c. a HUMAN_ONLY action (minting a credential, paying, deleting the
 *      workspace): always ask a person. A workspace rule can block it, never
 *      allow it; the approved run passes authorize's HUMAN_ONLY wall.
 *   2. the agent's policy set on `kortix`; else its `kortix_permissions`
 *      list read as rules (allow a listed action, block every other one)
 *      together with the `kortix` connector's base rules, the stricter
 *      answer winning; else the base rules alone.
 *   3. the default: a workspace administration write asks, anything else
 *      runs. The IAM role (the ceiling) still decides in the handler.
 *   4. project `policies:` that name `kortix.` (`kortix.secrets.*`) only
 *      tighten: their Block or Ask applies over 2 and 3, their Allow is
 *      ignored. kortix.yaml is a file agents write, so a rule there never
 *      loosens what an agent may do. A pattern that does not name `kortix`
 *      (`*`, `*.delete*`) is about the other connectors and does not apply.
 *
 * Design: `.agents/skills/learnings/work/kortix-surface/README.md`.
 */
import type { AgentGrant } from '@kortix/db';
import { type Policy, type PolicyAction, resolveEffectiveRule } from '../connectors/policy';
import type { Operation } from '../shared/operation-registry';
import { isHumanOnlyAction, toLegacyAction } from '@kortix/shared/workspace-actions';
import { isMyKortixAgentName } from '@kortix/shared';
import { agentListAllows } from './agent-scope';

export { agentListAllows };

export const KORTIX_CONNECTOR_SLUG = 'kortix';

/**
 * What an untrusted session may never do, by IAM action prefix: read or
 * change secrets, credentials, keys, members, IAM or billing. A hijacked
 * session must not reach what would let its author in.
 */
const UNTRUSTED_BLOCKED_PREFIXES = [
  'project.secret.',
  'project.credentials.',
  'project.gateway.keys.',
  'project.members.',
  'member.',
  'token.',
  'iam.',
  'billing.',
  'account.',
] as const;

/**
 * Operations that are the connector gateway itself: the gateway applies the
 * untrusted rules to the connector action inside (a read passes, a write asks),
 * so the call to the gateway has no untrusted answer of its own.
 */
const GATEWAY_OPERATIONS: ReadonlySet<string> = new Set(['connectors.call', 'connectors.session.call']);

/** The untrusted rules: block the sensitive actions, ask before any other write, allow reads. Null: no say. */
export function untrustedDecision(operation: Pick<Operation, 'id' | 'action' | 'method'>): KortixRuleDecision | null {
  if (GATEWAY_OPERATIONS.has(operation.id)) return null;
  if (UNTRUSTED_BLOCKED_PREFIXES.some((prefix) => operation.action.startsWith(prefix))) return { action: 'block', source: 'untrusted' };
  if (operation.method !== 'GET' && operation.method !== 'HEAD') return { action: 'require_approval', source: 'untrusted' };
  return null;
}

export type KortixRuleSource = 'exposure' | 'untrusted' | 'always_ask' | 'project' | 'policy_set' | 'agent_permissions' | 'connector' | 'default' | 'boundary';

export interface KortixRuleDecision {
  action: PolicyAction;
  source: KortixRuleSource;
  /** The rule that decided, when a rule did. */
  rule?: Policy;
}

export interface KortixRuleInput {
  operation: Operation;
  grant: AgentGrant | null;
  /** Every project rule; only those that name `kortix.` apply. */
  projectPolicies: Policy[];
  /** The agent's set on `kortix`: undefined = no set assigned, null = assigned but missing. */
  setPolicies?: Policy[] | null;
  connectorPolicies?: Policy[];
  /** The calling session's trust; absent = principal. */
  trust?: 'principal' | 'untrusted';
  /** The request's arguments (path parameters, query, JSON body), for rules with conditions. */
  args?: Record<string, unknown> | null;
  argsAvailable?: boolean;
  /** The agents this write configures or calls, and the calling agent (`AgentBoundary`). */
  boundary?: AgentBoundary;
  /**
   * The workspace is seeded for Drive-style access (`path_access` on and
   * `path_access_seed` set, A2.3): an agent's config grants decide its config
   * paths, so an operation of {@link CONFIG_LEVEL_WRITE_OPERATIONS} passes
   * the agent's list unless the list is Off; its handler decides by the
   * path's level. Every other operation keeps the list check. Rules, rule
   * sets and the agent boundary still apply.
   */
  pathWritesByLevel?: boolean;
}

/**
 * The operations whose handler decides an agent's config write by the path's
 * level alone (`applyConfigChange` check 2, with no IAM check of the write
 * action before it): the config change, the restore and the revert. Every
 * other operation with a config write action (`agents.config.set`,
 * `skills.create`, `secrets.grant`, `connectors.agent_access.set`, …)
 * asserts the action through IAM in its handler, so the list still decides
 * it, here and there.
 */
export const CONFIG_LEVEL_WRITE_OPERATIONS: ReadonlySet<string> = new Set(['config.changes.create', 'config.restore', 'config.versions.revert']);

/**
 * The agent boundary of one write: the calling agent, and the agents the
 * write configures (their config, scope, secret grants, triggers, skills) or
 * calls (starts, prompts or wakes a session of, fires a trigger or event
 * that runs). `*` is any agent.
 *
 * - configure: its own config is `@self` (default Allow); another's is
 *   `@agents.<name>`, then `@agents` (default Block).
 * - call: itself always runs; another agent is `@call.<name>`, then `@call`.
 *   Default Allow when a person is behind the session (their own right to run
 *   the agent still decides, in the handler); Block for a session with no
 *   person behind it (a trigger run), unless a person allowed the agent. The
 *   called agent runs under its own rules.
 *
 * The keys are rules of the agent's rule set on the `kortix` connector, else
 * of the connector's base rules; a workspace rule (`kortix.` + key) only tightens.
 */
export interface AgentBoundary {
  caller: string;
  targets: string[];
  /** Absent: `configure`. */
  kind?: AgentBoundaryKind;
  /** A call from a session with no person behind it: calling another agent defaults to Block. */
  unattended?: boolean;
}

export type AgentBoundaryKind = 'configure' | 'call';

/** The rule keys and defaults of each boundary kind. */
const BOUNDARY_KEYS: Record<AgentBoundaryKind, { self: string | null; others: string; othersDefault: PolicyAction }> = {
  configure: { self: '@self', others: '@agents', othersDefault: 'block' },
  call: { self: null, others: '@call', othersDefault: 'always_run' },
};

/** A project rule about the `kortix` connector: its pattern starts with `kortix.`. */
export function isKortixPolicy(policy: Policy): boolean {
  return policy.match.toLowerCase().startsWith(`${KORTIX_CONNECTOR_SLUG}.`);
}

/**
 * The one decision. Pure. The strictest of the operation's decision and the
 * agent boundary, with one exception: where no rule names the operation (its
 * default, "admin writes ask"), a write the boundary lets through runs. An
 * agent changes its own config, and the agents it may configure, without a
 * person; a rule on the operation, its kortix_permissions list and
 * people-only operations still decide.
 */
export function decideKortixOperation(input: KortixRuleInput): KortixRuleDecision {
  const decision = decideOperation(input);
  const boundary = input.boundary
    ? decideAgentBoundary({ projectPolicies: input.projectPolicies, setPolicies: input.setPolicies, connectorPolicies: input.connectorPolicies, boundary: input.boundary })
    : null;
  if (!boundary) return decision;
  // Only configuring passes the admin-ask default: calling an agent is ordinary work.
  if ((input.boundary?.kind ?? 'configure') === 'configure' && decision.source === 'default' && boundary.action === 'always_run') return boundary;
  return STRICTNESS[boundary.action] > STRICTNESS[decision.action] ? boundary : decision;
}

const STRICTNESS: Record<PolicyAction, number> = { always_run: 0, require_approval: 1, block: 2 };

/** The rule a list holds for one boundary key (`kortix.@self`, `kortix.@agents.sales`). */
function boundaryRule(policies: readonly Policy[], key: string): PolicyAction | undefined {
  return policies.find((policy) => policy.match.toLowerCase() === key)?.action;
}

/**
 * Whose config a write changes, or which agents it calls (`AgentBoundary`).
 * Read like a tool's rules: the agent's rule set, else the connector's base
 * rules; in each, a rule for the agent by name before the one for every
 * agent. A workspace rule only tightens. The strictest over every target decides.
 */
export function decideAgentBoundary(input: {
  projectPolicies: readonly Policy[];
  setPolicies?: readonly Policy[] | null;
  connectorPolicies?: readonly Policy[];
  boundary: AgentBoundary;
}): KortixRuleDecision | null {
  const boundary = input.boundary;
  if (boundary.targets.length === 0) return null;
  // My Kortix acts as the person who starts each of its sessions, inside that
  // person's own access: the boundary governs the workspace's agents, not a
  // person's assistant (it also repairs a kortix.yaml no other agent can read).
  if (isMyKortixAgentName(boundary.caller)) return null;
  const kind = BOUNDARY_KEYS[boundary.kind ?? 'configure'];
  const othersDefault: PolicyAction = boundary.kind === 'call' && boundary.unattended ? 'block' : kind.othersDefault;
  // The agent's rule set, else the connector's base rules, decide (`@agents`,
  // like a tool rule). A workspace rule (`kortix.@agents`) only tightens:
  // agents can edit kortix.yaml, so its Allow is ignored, as for an operation.
  const lists: readonly (readonly Policy[])[] = [input.setPolicies ?? [], input.connectorPolicies ?? []];
  let worst: PolicyAction = 'always_run';
  // `*` (any agent: a target the resolver could not place) is each agent a
  // rule names as well as every other: a per-agent Block still holds.
  const targets = new Set(boundary.targets);
  if (targets.has('*')) {
    const prefix = `${kind.others}.`;
    const workspacePrefix = `${KORTIX_CONNECTOR_SLUG}.${prefix}`;
    for (const policy of [...lists.flat(), ...input.projectPolicies]) {
      const match = policy.match.toLowerCase();
      const name = match.startsWith(prefix) ? match.slice(prefix.length) : match.startsWith(workspacePrefix) ? match.slice(workspacePrefix.length) : null;
      if (name && name !== '*' && name !== boundary.caller.toLowerCase()) targets.add(name);
    }
  }
  for (const target of targets) {
    const own = target === boundary.caller;
    // Calling itself is no boundary: a session of the same agent runs under the same rules.
    if (own && kind.self === null) continue;
    const keys = own ? [kind.self!] : [`${kind.others}.${target.toLowerCase()}`, kind.others];
    let decided: PolicyAction | undefined;
    for (const list of lists) {
      for (const key of keys) decided ??= boundaryRule(list, key);
      if (decided) break;
    }
    decided ??= own ? 'always_run' : othersDefault;
    let project: PolicyAction | undefined;
    for (const key of keys) project ??= boundaryRule(input.projectPolicies, `${KORTIX_CONNECTOR_SLUG}.${key}`);
    if (project && STRICTNESS[project] > STRICTNESS[decided]) decided = project;
    if (STRICTNESS[decided] > STRICTNESS[worst]) worst = decided;
  }
  return { action: worst, source: 'boundary' };
}

function decideOperation(input: KortixRuleInput): KortixRuleDecision {
  const { operation } = input;
  if (operation.exposure === 'human') return { action: 'block', source: 'exposure' };
  const workspace = workspaceRules(input);
  // The guards below only tighten: a block from the workspace's own rules wins over their ask.
  if (input.trust === 'untrusted') {
    const untrusted = untrustedDecision(operation);
    if (untrusted?.action === 'block') return untrusted;
    if (untrusted) return workspace.action === 'block' ? workspace : untrusted;
  }
  if (alwaysAsks(operation)) {
    return workspace.action === 'block' ? workspace : { action: 'require_approval', source: 'always_ask' };
  }
  return workspace;
}

/**
 * The decision with the rules switched off (`KORTIX_AGENT_RULES=0`): what the
 * handlers checked before the gate. People-only operations and actions only a
 * person may take are blocked (never asked); a `kortix_permissions` list
 * allows its actions only. No rule, rule set, trust or hold is read. Pure.
 *
 * A safety switch for the rollout, to be deleted with `KORTIX_AGENT_RULES`
 * once the rules have run clean (work/kortix-surface/README.md, "Retire the
 * old system"). Never build a feature on it.
 */
export function decideListOnly(operation: Operation, grant: AgentGrant | null): KortixRuleDecision {
  if (operation.exposure === 'human' || alwaysAsks(operation)) return { action: 'block', source: 'exposure' };
  if (grant && grant.permissions !== 'all') {
    return { action: agentListAllows(grant, operation.action) ? 'always_run' : 'block', source: 'agent_permissions' };
  }
  return { action: 'always_run', source: 'default' };
}

/** The workspace's own rules: project rules, the agent's set or list, the base rules, else allow. */
function workspaceRules(input: KortixRuleInput): KortixRuleDecision {
  const { operation } = input;
  const scoped = (policies: { project?: Policy[]; set?: Policy[] | null; connector?: Policy[] }) =>
    resolveEffectiveRule({
      fullPath: `${KORTIX_CONNECTOR_SLUG}.${operation.id}`,
      relPath: operation.id,
      projectPolicies: policies.project ?? [],
      setPolicies: policies.set ?? undefined,
      setMissing: policies.set === null,
      connectorPolicies: policies.connector ?? [],
      risk: 'read',
      defaultMode: 'allow_all',
      args: input.args ?? null,
      argsAvailable: input.argsAvailable ?? false,
    });

  // The agent's list, with a config level write let through on a seeded workspace (see `pathWritesByLevel`).
  const listAllows = (grant: AgentGrant) =>
    agentListAllows(grant, operation.action) ||
    (input.pathWritesByLevel === true && Array.isArray(grant.permissions) && grant.permissions.length > 0 && CONFIG_LEVEL_WRITE_OPERATIONS.has(operation.id));
  const decided = (r: ReturnType<typeof scoped>, source: KortixRuleSource): KortixRuleDecision => ({
    action: r.action,
    source,
    ...(r.rule ? { rule: r.rule } : {}),
  });
  const base = scoped({ connector: input.connectorPolicies });
  const baseRule = base.source === 'connector' ? decided(base, 'connector') : null;
  let own: KortixRuleDecision;
  const set = input.setPolicies === undefined ? null : scoped({ set: input.setPolicies });
  if (set && set.source === 'policy_set') {
    own = decided(set, 'policy_set');
  } else if (input.setPolicies === undefined && input.grant && input.grant.permissions !== 'all') {
    // The list, and the base rules a person set on the connector: the stricter wins.
    const listed: KortixRuleDecision = {
      action: listAllows(input.grant) ? 'always_run' : 'block',
      source: 'agent_permissions',
    };
    own = baseRule ? stricter(listed, baseRule) : listed;
  } else {
    own = baseRule ?? { action: asksByDefault(operation) ? 'require_approval' : 'always_run', source: 'default' };
  }
  // The agent's Kortix API access (`kortix_permissions`: Off, a list, or every
  // action) is the ceiling: a rule set or a base rule never runs an action it
  // leaves out. Without this, assigning a rule set switched an Off agent on.
  if (input.grant && input.grant.permissions !== 'all' && !listAllows(input.grant)) {
    own = { action: 'block', source: 'agent_permissions' };
  }
  // kortix.yaml `policies:` only tighten.
  const project = scoped({ project: input.projectPolicies.filter(isKortixPolicy) });
  if (project.source === 'project' && project.action !== 'always_run') return stricter(own, decided(project, 'project'));
  return own;
}


/** The stricter of two decisions (block over ask over allow); `a` on a tie. */
function stricter(a: KortixRuleDecision, b: KortixRuleDecision): KortixRuleDecision {
  return (STRICTNESS[b.action] ?? 0) > (STRICTNESS[a.action] ?? 0) ? b : a;
}

/**
 * Writes that change the rules governing agents, or share a credential with a
 * person: an agent may propose one, and a person always approves it. No list
 * or rule turns it into Allow (a rule may still Block), so an agent never
 * loosens the rules it runs under. Grants an agent passes on within its own
 * authority (`agents.scope.set`, `secrets.grant`) are capped by their
 * handlers' non-escalation check (`assertNoGrantEscalation`) instead.
 */
const GOVERNANCE_OPERATIONS: ReadonlySet<string> = new Set([
  'connectors.policies.set',
  'connectors.workspace_policies.set',
  'connectors.policy_sets.set',
  'connectors.policy_sets.rename',
  'connectors.policy_sets.delete',
  'connectors.sensitive.set',
  'secret_resources.grants.set',
  // Sharing a credential with the whole workspace: a larger share than grants.set.
  'secret_resources.access.set',
]);

/** Critical operations whose handlers opt in to one-call human authority on replay. */
export const PERSON_APPROVED_OPERATION = {
  CREATE_SERVICE_ACCOUNT_SECRET: 'secrets.service_account.create',
  LIST_GATEWAY_KEYS: 'gateway.keys.list',
  REVOKE_GATEWAY_KEY: 'gateway.keys.delete',
  CANCEL_SUBSCRIPTION: 'billing.subscription.cancel',
  REACTIVATE_SUBSCRIPTION: 'billing.subscription.reactivate',
  CLOSE_WORKSPACE: 'workspaces.delete',
} as const;
export type PersonApprovedOperation = (typeof PERSON_APPROVED_OPERATION)[keyof typeof PERSON_APPROVED_OPERATION];

/** Critical and governance operations: Ask, or Block by a rule, never Allow. */
export function alwaysAsks(operation: Operation): boolean {
  return Object.values(PERSON_APPROVED_OPERATION).some(id => id === operation.id) ||
    isHumanOnlyAction(operation.action) || GOVERNANCE_OPERATIONS.has(operation.id);
}

/**
 * Workspace administration: who and what is in the workspace and how it is
 * configured. A write here asks a person unless a rule or the agent's list
 * says otherwise; every read, and every write of ordinary work (sessions,
 * files, triggers, automations, apps, artifacts, reviews, git, skills,
 * secrets, connector setup and account sharing, which an agent does exactly
 * as its person does), runs. Saving a secret and binding a channel
 * thread are what agents do all day; a secret request already goes to a person.
 * (Marko, 2026-12-03: reads allow by default, sensitive writes ask.)
 */
const ADMIN_ACTIONS: ReadonlySet<string> = new Set([
  'account.write',
  'account.delete',
  'capture.manage',
  'project.create',
  'project.write',
  'project.delete',
  'project.settings.write',
  'project.members.manage',
  'project.gateway.budget.set',
  'project.gateway.keys.manage',
  'project.credentials.issue',
  'project.sandbox.write',
  'project.model.write',
  'project.app.admin',
  'project.config.automerge',
]);
const ADMIN_PREFIXES = ['member.', 'group.', 'role.', 'policy.', 'token.'];
/** Operations under an administration action that are an agent's own work. */
const WORK_OPERATION_PREFIXES = ['automations.'];

/** True for a write that administers the workspace (`ADMIN_ACTIONS`): its default is Ask. */
export function asksByDefault(operation: Operation): boolean {
  if (operation.method === 'GET' || operation.method === 'HEAD') return false;
  if (WORK_OPERATION_PREFIXES.some((prefix) => operation.id.startsWith(prefix))) return false;
  const action = toLegacyAction(operation.action);
  return ADMIN_ACTIONS.has(action) || ADMIN_PREFIXES.some((prefix) => action.startsWith(prefix));
}
