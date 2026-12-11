/**
 * Project resource registry + per-resource list filtering.
 *
 * Agents and skills are declared in kortix.yaml (`agents:`, `skills:` → a
 * folder holding SKILL.md), so their stable identity is:
 *   - agent  → its `name` (also what service_accounts.agent_name keys on);
 *   - skill  → its directory `slug` (derived from the SKILL.md path), which is
 *     stable even when the display name changes.
 *
 * `iam_resource_grants.resource_id` keys on exactly these ids. This module is the
 * one place that maps a ProjectConfigSummary → those ids, so the grant-validation
 * routes, the picker the UI renders, and the list-filter all agree on the key.
 */
import type { ProjectConfigSummary } from '../git/types';
import { filterAccessibleObjects, objectRuleFor, type ObjectRule } from '../../iam';
import type { Actor } from '../../iam/actor';
import {
  CONFIG_TREE,
  type ConfigAccessFacts,
  configPrincipalKind,
  grantLevel,
  levelTreePath,
  loadConfigPrincipal,
  NO_CONFIG_WRITES,
  pathAccessSeedOf,
  pathLevel,
  pathLevelAtLeast,
  type PathFacts,
  type PathLevel,
  roleRuleReadsEveryTop,
  skillsFolderOf,
  treePath,
} from '../../iam/path-access';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { agentFilePath } from '../agent-files';
import { servedConfigVolumeHead } from './config-volume-head';
import { loadProjectConfig } from '../git';
import { configReaderAt } from '../config-source';
import { isContentPath } from '../config-source/config-paths';
import type { ProjectFileEntry } from '../git/types';
import { canonicalTreePath, refreshMirror } from '../git/mirror';
import { withProjectGitAuth } from './git';
import { declaredResourcesAt, headDeclaredResources, scopeDeclarations, type DeclaredResources } from './resource-config-at';
import { savedProjectConfig } from '../config-summary/service';
import { ttlMemo } from '../../shared/ttl-memo';
import { errorMessage } from '../../shared/error-message';
import { logger } from '../../lib/logger';
import { AGENT_FILES_DIR, legacyAgentPromptFiles, MANIFEST_FILENAME, manifestCandidatePaths } from '@kortix/manifest-schema';

/**
 * Load a project's config WITH its repo file list: a registered skill's
 * description is read only when its SKILL.md is in that list. Every resource
 * path (the grant picker, the visibility denier) must go through this. A
 * workspace served from its config volume reads the volume head
 * (`configReaderAt`), and no git.
 */
export async function loadConfigWithFiles(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
  opts: { forceRefresh?: boolean } = {},
): Promise<ProjectConfigSummary> {
  return (await loadHeadConfig(row, opts)).config;
}

/**
 * {@link loadConfigWithFiles}, with the version the config was read at: the
 * saved config summary's commit (or config volume version), or null for a
 * live read of the branch, whose commit the read does not name.
 */
async function loadHeadConfig(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
  opts: { forceRefresh?: boolean },
): Promise<{ config: ProjectConfigSummary; at: string | null }> {
  // The saved config summary first: no credential, no git. It is served only
  // at the proven tip, so a forced refresh skips it and reads the branch.
  if (!opts.forceRefresh) {
    const saved = await savedProjectConfig(row);
    if (saved) return { config: saved.config, at: saved.sourceCommit };
  }
  // One store decision for every read below. Git resolves its credential
  // first, as before: a disconnected repository still throws here.
  const reader = await configReaderAt(row, row.defaultBranch, { gitAuth: 'eager' });
  // The mirror refreshes on a timer, so a resource committed seconds ago can
  // be missing from it. A caller about to answer "not found" asks for a fresh
  // read first (see the learnings entry "An action endpoint must refresh a
  // replicated mirror before returning 404"). The volume head is never stale.
  // The refresh takes the reader's credential: one resolve, as before P3.7.
  if (reader.gitProject && opts.forceRefresh) await refreshMirror(await reader.gitProject(), true);
  let files: ProjectFileEntry[] = [];
  try {
    files = await reader.listFiles();
  } catch {
    // Repo momentarily unreachable — fall back to manifest-only discovery.
  }
  return { config: await loadProjectConfig(row, files, row.defaultBranch, reader), at: null };
}

/**
 * How long a project's config (agents/skills) is reused by
 * {@link loadConfigWithFilesCached}.
 *
 * A commit's content is immutable, but this reads at the DEFAULT BRANCH, which
 * moves — so unlike `config-releases/agent-roster.ts` (memoized per commit),
 * this needs an actual TTL for freshness, not just a memory bound. 20s is short
 * enough that a just-pushed agent/skill shows up on the admin's next click, but
 * long enough to collapse the burst of near-simultaneous reads a many-project
 * enumeration (the IAM agent-identity picker) fires against the same handful of
 * frequently-open projects.
 */
export const CONFIG_WITH_FILES_TTL_MS = 20_000;

const configWithFilesMemo = ttlMemo({
  ttlMs: CONFIG_WITH_FILES_TTL_MS,
  keyFn: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => row.projectId,
  loader: (row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string }) => loadConfigWithFiles(row),
  maxEntries: 5_000,
});

/**
 * Cached read path for {@link loadConfigWithFiles} — never forces a mirror
 * refresh (forceRefresh is a `loadConfigWithFiles` opt-in this wrapper doesn't
 * expose) and answers repeat callers within the TTL window without re-cloning
 * or re-listing the repo. Use this for a read that enumerates MANY projects per
 * request and can tolerate a config up to {@link CONFIG_WITH_FILES_TTL_MS} old
 * (e.g. the IAM agent-identity picker across an account's whole project list).
 * A caller that must see a just-pushed commit (a 404 the file might just have
 * fixed) keeps calling `loadConfigWithFiles` directly.
 */
export function loadConfigWithFilesCached(
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string },
): Promise<ProjectConfigSummary> {
  return configWithFilesMemo(row);
}

export interface ProjectResourceItem {
  /** Stable grant key — agent name / skill slug. */
  id: string;
  /** Display name (may differ from the slug for skills). */
  name: string;
  description: string | null;
}

export interface ProjectResources {
  agents: ProjectResourceItem[];
  skills: ProjectResourceItem[];
}

