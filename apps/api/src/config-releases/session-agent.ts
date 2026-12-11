/**
 * WHICH AGENT A SESSION RUNS when its manifest no longer declares the one it
 * was created with.
 *
 * THE PROBLEM. `project_sessions.agent_name` is written at create and by
 * exactly one other writer (`repointSessionAgentToDeclaredDefault`, below).
 * A change request that removes or renames an agent leaves every session that
 * named it pointing at a name the manifest no longer declares. From that
 * moment:
 *
 *   - the `agent:<name>` release variant cannot compile — `compileSelectedAgentConfig`
 *     throws "Agent … is not declared", the builder returns
 *     `reason: 'compiled governance failed'` and `release_id: null`, and the box
 *     has no release to converge onto at all;
 *   - `grantFromLoadedAgents` default-denies the name, so the session's token
 *     carries no CLI actions, no connectors and no secrets.
 *
 * THE DECISION (Marko, 2026-09-24). RE-POINT, do not fake a grant. The session
 * becomes the project's declared default agent — audited, stated in the
 * session, and only when the session's owner may run that agent. A session
 * whose owner may not, or a project with no declared default, keeps no access
 * and is told why; it still receives a release, built from the `none` variant,
 * so it boots and can say so.
 *
 * WHY THIS DOES NOT WEAKEN INC-2026-09-15. That incident's rule is: an agent
 * name a project's own manifest does not declare NEVER receives anything.
 * `grantFromLoadedAgents` (`projects/agents.ts`) and `isLaunchableAgentName`
 * are untouched by this module and still deny-all such a name. Nothing here
 * grants an undeclared name anything. It changes which agent the session IS —
 * and only ever to a name the CURRENT manifest declares and enables, only
 * after an IAM check on the session's owner, and only by writing the column
 * every other path already reads. After the write the grant is resolved from a
 * declared name by the same unchanged resolver, exactly as if the session had
 * been created with it.
 *
 * The branch lives in this ONE pure resolver, which every path that builds a
 * release shares through `resolveDesiredRelease`. It is deliberately NOT at a
 * mint site: `remintGrantForAgentSwitch` re-resolves the running agent's grant
 * on every prompt and would erase a mint-local special case, which is the
 * 2026-08-13 platform-principal lesson.
 */

import { isMyKortixAgentName } from '@kortix/shared';
import { RUNTIME_BUILTIN_AGENTS } from '@kortix/manifest-schema';
import { RUNTIME_BUILTIN_AGENT_NAMES } from '../projects/agents';
import type { ConfigReleaseVariant } from './builder';
import { VIEW_OF_OWNER } from './release-tree';

/** The `default` sentinel: "whatever this project's default agent is". */
export const DEFAULT_AGENT_SENTINEL = 'default';

/** What the manifest declares at a release's source commit. */
export interface DeclaredAgentRoster {
  /** Declared AND enabled agent names. */
  enabled: readonly string[];
  /** The manifest's `default_agent`, only when it is itself declared and enabled. */
  defaultAgent: string | null;
  /** False when the manifest could not be read or parsed. Never decide on that. */
  readable: boolean;
  /**
   * Why `readable` is false. `invalid`: the manifest was read, but it or an
   * agent entry does not parse. `unavailable`: the read itself failed (a
   * config volume or database outage, a timeout), so nothing is known about
   * the manifest. Absent on an unreadable roster: taken as `invalid`.
   */
  unreadable?: 'invalid' | 'unavailable';
  /** False when the project declares no agents at all — it adopted no governance. */
  governed: boolean;
  /** The runtime built-ins build/plan/general/explore run only when declared. Every roster read today sets it; a stored one may predate it. */
  onlyDeclared?: boolean;
}

/** A manifest with no enabled agent: it adopted no governance. */
export const UNGOVERNED_ROSTER: DeclaredAgentRoster = { enabled: [], defaultAgent: null, readable: true, governed: false };
/** A manifest that was read but does not parse: never decide on it. */
export const UNREADABLE_ROSTER: DeclaredAgentRoster = { enabled: [], defaultAgent: null, readable: false, governed: false, unreadable: 'invalid' };
/** A manifest read that failed: never decide on it. */
export const UNAVAILABLE_ROSTER: DeclaredAgentRoster = { enabled: [], defaultAgent: null, readable: false, governed: false, unreadable: 'unavailable' };

/**
 * PURE. The roster of a manifest's loaded agents (`extractAgents`,
 * `loadProjectAgents`). A manifest that is not YAML, or that failed to parse
 * an agent entry, proves nothing about which agents exist: unreadable, the
 * rule of `grantFromLoadedAgents`.
 */
export function rosterFromLoadedAgents(loaded: {
  specs: ReadonlyArray<{ name: string; enabled: boolean }>;
  errors: readonly unknown[];
  defaultAgent?: string | null;
  manifestSyntaxError?: string;
}): DeclaredAgentRoster {
  if (loaded.manifestSyntaxError !== undefined || loaded.errors.length > 0) return UNREADABLE_ROSTER;
  const enabled = loaded.specs.filter((spec) => spec.enabled).map((spec) => spec.name);
  if (enabled.length === 0) return UNGOVERNED_ROSTER;
  return {
    enabled,
    defaultAgent: loaded.defaultAgent && enabled.includes(loaded.defaultAgent) ? loaded.defaultAgent : null,
    readable: true,
    governed: true,
    onlyDeclared: true,
  };
}