// `skills/<slug>/SKILL.md`, anywhere in the repository.
const SKILL_SLUG_RE = /(?:^|\/)skills\/(.+?)\/SKILL\.md$/;

/** Stable slug for a skill from its SKILL.md path; falls back to null. */
export function skillSlugFromPath(path: string): string | null {
  const m = SKILL_SLUG_RE.exec(path);
  return m ? m[1] : null;
}

/** Map a loaded project config → the grantable agent/skill resource ids. */
export function projectResourcesFromConfig(config: ProjectConfigSummary): ProjectResources {
  return {
    agents: (config.agents ?? []).map((a) => ({ id: a.name, name: a.name, description: a.description })),
    skills: (config.skills ?? []).map((s) => ({
      id: skillSlugFromPath(s.path) ?? s.name,
      name: s.name,
      description: s.description,
    })),
  };
}

/** Validate a (resourceType, resourceId) against what the project actually has. */
export function projectHasResource(
  config: ProjectConfigSummary,
  resourceType: 'agent' | 'skill',
  resourceId: string,
): boolean {
  const res = projectResourcesFromConfig(config);
  const set = resourceType === 'agent' ? res.agents : res.skills;
  return set.some((r) => r.id === resourceId);
}

/**
 * The request context every resource-access read carries: the request's own
 * actor (`loadProjectForUser`'s `actor`, from `actorOf`), the project, and
 * the project row the request loaded. The actor keeps how the request
 * authenticated: a service account bearer is a service account, not a
 * person. The row's flags decide whether the scope asks the Drive-style
 * level ({@link readAccessOf}), with no query when `path_access` is off.
 * `need: 'write'`: the scope gates a write (a file save, a merge, a write
 * by agent or skill name), and a config grant opens a path IAM closes only
 * at write or above; a read grant opens reads only. Without it, a read.
 * `access`: the caller's config facts, when the caller loaded them itself
 * (the Files tree, {@link configTreeLevels}): the scope asks no other.
 * `fileRead: false`: the route's read gate opened by the caller's level, not
 * by `project.file.read` (projects/lib/http-project-access.ts
 * `assertConfigRead`, Drive-style Access Plan A2.11). With `path_access` on,
 * the scope then applies whatever IAM lets the caller use, and a path is
 * hidden where the level is none: `/Skills` and `/Config` read only through
 * a config grant, workspace content never.
 */
interface ResourceAccessContext {
  actor: Actor;
  projectId: string;
  row: Parameters<typeof withProjectGitAuth>[0] & { defaultBranch: string };
  need?: ScopeNeed;
  access?: ConfigAccessFacts;
  fileRead?: boolean;
}

/** What a scope gates: a read (the default) or a write. */
type ScopeNeed = 'read' | 'write';

/** An agent's grant id is its name; a skill's is its directory slug, as the grant store keys them. */
export const skillId = (skill: { name: string; path: string }) => skillSlugFromPath(skill.path) ?? skill.name;

/**
 * Return a copy of the config with `agents`/`skills` narrowed to the ones the
 * user may access (per-resource scoping). Owner/admins/SAs see the full lists.
 * One memoized grant load per type — no N×authorize round-trips.
 */
export async function filterConfigResourcesForUser(
  config: ProjectConfigSummary,
  ctx: ResourceAccessContext,
): Promise<ProjectConfigSummary> {
  // `path_access` on: the by-name scope, where a config grant opens a name IAM closes (Drive-style Access Plan A4.1).
  if (resolveFeatureFlag(ctx.row.metadata, 'path_access')) {
    const hidden = await hiddenResourcesForRequest(ctx);
    return {
      ...config,
      agents: (config.agents ?? []).filter((a) => !hidden?.agent(a.name)),
      skills: (config.skills ?? []).filter((s) => !hidden?.skill(skillId(s))),
    };
  }
  const [agents, skills] = await Promise.all([
    filterAccessibleObjects(ctx.actor, ctx.projectId, 'agent', (config.agents ?? []).map((a) => a.name)),
    filterAccessibleObjects(ctx.actor, ctx.projectId, 'skill', (config.skills ?? []).map(skillId)),
  ]);
  const okAgents = new Set(agents);
  const okSkills = new Set(skills);
  return {
    ...config,
    agents: (config.agents ?? []).filter((a) => okAgents.has(a.name)),
    skills: (config.skills ?? []).filter((s) => okSkills.has(skillId(s))),
  };
}

// ─── Visibility isolation: deny reading the FILES of scoped-out resources ────
// The list-filter above hides ungranted agents/skills from the config, but a
// member could still read the raw markdown via the file routes. This denier
// centralizes "which repo paths is this member scoped out of" so every read
// surface (file content/list/search + the Slack picker) filters consistently —
// the red-team's root-cause fix for route-by-route forgetting.

// The same canonical form the git reads use, so `.//x`, `x/` and `a//x` match `x`.
const trimPath = canonicalTreePath;

/**
 * Agent `name`'s own file, whatever its extension, or null for none. The
 * config summary names an agent with no file by its block in a manifest,
 * `<manifest>#agents.<name>` (`AgentSpec.path`): that pointer is no file.
 * Every other path is one, `#` included: git reads `agents/s#1.md`.
 */
function agentFile(name: string, path: string | null | undefined): string | null {
  const file = path ? trimPath(path) : '';
  return file && !isManifestPointer(file, name) ? file : null;
}

/** A YAML or TOML file name: the manifest part of an agent pointer. */
const MANIFEST_FILE_RE = /\.(?:ya?ml|toml)$/i;

/** `<a YAML or TOML file>#agents.<name>`: the config summary's pointer to the block of agent `name`. */
function isManifestPointer(file: string, name: string): boolean {
  const suffix = `#agents.${name}`;
  return file.endsWith(suffix) && MANIFEST_FILE_RE.test(file.slice(0, -suffix.length));
}

/** The tree folder of agent files (iam/path-access.ts `treePath`): one `<name>.yaml` or `.yml` per agent. */
const AGENTS_TREE = '/Agents/';

/**
 * `path_access` on: whether repo path `path` belongs to an agent IAM closes
 * to the caller: its level tree path (`levelTreePath` for root manifest
 * `root`) is that agent's file `/Agents/<name>.yaml`. So are the agent file
 * itself and every path of the `agents` folder that names the agent
 * (`agents/<name>.md`, `agents/<name>/prompt.md`). The file name names the
 * agent, as the Files tree names it ({@link configTreeLevels}, Drive-style
 * Access Plan PR6a).
 */
function closedAgentFile(root: string, closedAgent: (name: string) => boolean): (path: string) => boolean {
  return (path) => {
    const tree = levelTreePath(path, root);
    return tree.startsWith(AGENTS_TREE) && closedAgent(tree.slice(AGENTS_TREE.length).replace(/\.ya?ml$/i, ''));
  };
}

export interface ResourceDenier {
  /** true = this repo path belongs to an agent/skill the member is scoped out of. */
  isDenied: (path: string) => boolean;
  /** true = an archive/listing rooted at `subtree` ('' = whole repo) would
   *  INCLUDE a denied file — used to refuse a zip that can't be stripped. */
  containsDenied: (subtree: string) => boolean;
  /** The denied path prefixes/files — for logging. */
  denied: string[];
}

/** The object rules of IAM the agent and skill scope applies to one request ({@link scopeRules}). */
interface ScopeRules {
  agent: ObjectRule;
  skill: ObjectRule;
  /**
   * `path_access` on and the config volume serves the workspace: the
   * caller's Drive-style config facts ({@link readAccessOf}). A path or a
   * name the rules close is hidden only while its level is none: a config
   * grant opens it. Absent: today's scope.
   */
  access?: ConfigAccessFacts;
  /** The request's need (`ResourceAccessContext.need`): with `access`, a write opens a hidden path only at write. */
  need?: ScopeNeed;
}

/**
 * IAM's agent and skill rules for this request (`objectRuleFor`), or null
 * when the scope does not apply: IAM lets the caller use every agent and
 * every skill (an owner, an admin, a service account, or a manager whom no
 * grant row leaves out), and no level leaves a path below read
 * ({@link levelScope}). The scope asks IAM's question and no other: an
 * agent with no grant row is closed to a member-tier caller because IAM
 * closes it, in a workspace with grant rows or none. A request the scope does
 * not apply to loads no config and reads no version.
 */
async function scopeRules(ctx: ResourceAccessContext): Promise<ScopeRules | null> {
  const [agent, skill] = await Promise.all([
    objectRuleFor(ctx.actor, ctx.projectId, 'agent'),
    objectRuleFor(ctx.actor, ctx.projectId, 'skill'),
  ]);
  if (agent.everyUsable && skill.everyUsable) return levelScope(ctx, agent, skill);
  // Flag off: no further await, so the scope answers on the same turn as before.
  if (!resolveFeatureFlag(ctx.row.metadata, 'path_access')) return { agent, skill };
  const access = ctx.access ?? (await readAccessOf(ctx));
  return access ? { agent, skill, access, need: ctx.need ?? 'read' } : { agent, skill };
}

/**
 * The scope of a caller IAM lets use every agent and every skill, with
 * `path_access` on: the levels', where they leave a config path below read.
 * - A caller whose role rule leaves a top folder below read
 *   (`roleRuleReadsEveryTop`: a read the level opened, `fileRead: false`,
 *   A2.11): its reads take its levels, as a member's do.
 * - An agent of a seeded workspace (Q5, Drive-style Access Plan design §1:
 *   a seeded agent's level is its config grants, never its live rule) whose
 *   grants leave a config path below read ({@link seededGrantsDecide}). Its
 *   reads take those grants only, as the Files tree does
 *   (projects/config-tree.ts), whatever its `kortix_permissions` add since
 *   the seed (T10).
 * An owner, an admin or a manager reads every top folder by the rule, so no
 * scope applies to them today. A write keeps today's scope: the write
 * decision of `applyConfigChange` asks the levels. Null with no query while
 * `path_access` is off, or for a write.
 */
async function levelScope(ctx: ResourceAccessContext, agent: ObjectRule, skill: ObjectRule): Promise<ScopeRules | null> {
  const need = ctx.need ?? 'read';
  if (need === 'write' || !resolveFeatureFlag(ctx.row.metadata, 'path_access')) return null;
  if (!roleRuleReadsEveryTop(ctx.fileRead ?? ctx.access?.fileRead ?? true, ctx.row.manifestPath ?? MANIFEST_FILENAME)) {
    const access = ctx.access ?? (await readAccessOf(ctx));
    return access ? { agent, skill, access, need } : null;
  }
  if (pathAccessSeedOf(ctx.row.metadata) === null) return null;
  if (configPrincipalKind(ctx.actor.credential, null) !== 'agent') return null;
  const access = ctx.access ?? (await readAccessOf(ctx));
  return seededGrantsDecide(access) ? { agent, skill, access, need } : null;
}

/**
 * Whether `access` is an agent of a seeded workspace whose config grants
 * leave a top folder of the config tree (`/Agents`, `/Skills`, `/Config`)
 * below read: its reads take its grants only, and some config path is
 * denied. A grant covers every path below it, so an agent with a grant on
 * each top folder reads every path, and nothing is denied.
 */
function seededGrantsDecide(access: ConfigAccessFacts | null | undefined): access is ConfigAccessFacts {
  return access?.kind === 'agent' && access.seeded === true && Object.values(CONFIG_TREE).some((top) => grantLevel(access.grants, top) === 'none');
}

/**
 * The caller's Drive-style config facts for a read (Drive-style Access Plan
 * A4.1), asked only when the scope applies and `path_access` is on (the
 * request's row, no query; {@link scopeRules} asks it): with the config
 * volume serving the workspace (one indexed read), the principal and the config grants that reach it
 * (`loadConfigPrincipal`, one read), and whether the workspace was seeded
 * (the row, no query: a seeded agent reads by its grants only, Q5). Null
 * otherwise, and the scope is today's. The read decides by
 * `project.file.read` only where the route's gate says the level opened it
 * (`ctx.fileRead: false`, A2.11): every other reader of the scope asked its
 * own read right first (`ConfigAccessFacts.fileRead` absent). A read the
 * level opened takes its facts without the volume check: it never falls
 * back to today's scope.
 */