export type SessionAgentDecision =
  /** The session keeps its agent. `agent` is null when the project has no default to resolve. */
  | { kind: 'declared'; agent: string | null }
  /** The manifest dropped `dropped`; `agent` is the declared default to re-point to. */
  | { kind: 'repoint'; agent: string; dropped: string }
  /** The manifest dropped `dropped` and there is no declared default to move to. */
  | { kind: 'orphaned'; dropped: string };

/**
 * PURE. `storedAgent` is `project_sessions.agent_name`.
 *
 * An unreadable manifest and an ungoverned project both answer "keep what you
 * have": neither is evidence that the agent was dropped, and a re-point is a
 * permanent write.
 */
export function resolveSessionReleaseAgent(
  storedAgent: string | null | undefined,
  roster: DeclaredAgentRoster,
): SessionAgentDecision {
  const name = (storedAgent ?? '').trim();

  // Never decide on a read that failed, and never on a project that declares
  // no agents — the same two conditions under which `grantFromLoadedAgents`
  // refuses to narrow.
  if (!roster.readable || !roster.governed) {
    return { kind: 'declared', agent: name || null };
  }

  // The sentinel is not an agent, it is "the project's default". Resolving it
  // is not a re-point: the column already says "whatever the default is", and
  // it keeps saying that when the default changes.
  if (!name || name === DEFAULT_AGENT_SENTINEL) {
    return { kind: 'declared', agent: roster.defaultAgent };
  }

  // The platform coordinator is injected, never declared (2026-08-13), and
  // the runtime's own built-in agents belong to the runtime, not to any manifest.
  // Neither was ever "dropped", so neither is ever re-pointed.
  // A project runs only declared agents: an undeclared built-in it disables
  // is dropped like any other agent.
  const disabledBuiltin = roster.onlyDeclared === true && (RUNTIME_BUILTIN_AGENTS as readonly string[]).includes(name);
  if (isMyKortixAgentName(name) || (RUNTIME_BUILTIN_AGENT_NAMES.has(name) && !disabledBuiltin)) {
    return { kind: 'declared', agent: name };
  }

  if (roster.enabled.includes(name)) return { kind: 'declared', agent: name };

  const fallback = roster.defaultAgent;
  if (fallback && fallback !== name && roster.enabled.includes(fallback)) {
    return { kind: 'repoint', agent: fallback, dropped: name };
  }
  return { kind: 'orphaned', dropped: name };
}

/**
 * The release variant for the agent a session ends up running.
 *
 * `project` compiles every declared agent and is what a session with
 * repository access gets — it may read the files anyway. A session created
 * before 2026-11-08 by an agent with `workspace: { project_repository: false }`
 * carries `repository_access: false`: exactly one agent is compiled for it, so
 * nothing else is disclosed.
 *
 * `none` is the answer for a session with no usable agent. It compiles to an
 * empty config (`{}`), whose etag is non-null, so `release_id` is never null
 * and the box always has a release to converge onto. It is NOT "the default
 * agent minus the grant": compiling the default agent for an owner who may not
 * run it would hand that owner the agent's prompt and model through the box.
 *
 * `meta` is the platform coordinator, whatever `repositoryAccess` says.
 */
export function releaseVariantFor(agent: string | null, repositoryAccess: boolean): ConfigReleaseVariant {
  if (isMyKortixAgentName(agent)) return 'mykortix';
  if (repositoryAccess) return 'project';
  return agent ? `agent:${agent}` : 'none';
}

/**
 * The release variant with `path_access` on (Drive-style Access Plan A5.1,
 * `view.ts`): repository access no longer chooses it. A session's agent gets
 * its view (`view:<agent>`); a session in a workspace that declares no
 * agents (a readable manifest with none) gets its owner's (`view:*`). My
 * Kortix keeps `mykortix`, and a session with no usable agent keeps `none`.
 */
export function viewVariantFor(agent: string | null, roster: Pick<DeclaredAgentRoster, 'readable' | 'governed'>): ConfigReleaseVariant {
  if (isMyKortixAgentName(agent)) return 'mykortix';
  if (roster.readable && !roster.governed) return VIEW_OF_OWNER;
  return agent ? `view:${agent}` : 'none';
}

/**
 * PURE. The agent whose view a `path_access` session gets, from its stored
 * `agent_name` (AD32, `AGENT_SWITCH_NEEDS_NEW_SESSION` in view.ts: the agent
 * of a session with a view never changes). Null, so the session gets
 * `view:*` or `none` ({@link viewVariantFor}), when:
 * - it is bound to `default`: it never follows the project's default agent,
 *   which can change under a running session. Session create stores the
 *   concrete default (`resolveSessionAgentName`), so only a session created
 *   with no default declared, or before that rule, is bound to it;
 * - the manifest dropped its agent: it is not re-pointed (the descriptor
 *   route's re-point runs with the flag off only);
 * - the manifest was read, but it does not parse (`unreadable: 'invalid'`):
 *   nothing proves the stored agent is still declared, so the session gets
 *   no agent's view, and no clone (fails closed). My Kortix keeps its own
 *   variant: it is the agent that repairs such a manifest.
 *
 * A read that failed (`unreadable: 'unavailable'`, an outage) decides
 * nothing: the stored agent stands, as with the flag off, and the release's
 * own read answers (an outage throws, and the descriptor route answers 503).
 * It never yields an empty config.
 */
export function viewSessionAgent(storedAgent: string | null | undefined, roster: DeclaredAgentRoster): string | null {
  const name = storedAgent?.trim();
  if (!name || name === DEFAULT_AGENT_SENTINEL) return null;
  if (!roster.readable && roster.unreadable !== 'unavailable') return isMyKortixAgentName(name) ? name : null;
  const decision = resolveSessionReleaseAgent(name, roster);
  return decision.kind === 'declared' ? decision.agent : null;
}