async function readAccessOf(ctx: ResourceAccessContext): Promise<ConfigAccessFacts | null> {
  const levelOpened = ctx.fileRead === false;
  if (!levelOpened && !(await servedConfigVolumeHead(ctx.row))) return null;
  return {
    ...(await loadConfigPrincipal(ctx.actor, ctx.projectId)),
    root: ctx.row.manifestPath ?? MANIFEST_FILENAME,
    seeded: pathAccessSeedOf(ctx.row.metadata) !== null,
    ...(levelOpened ? { fileRead: false } : {}),
  };
}

/**
 * The denier of `declared` under `rules`: the files of every declared agent
 * and skill IAM closes to the caller, but those a config grant opens. With
 * `path_access` on, also every agent file whose agent IAM closes
 * ({@link buildResourceDenier} `closedAgent`), for a read only: a write of
 * an agent file keeps the rule of `path_access` off (A2.2 parity: a role
 * with `project.agent.write` writes `agents/<name>.yaml`, as it writes the
 * agent's block in the root manifest), and the write check decides it.
 */
function deniedBy(declared: DeclaredResources, rules: ScopeRules): ResourceDenier | null {
  return buildResourceDenier(declared, ...scopeInputs(declared, rules));
}

/** What {@link buildResourceDenier} takes of `declared` under `rules`: the usable agents, the usable skills and the Drive-style terms. */
function scopeInputs(declared: DeclaredResources, rules: ScopeRules): [Set<string>, Set<string>, ScopeTerms] {
  const okAgents = new Set((declared.agents ?? []).map((a) => a.name).filter((name) => rules.agent.usable(name)));
  const okSkills = new Set((declared.skills ?? []).map(skillId).filter((slug) => rules.skill.usable(slug)));
  const closedAgent = rules.access && rules.need !== 'write' && !rules.agent.everyUsable ? (name: string) => !rules.agent.usable(name) : undefined;
  return [okAgents, okSkills, { access: rules.access, closedAgent, need: rules.need }];
}

/**
 * Build a denier from an already-loaded config and the caller's object rules.
 * Returns null when nothing is denied (IAM lets the caller use every declared
 * agent and skill) so callers can skip filtering entirely.
 */
export async function denierFromConfig(
  config: DeclaredResources,
  ctx: ResourceAccessContext,
): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  return rules ? deniedBy(config, rules) : null;
}

/**
 * The agents and skills whose files `paths` are, by `declared` (each config
 * a change reads: its base and the config it makes), with the files
 * {@link buildResourceDenier} hides: an agent's own prompt file and its
 * legacy prompt files, a skill's whole folder. With `root` (the root
 * manifest's path, `path_access` on), also the agent of each written agent
 * file `/Agents/<name>.yaml`, declared or not, as the read scope hides it
 * ({@link closedAgentFile}). A held suggestion stores them (held-changes.ts):
 * a reader whose scope closes one of them does not read it.
 */
export function resourcesWritten(declared: readonly DeclaredResources[], paths: readonly string[], root?: string): { agents: string[]; skills: string[] } {
  const written = paths.map(trimPath);
  const agents = new Set<string>();
  const skills = new Set<string>();
  if (root !== undefined) {
    for (const path of written) {
      const tree = treePath(path, root);
      if (tree.startsWith(AGENTS_TREE)) agents.add(tree.slice(AGENTS_TREE.length).replace(/\.ya?ml$/i, ''));
    }
  }
  for (const config of declared) {
    for (const a of config.agents ?? []) {
      const files = [a.path, ...legacyAgentPromptFiles(a.name, config.opencodeDir)].map((path) => agentFile(a.name, path)).filter((file): file is string => !!file);
      if (written.some((path) => files.includes(path))) agents.add(a.name);
    }
    for (const s of config.skills ?? []) {
      const trimmed = trimPath(s.path);
      const dir = trimmed.slice(0, trimmed.lastIndexOf('/') + 1);
      if (dir && written.some((path) => path === dir.slice(0, -1) || path.startsWith(dir))) skills.add(skillId(s));
    }
  }
  return { agents: [...agents].sort(), skills: [...skills].sort() };
}

/**
 * PURE — the path-matching core, split out so it's unit-testable without the DB/
 * engine. Given the member's ACCESSIBLE agent names / skill slugs, returns the
 * denier that blocks the files of everything NOT accessible. Returns null when
 * nothing is denied. Skill dirs are matched with a trailing-slash prefix so a
 * sibling whose slug merely prefixes a denied one (`lead-research-v2`) is safe.
 *
 * With `access` (`path_access` on, Drive-style Access Plan A4.1), a path is
 * denied where its level is none (`pathLevel`): a config grant that reaches
 * the caller opens a denied file, or a whole denied skill folder (a grant on
 * it or above it). A grant on one file of a denied skill folder opens that
 * file; the folder's archive stays refused. With `access` and `closedAgent`
 * (IAM closes that agent name to the caller), every agent file
 * `/Agents/<name>.yaml` of a closed name is hidden too, declared or not, as
 * the Files tree hides it ({@link configTreeLevels}): today a split agent's own
 * file stays readable. An archive is refused where it holds the file of a
 * declared one (`agents/<name>.yaml` or `.yml` beside the root). A skill
 * declared outside `skills/` takes the level of `/Skills/<slug>` for its
 * files, as its name does ({@link hiddenResourcesForRequest}). With `need:
 * 'write'`, a grant opens a hidden path only at write or above.
 */
export function buildResourceDenier(
  config: DeclaredResources,
  okAgent: Set<string>,
  okSkill: Set<string>,
  terms: ScopeTerms = {},
): ResourceDenier | null {
  const { access, need } = terms;
  const { deniedExact, deniedPrefixes, agentFileClosed, hides, levelPath } = scopeFactsOf(config, okAgent, okSkill, terms);
  // The levels deny what they leave at none, whatever IAM closes: a seeded agent's read (Q5, {@link levelScope}), and a
  // read the level opened (A2.11, `fileRead: false`: `/Skills` and `/Config` only through a grant).
  const levelOpened = need !== 'write' && access?.fileRead === false;
  const levelsDecide = levelOpened || (need !== 'write' && seededGrantsDecide(access));
  if (!levelsDecide && deniedExact.size === 0 && deniedPrefixes.length === 0 && !agentFileClosed) return null;
  const scoped = scopeTest(hides, { access, need, levelPath });
  // Workspace content (`memory/`, `apps/<name>/`) is `/Project`'s: a config grant never opens it, or a folder that
  // holds only content, to a read the level opened.
  const isDenied = levelOpened ? (path: string) => holdsOnlyContent(trimPath(path)) || scoped(path) : scoped;
  // A denied file, or skill folder, that a config grant opens is denied no more.
  const exact = access ? [...deniedExact].filter((file) => isDenied(file)) : [...deniedExact];
  const prefixes = access ? deniedPrefixes.filter((pre) => isDenied(pre.slice(0, -1))) : deniedPrefixes;
  if (!levelsDecide && exact.length === 0 && prefixes.length === 0 && !agentFileClosed) return null;
  const agentFolder = access ? agentFilePath(access.root, 'x').replace(/\/[^/]*$/, '') : '';
  // `path_access` on, with a closed agent name: the agent folder beside the root, and the `agents` config folder (an
  // agent's prompt, `agents/<name>.md`, takes its agent's level). Any file in either may be a closed agent's, declared or
  // not (an undeclared one is never listed here), so an archive that holds either is refused.
  const agentFolders = access && agentFileClosed ? [...new Set([agentFolder, AGENT_FILES_DIR])] : [];
  // The levels decide: the folders whose paths take another top folder's level than the folder above them (the
  // agents folders take `/Agents`, the skills folders `/Skills`). An archive that holds one it cannot read is refused.
  const grantFolders = levelsDecide && access ? [...new Set([agentFolder, AGENT_FILES_DIR, skillsFolderOf(access.root), 'skills'])] : [];
  const containsDenied = (subtree: string) => {
    const root = trimPath(subtree || '');
    if (!root) return true; // whole-repo archive always includes the denied files
    if (agentFolders.some((folder) => root === folder || folder.startsWith(`${root}/`))) return true;
    if (grantFolders.some((folder) => (root === folder || folder.startsWith(`${root}/`)) && isDenied(folder))) return true;
    if (isDenied(root)) return true; // the subtree root itself is/under a denied resource
    const under = root + '/';
    for (const d of exact) if (d.startsWith(under)) return true;
    for (const pre of prefixes) if (pre.startsWith(under)) return true;
    return false;
  };
  return { isDenied, containsDenied, denied: [...exact, ...prefixes] };
}

/** Whether `path` is workspace content (`isContentPath`), or a folder whose every path is (`memory`, `apps/<name>`). */
function holdsOnlyContent(path: string): boolean {
  return isContentPath(path) || isContentPath(`${path}/child`);
}

/** What a scope hides of a config ({@link scopeFactsOf}), before any grant. */
interface ScopeFacts {
  /** The files of the closed agents (and, with `path_access` on, the agent files of closed names the config declares). */
  deniedExact: Set<string>;
  /** The folders of the closed skills, each with a trailing slash. */
  deniedPrefixes: string[];
  /** `path_access` on, with a closed agent name: whether a path is the agent file of a closed name. */
  agentFileClosed: ((path: string) => boolean) | null;
  /** Whether the scope hides `path`: one of the above. */
  hides: (path: string) => boolean;
  /** With `access`: the config path a level is asked at, for a path the scope hides. */
  levelPath: ((path: string) => string) | undefined;
}

/**
 * The facts of the scope of `config` for a caller who may use the agents
 * `okAgent` and the skills `okSkill` ({@link buildResourceDenier}): what it
 * hides before any grant opens a path. PURE.
 */
function scopeFactsOf(config: DeclaredResources, okAgent: Set<string>, okSkill: Set<string>, terms: ScopeTerms): ScopeFacts {
  const { access, closedAgent } = terms;
  // Denied agents → block their own prompt file (`prompt_file`), and every
  // file a legacy OpenCode folder can hold their prompt in
  // (`legacyAgentPromptFiles`), whether the conversion read it or not. The
  // block of an agent stays in the shared manifest, which stays readable.
  const deniedExact = new Set<string>();
  // With `access`: a denied agent's prompt file takes the level of its agent's file (`agents/<name>.yaml`), where
  // ever it is (`prompt_file`, a legacy OpenCode folder): a grant that opens the agent opens its prompt, and a
  // `/Config` grant opens neither.
  const agentLevelFile = new Map<string, string>();
  for (const a of config.agents ?? []) {
    if (okAgent.has(a.name)) continue;
    for (const path of [a.path, ...legacyAgentPromptFiles(a.name, config.opencodeDir)]) {
      const file = agentFile(a.name, path);
      if (!file) continue;
      deniedExact.add(file);
      if (access) agentLevelFile.set(file, agentFilePath(access.root, a.name));
    }
  }
  // Denied skills → block the whole skill directory (SKILL.md + references/…).
  const deniedPrefixes: string[] = [];
  // A denied skill folder outside `skills/` → the folder `skills/<slug>/` its level is asked at.
  const skillLevelFolder = new Map<string, string>();
  for (const s of config.skills ?? []) {
    if (!okSkill.has(skillId(s))) {
      const trimmed = trimPath(s.path);
      const dir = trimmed.slice(0, trimmed.lastIndexOf('/') + 1); // ".../skills/<slug>/"
      if (dir) deniedPrefixes.push(dir);
      const named = `skills/${skillId(s)}/`;
      if (dir && dir !== named) skillLevelFolder.set(dir, named);
    }
  }

  // `path_access` on: the agent files of closed names. A declared agent's file (`agents/<name>.yaml`
  // or `.yml` beside the root, where the switch's split put it) is listed, so an archive refuses it.
  const agentFileClosed = access && closedAgent ? closedAgentFile(access.root, closedAgent) : null;
  if (access && agentFileClosed) {
    for (const a of config.agents ?? []) {
      const file = agentFilePath(access.root, a.name);
      for (const named of [file, file.replace(/\.yaml$/, '.yml')]) if (agentFileClosed(named)) deniedExact.add(named);
    }
  }

  const hides = (path: string) => {
    const p = trimPath(path);
    if (deniedExact.has(p) || agentFileClosed?.(p)) return true;
    return deniedPrefixes.some((pre) => p === pre.slice(0, -1) || p.startsWith(pre));
  };
  // The path a level is asked at: a denied agent's prompt file at its agent's file; a denied skill's file outside
  // `skills/` at its `skills/<slug>/` path.
  const levelPath =
    access && (skillLevelFolder.size > 0 || agentLevelFile.size > 0)
      ? (p: string) => {
          const agentAt = agentLevelFile.get(p);
          if (agentAt) return agentAt;
          for (const [dir, named] of skillLevelFolder) {
            if (p === dir.slice(0, -1)) return named.slice(0, -1);
            if (p.startsWith(dir)) return named + p.slice(dir.length);
          }
          return p;
        }
      : undefined;
  return { deniedExact, deniedPrefixes, agentFileClosed, hides, levelPath };
}

/** The Drive-style terms of a scope ({@link buildResourceDenier}): all absent while `path_access` is off. */
interface ScopeTerms {
  /** The caller's config principal and grants ({@link readAccessOf}). */
  access?: ConfigAccessFacts;
  /** With `access`: IAM closes this agent name to the caller, and its agent file is hidden. */
  closedAgent?: (name: string) => boolean;
  /** With `access`: a write needs a grant at write or above to open a hidden path. Default: a read. */
  need?: ScopeNeed;
  /** With `access`: the config path a level is asked at, for a path the scope hides. Default: the path. */
  levelPath?: (path: string) => string;
}

/**
 * The level of a scope: `pathLevel` (iam/path-access.ts) of the config with
 * the scope's fact `hides` and the write actions `writes` (default: none).
 * With `access` (`path_access` on), the Drive-style level answers: a config
 * grant opens a path the scope hides, at its own level, asked at
 * `levelPath`. The path is canonical first (`skills//x`, `skills/./x` and
 * `skills/x/` are `skills/x`), for the scope and the grants alike.
 */
function scopeLevel(
  hides: (path: string) => boolean,
  terms: Pick<ScopeTerms, 'access' | 'levelPath'> = {},
): (path: string, writes?: ReadonlySet<string>) => { level: PathLevel; hidden: boolean } {
  const { access, levelPath } = terms;
  return (path, writes = NO_CONFIG_WRITES) => {
    const p = trimPath(path);
    const hidden = hides(p);
    const at = hidden && levelPath ? levelPath(p) : p;
    const facts: PathFacts = { config: { writes, hidden: () => hidden, ...(access ? { access } : {}) } };
    return { level: pathLevel(facts, 'config', at), hidden };
  };
}

/**
 * The test of a scope ({@link scopeLevel}, no write action): a path is
 * denied where its level is none, or, for a write (`need: 'write'`), where
 * the scope hides it and its level is below write.
 */
function scopeTest(hides: (path: string) => boolean, terms: Pick<ScopeTerms, 'access' | 'need' | 'levelPath'> = {}): (path: string) => boolean {
  const levelOf = scopeLevel(hides, terms);
  return (path) => {
    const { level, hidden } = levelOf(path);
    return terms.need === 'write' ? hidden && !pathLevelAtLeast(level, 'write') : level === 'none';
  };
}

/**
 * The denier of a read scope: `hides` is the scope's fact ({@link scopeTest}).
 * `containsDenied` answers a subtree (an archive, a listing) from the scope
 * itself, as `pathLevel` answers one path.
 */
function scopeDenier(hides: (path: string) => boolean, containsDenied: (subtree: string) => boolean, denied: string[]): ResourceDenier {
  return { isDenied: scopeTest(hides), containsDenied, denied };
}

/**
 * The denier when the scope applies to the caller and a config the decision
 * needs cannot decide it: every path is denied (fail closed) but a manifest
 * file at the repository root. That file is config, not an agent's or a
 * skill's file, and a scoped manager reads it to fix the manifest that broke
 * the scope. A read answers as for a missing file, a listing holds the
 * manifest alone, and an archive is refused, so the answer says no more than
 * the answer for a denied path. A manifest path below the root is denied too:
 * a skill folder can hold it.
 */
export function failClosedDenier(manifestPath: string | null): ResourceDenier {
  const yaml = manifestCandidatePaths(manifestPath);
  const readable = new Set([...yaml, yaml[0]!.replace(/\.ya?ml$/i, '.toml')].map(trimPath).filter((path) => !path.includes('/')));
  return scopeDenier(
    (path) => !readable.has(trimPath(path)),
    (subtree) => !readable.has(trimPath(subtree || '')),
    [],
  );
}

/**
 * The fail-closed denier of a read the level opened (`fileRead: false`,
 * A2.11): no path, the root manifest included. That caller does not read
 * `/Config` by the rule, so the manifest {@link failClosedDenier} leaves
 * readable stays hidden too.
 */
const DENY_EVERY_PATH: ResourceDenier = { isDenied: () => true, containsDenied: () => true, denied: [] };

/** The one warn line of a fail-closed answer: `read` names the config read that failed. */
function logFailClosed(ctx: Pick<ResourceAccessContext, 'projectId'>, read: string, err: unknown): void {
  logger.warn(`[resource-denier] ${read} could not be read; hiding every agent and skill file`, {
    projectId: ctx.projectId,
    error: errorMessage(err),
  });
}

/**
 * The file denier of a head config the caller already loaded (`GET detail`):
 * the files of what IAM closes to the caller ({@link scopeRules}), or
 * {@link failClosedDenier} when the scope applies and the config cannot
 * decide it (`headDeclaredResources` throws). The same rule as every file
 * route.
 */
export async function headFileDenier(config: ProjectConfigSummary, ctx: ResourceAccessContext, manifestPath: string | null): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  let declared: DeclaredResources;
  try {
    declared = headDeclaredResources(config);
  } catch (err) {
    logFailClosed(ctx, 'the head config', err);
    return failClosedDenier(manifestPath);
  }
  return deniedBy(declared, rules);
}

/**
 * After {@link scopeRules}: the resources the head config declares, and the
 * version it was read at (`at`, null when unknown), or null when the head
 * config cannot be read or cannot decide the scope (`headDeclaredResources`
 * throws). The head config is the saved config summary when one may be
 * served (`loadConfigWithFiles`), and a live read only without one or with
 * `forceRefresh`. The null answer logs its one warn line here, and the caller
 * fails closed.
 */
async function headScope(ctx: ResourceAccessContext, opts: { forceRefresh?: boolean } = {}): Promise<{ declared: DeclaredResources; at: string | null } | null> {
  try {
    const head = await loadHeadConfig(ctx.row, opts);
    return { declared: headDeclaredResources(head.config), at: head.at };
  } catch (err) {
    logFailClosed(ctx, 'the head config', err);
    return null;
  }
}

/** The agents and skills a caller is scoped out of, by id: an agent by name, a skill by its slug. */
export interface HiddenResources {
  agent: (name: string) => boolean;
  skill: (slug: string) => boolean;
}

/**
 * The agents and skills hidden from the caller, by id, for a route that reads
 * by agent or skill name instead of a path: the ones IAM closes to the caller
 * ({@link scopeRules}), declared or not. The route answers for one as for an
 * undeclared one. IAM decides by the id alone, so no config is read and the
 * answer never fails closed: an agent IAM opens to every member (My Kortix)
 * stays readable while the config cannot decide the file scope. A route that
 * writes by name uses {@link hiddenResourcesForWrite}. Null when the scope
 * does not apply to the caller. With `path_access` on, a config grant that
 * reaches the caller opens a name IAM closes: one on its agent file, its
 * skill folder, or a folder above either.
 */
export async function hiddenResourcesForRequest(ctx: ResourceAccessContext): Promise<HiddenResources | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const { access } = rules;
  if (!access) return { agent: (name) => !rules.agent.usable(name), skill: (slug) => !rules.skill.usable(slug) };
  // `path_access` on: a name IAM closes stays hidden while its level is none, its agent file's
  // (`/Agents/<name>.yaml`) or its skill folder's (`/Skills/<slug>`): a config grant opens it.
  const closed = scopeTest(() => true, { access, need: rules.need });
  return {
    agent: (name) => !rules.agent.usable(name) && closed(agentFilePath(access.root, name)),
    skill: (slug) => !rules.skill.usable(slug) && closed(`skills/${slug}`),
  };
}

/**
 * The agents and skills hidden from the caller, by id, for a route that
 * writes by name: the ones IAM closes to the caller that the head config or
 * `written`, the manifest the write applies to, declares. The head config can
 * be older than that manifest (a saved config summary from before a push made
 * on the upstream), so the write's own manifest decides as well. A route that
 * reads no manifest passes null, and the head config is then read fresh. A
 * name neither declares is not hidden: the route answers as for any caller
 * with its permission (`PUT agents/:name/config` creates the agent, `DELETE
 * model-defaults` clears a stale pin). When the head config or `written`
 * cannot decide the scope, every name IAM closes is hidden, as on a read
 * ({@link hiddenResourcesForRequest}). Null when the scope does not apply to
 * the caller.
 */
export async function hiddenResourcesForWrite(ctx: ResourceAccessContext, written: { raw: Record<string, unknown> } | null): Promise<HiddenResources | null> {
  // A write by name: a config grant opens a name IAM closes only at write or above.
  const closed = await hiddenResourcesForRequest({ ...ctx, need: 'write' });
  if (!closed) return null;
  const head = (await headScope(ctx, { forceRefresh: written === null }))?.declared;
  const own: DeclaredResources | null = written ? writtenScope(written.raw) : {};
  if (!head || !own) return closed;
  const agents = new Set([head, own].flatMap((declared) => (declared.agents ?? []).map((a) => a.name)));
  const skills = new Set([head, own].flatMap((declared) => (declared.skills ?? []).map(skillId)));
  return { agent: (name) => agents.has(name) && closed.agent(name), skill: (slug) => skills.has(slug) && closed.skill(slug) };
}

/** The agents and skills the manifest a write applies to declares, or null when it cannot decide the scope (`scopeDeclarations` throws). */
function writtenScope(raw: Record<string, unknown>): DeclaredResources | null {
  try {
    return scopeDeclarations(raw);
  } catch {
    return null;
  }
}

/** The most configs {@link resourceDenierAtRef} loads besides the head config: a diff's two ends and their merge base. */
const MAX_VERSION_CONFIGS = 3;

/**
 * The file denier of a read of the repository at `refs`, for a caller the
 * agent and skill scope applies to ({@link scopeRules}; null for any other
 * caller): a path is denied when the head config or the config at any of
 * `refs` makes it the file of an agent or a skill IAM closes to the caller. A prompt file
 * moved or a skill folder renamed since that version is then denied at its old
 * path there too. `refs` is one ref, or a function that lists them (a commit
 * and its first parent), called only when the scope applies to the caller.
 * The default branch by name, and the version the head config was read at,
 * read the head config alone. Each other version reads its manifest
 * (`declaredResourcesAt`). A read decides at the version it serves: a route
 * that reads git names the commit it reads (`resolveServedCommit`), never a
 * branch the mirror can move between this call and the read. When the head
 * config, the list of refs, or the config at any ref cannot decide the scope,
 * or the refs name more than {@link MAX_VERSION_CONFIGS} versions, every path
 * is denied but the root manifest ({@link failClosedDenier}), with one warn
 * line for the request.
 */
export async function resourceDenierAtRef(
  ctx: ResourceAccessContext,
  refs: string | (() => Promise<Array<string | null | undefined>>),
): Promise<ResourceDenier | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const failClosed = rules.access?.fileRead === false ? DENY_EVERY_PATH : failClosedDenier(ctx.row.manifestPath);
  const head = await headScope(ctx);
  if (!head) return failClosed;
  let versions: string[];
  try {
    const listed = typeof refs === 'string' ? [refs] : await refs();
    versions = [...new Set(listed.filter((ref): ref is string => !!ref && ref !== ctx.row.defaultBranch && ref !== head.at))];
    // Each version is one more config read. Past the cap the request fails closed: no request fans out, and none skips a version.
    if (versions.length > MAX_VERSION_CONFIGS) throw new Error(`${versions.length} versions, more than the ${MAX_VERSION_CONFIGS} one request reads`);
  } catch (err) {
    logFailClosed(ctx, 'the version list', err);
    return failClosed;
  }
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const atRefs = await Promise.allSettled(versions.map(async (ref) => deniedBy(await declaredResourcesAt(ctx.row, ref, git), rules)));
  const failed = atRefs.find((result) => result.status === 'rejected');
  if (failed) {
    logFailClosed(ctx, 'the config at a version', failed.reason);
    return failClosed;
  }
  const deniers = [deniedBy(head.declared, rules), ...atRefs.map((result) => (result.status === 'fulfilled' ? result.value : null))].filter((d): d is ResourceDenier => d !== null);
  if (deniers.length <= 1) return deniers[0] ?? null;
  return {
    isDenied: (path) => deniers.some((d) => d.isDenied(path)),
    containsDenied: (subtree) => deniers.some((d) => d.containsDenied(subtree)),
    denied: deniers.flatMap((d) => d.denied),
  };
}

/** Whether the agent and skill scope applies to this caller ({@link scopeRules}): no config is read. */
export async function resourceScopeApplies(ctx: ResourceAccessContext): Promise<boolean> {
  return (await scopeRules(ctx)) !== null;
}

/** The levels, lowest first: the lowest of several scopes' levels is the first one of them here. */
const LEVELS_LOW_FIRST: readonly PathLevel[] = ['none', 'read', 'write', 'manage'];

/**
 * The Files tree's level at each config path of version `at`, the head it
 * reads (Drive-style Access Plan PR6a, decision AD15): the read scope's own
 * level ({@link scopeLevel}) with the caller's config write actions
 * (`writes`) and `ctx.access`, whose `fileRead` is IAM's `project.file.read`
 * answer. The scope is the one a raw file route asks at `at`
 * ({@link resourceDenierAtRef}: the head config's, and the config at `at`
 * when that is another version; the lowest level of the two): a path it
 * hides takes no rule, and a config grant still opens it. A raw file route
 * asks the same level with no write action, after its own
 * `project.file.read`, so a path is none here exactly where it answers 404.
 * When a config cannot decide the scope, every path but a root manifest is
 * none ({@link failClosedDenier}), as there.
 */
export async function configTreeLevels(
  ctx: ResourceAccessContext & { access: ConfigAccessFacts },
  at: string,
): Promise<(path: string, writes: ReadonlySet<string>) => PathLevel> {
  const open = scopeLevel(() => false, { access: ctx.access });
  const openLevel = (path: string, writes: ReadonlySet<string>) => open(path, writes).level;
  const rules = await scopeRules({ ...ctx, need: 'read' });
  if (!rules) return openLevel;
  const shut = failClosedDenier(ctx.row.manifestPath);
  const failClosed = (path: string, writes: ReadonlySet<string>): PathLevel => (shut.isDenied(path) ? 'none' : openLevel(path, writes));
  const head = await headScope(ctx);
  if (!head) return failClosed;
  const declared = [head.declared];
  if (at !== ctx.row.defaultBranch && at !== head.at) {
    try {
      declared.push(await declaredResourcesAt(ctx.row, at, () => withProjectGitAuth(ctx.row)));
    } catch (err) {
      logFailClosed(ctx, 'the config at a version', err);
      return failClosed;
    }
  }
  const scopes = declared.map((d) => {
    const { hides, levelPath } = scopeFactsOf(d, ...scopeInputs(d, rules));
    return scopeLevel(hides, { access: rules.access, levelPath });
  });
  return (path, writes) => {
    const levels = scopes.map((scope) => scope(path, writes).level);
    return LEVELS_LOW_FIRST.find((level) => levels.includes(level))!;
  };
}

/** The configs {@link resourceDeniersAtVersions} reads at once. */
const VERSION_CONFIG_READS_AT_ONCE = 4;

/**
 * {@link resourceDenierAtRef} for the config versions a version route reads,
 * failing closed. The config at `head` (the version the workspace serves) and
 * at each of `refs` is read once, manifest only (`declaredResourcesAt`: the
 * stored compile record, else one compile whose listings read at most
 * `CONFIG_LIST_MAX_PAGES` pages each and `CONFIG_COMPILE_MAX_LIST_PAGES` in
 * all, and whose files hold at most `CONFIG_COMPILE_MAX_READ_BYTES`), at most
 * `max` of `refs`: no listing of the whole tree, no SKILL.md. Null when the scope does not apply to the
 * caller. `head`: the head config's denier (null when it denies no path),
 * undefined when that config failed to load. `at(ref)` answers the denier of
 * a read at that ref (the head config's and the ref's; null when neither
 * denies a path), or `undefined` when the head's or the ref's config failed
 * to load or `ref` is past `max`: the caller cannot decide that ref's paths
 * and hides them.
 */
export async function resourceDeniersAtVersions(
  ctx: ResourceAccessContext,
  head: string,
  refs: string[],
  max: number,
): Promise<{ head: ResourceDenier | null | undefined; at: (ref: string) => ResourceDenier | null | undefined } | null> {
  const rules = await scopeRules(ctx);
  if (!rules) return null;
  const versions = [...new Set(refs.filter((ref) => !!ref && ref !== ctx.row.defaultBranch))].slice(0, Math.max(0, max));
  let gitProject: ReturnType<typeof withProjectGitAuth> | undefined;
  const git = () => (gitProject ??= withProjectGitAuth(ctx.row));
  const loaded = new Map<string, ResourceDenier | null | undefined>();
  const toLoad = [...new Set([head, ...versions])];
  for (let i = 0; i < toLoad.length; i += VERSION_CONFIG_READS_AT_ONCE) {
    await Promise.all(toLoad.slice(i, i + VERSION_CONFIG_READS_AT_ONCE).map(async (ref) => {
      try {
        loaded.set(ref, deniedBy(await declaredResourcesAt(ctx.row, ref, git), rules));
      } catch (err) {
        logger.warn('[resource-denier] config load at a version failed; its paths stay hidden', { projectId: ctx.projectId, error: errorMessage(err) });
        loaded.set(ref, undefined);
      }
    }));
  }
  const headDenier = loaded.get(head);
  return {
    head: headDenier,
    at: (ref) => {
      if (headDenier === undefined) return undefined;
      if (ref === ctx.row.defaultBranch) return headDenier;
      const atRef = loaded.get(ref);
      if (atRef === undefined) return undefined;
      const deniers = [headDenier, atRef].filter((d): d is ResourceDenier => d !== null);
      if (deniers.length <= 1) return deniers[0] ?? null;
      return {
        isDenied: (path) => deniers.some((d) => d.isDenied(path)),
        containsDenied: (subtree) => deniers.some((d) => d.containsDenied(subtree)),
        denied: deniers.flatMap((d) => d.denied),
      };
    },
  };
}

/** A committed resource mutation must not leave the IAM picker on its old catalog. */
export function invalidateProjectResourceConfig(projectId: string): void {
  configWithFilesMemo.invalidate(projectId);
}
