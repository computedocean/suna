/**
 * A session's view of the config in view mode (Drive-style Access Plan
 * A5.1, config-releases/view.ts): which files a principal reads, and the key
 * every release cache of its view carries. Pure: no database, no volume.
 * Every id and path is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { config } from '../config';
import type { FolderGrant } from '../drives/folders';
import type { ObjectRule } from '../iam';
import { pathAccessSeedOf } from '../iam/path-access';
import { SLUG_RE } from '@kortix/manifest-schema';
import { PromptDeliveryRefused, throwIfPromptRefused } from '../projects/session-lifecycle/prompt-delivery-refusal';
import { cutViewGovernance } from './builder';
import { agentReleaseFilesFrom, namedByInput, type AgentFileListInput, type ConfigReleaseFile, type ReleaseTreeView } from './release-tree';
import { viewUseKeeps } from './volume-release';
import { LEDGER_VARIANT_MAX_LENGTH, ledgerVariant } from './desired';
import { viewSessionAgent, viewVariantFor, type DeclaredAgentRoster } from './session-agent';
import {
  AGENT_FILES_WITHOUT_FILE_READ,
  AGENT_SWITCH_NEEDS_NEW_SESSION,
  AGENT_SWITCH_NEEDS_NEW_SESSION_CODE,
  CLONE_NEEDS_WHOLE_CONFIG_READ,
  objectRulePrint,
  VIEW_SHIPS_USE_SET,
  viewKey,
  viewModeOn,
  viewOf,
  viewPrincipalOf,
  viewAgentSwitchRefusal,
  viewMayClone,
  viewReadsWholeConfig,
  type ConfigViewFacts,
  type PersonRule,
} from './view';

const AGENT_SA = '00000000-0000-4000-8000-0000000000a1';
const OWNER = '00000000-0000-4000-8000-0000000000b1';
const SEED = { version: 'vc_0000000000000000000000000001', at: '2026-12-10T00:00:00.000Z' };

function grant(path: string, level: FolderGrant['level'], principalId = AGENT_SA, principalType: FolderGrant['principalType'] = 'agent'): FolderGrant {
  return { grantId: `${principalId}:${path}:${level}`, path, level, principalType, principalId, source: 'manual' } as FolderGrant;
}

/** An agent's facts; IAM lets the agent read files unless `agentFileRead` says otherwise. */
function facts(over: Partial<ConfigViewFacts> = {}): ConfigViewFacts {
  return { root: 'kortix.yaml', principal: { kind: 'agent', agent: 'alpha' }, grants: [], person: null, agentFileRead: true, ...over };
}

const EVERY: ObjectRule = { usable: () => true, everyUsable: true };
function person(over: Partial<PersonRule> = {}): PersonRule {
  return { fileRead: true, agent: EVERY, skill: EVERY, objects: '*|*', ...over };
}
const owner = (rule: Partial<PersonRule> = {}) => facts({ principal: { kind: 'owner', userId: OWNER }, person: person(rule), agentFileRead: null });

const FILES = ['kortix.yaml', 'AGENTS.md', 'agents/alpha.yaml', 'agents/beta.yaml', 'skills/research/SKILL.md', 'notes/plan.md', 'notes/private.md'];
const readSet = (f: ConfigViewFacts) => FILES.filter((path) => viewOf(f).readable(path));

describe('view mode: `path_access` on and the workspace seeded', () => {
  test('the seed marker is `path_access_seed = { version, at }`, both text (PR6b `pathAccessSeedOf`)', () => {
    expect(pathAccessSeedOf({ path_access_seed: SEED })).toEqual(SEED);
    for (const marker of [undefined, null, true, {}, { version: 1, at: SEED.at }, { version: SEED.version }, { at: SEED.at }]) {
      expect(pathAccessSeedOf({ path_access_seed: marker })).toBeNull();
    }
    expect(pathAccessSeedOf(null)).toBeNull();
  });

  test('an unseeded workspace with the flag on runs as with the flag off; a seeded one with the flag off too', () => {
    // `config_volume` is available only with a Platinum key: a synthetic one, for this test.
    const saved = config.PLATINUM_API_KEY;
    config.PLATINUM_API_KEY = 'pt_synthetic_view_mode';
    try {
      const on = { experimental: { config_volume: true, path_access: true } };
      const off = { experimental: { config_volume: true, path_access: false } };
      expect(viewModeOn({ metadata: { ...on, path_access_seed: SEED } })).toBe(true);
      expect(viewModeOn({ metadata: on })).toBe(false);
      expect(viewModeOn({ metadata: { ...on, path_access_seed: { version: SEED.version } } })).toBe(false);
      expect(viewModeOn({ metadata: { ...off, path_access_seed: SEED } })).toBe(false);
    } finally {
      config.PLATINUM_API_KEY = saved;
    }
  });
});

describe('the view key', () => {
  test('is stable: the order the grants were read in, and duplicates, change nothing', () => {
    const a = facts({ grants: [grant('/Config/notes', 'read'), grant('/Skills', 'write')] });
    const b = facts({ grants: [grant('/Skills', 'write'), grant('/Config/notes', 'read'), grant('/Config/notes', 'read')] });
    expect(viewKey(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(viewKey(b)).toBe(viewKey(a));
    expect(viewOf(b).key).toBe(viewKey(a));
  });

  test("moves with every fact: a level, a path, the principal, the root, an owner's file read and object rules, an agent's file read", () => {
    const base = facts({ grants: [grant('/Config/notes', 'read')] });
    const moved = [
      facts({ grants: [grant('/Config/notes', 'write')] }),
      facts({ grants: [grant('/Config/notes/plan.md', 'read')] }),
      facts({ grants: [grant('/Config/notes', 'read')], principal: { kind: 'agent', agent: 'beta' } }),
      facts({ grants: [grant('/Config/notes', 'read')], root: 'config/kortix.yaml' }),
      owner(),
      owner({ fileRead: false }),
      owner({ objects: '*|-,vault-' }),
      // IAM's file read for the agent: the raw read routes' gate (parity).
      facts({ grants: [grant('/Config/notes', 'read')], agentFileRead: false }),
    ].map(viewKey);
    expect(new Set([viewKey(base), ...moved]).size).toBe(moved.length + 1);
  });

  test("an object rule's print: `*` for every object, else the unnamed answer and each named id, sorted", () => {
    expect(objectRulePrint(EVERY, ['vault'])).toBe('*');
    const scoped: ObjectRule = { usable: (id) => id === 'research', everyUsable: false };
    expect(objectRulePrint(scoped, ['vault', 'research', 'vault'])).toBe('-,research+,vault-');
  });
});

describe('a seeded agent reads its grants alone (T10)', () => {
  test('no grant: no file of R, whatever its manifest allows (the seed wrote its live rule as grants)', () => {
    expect(readSet(facts())).toEqual([]);
    expect(readSet(facts({ grants: [grant('/Config/notes', 'read')] }))).toEqual(['notes/plan.md', 'notes/private.md']);
    expect(readSet(facts({ grants: [grant('/Agents/alpha.yaml', 'manage'), grant('/Skills', 'read')] }))).toEqual([
      'agents/alpha.yaml',
      'skills/research/SKILL.md',
    ]);
    expect(viewOf(facts()).closed).toBeNull();
  });

  test("IAM refuses the agent `project.file.read`: no grant opens a /Skills or /Config file, as the raw read routes' gate refuses its session every file; /Agents stays (Q3)", () => {
    const grants = [grant('/Agents', 'read'), grant('/Skills', 'read'), grant('/Config', 'write')];
    expect(readSet(facts({ grants }))).toEqual(FILES);
    expect(AGENT_FILES_WITHOUT_FILE_READ).toBe(true);
    const refused = facts({ grants, agentFileRead: false });
    expect(readSet(refused)).toEqual(['agents/alpha.yaml', 'agents/beta.yaml']);
    // An agent's prompt takes its agent file's level: it stays with the agent file.
    expect(['agents/alpha.md', 'agents/alpha/prompt.md', 'skills/x/SKILL.md'].map(viewOf(refused).readable)).toEqual([true, true, false]);
    // A root in a folder: the same, beside it.
    const nestedRefused = facts({ root: 'config/kortix.yaml', grants, agentFileRead: false });
    expect(['config/agents/alpha.yaml', 'config/agents/alpha.md', 'config/skills/x/SKILL.md', 'config/kortix.yaml'].map(viewOf(nestedRefused).readable)).toEqual([true, true, false, false]);
  });

  test('a file grant opens that one file and no sibling', () => {
    const view = viewOf(facts({ grants: [grant('/Config/notes/plan.md', 'read')] }));
    expect(view.readable('notes/plan.md')).toBe(true);
    expect(view.readable('notes/private.md')).toBe(false);
    expect(view.readable('notes/plan.md.bak')).toBe(false);
    expect(view.key).not.toBe(viewOf(facts()).key);
  });
});

describe('a root in a folder (`config/kortix.yaml`) widens no view (#14151): the level tree path decides', () => {
  const NESTED_FILES = [
    'config/kortix.yaml',
    'config/agents/alpha.yaml',
    'config/agents/alpha.md',
    'config/skills/research/SKILL.md',
    'config/skills/research/notes.md',
    'config/workflows/plan.md',
    'skills/top/SKILL.md',
  ];
  const nested = (over: Partial<ConfigViewFacts> = {}) => facts({ root: 'config/kortix.yaml', ...over });
  const readNested = (f: ConfigViewFacts) => NESTED_FILES.filter((path) => viewOf(f).readable(path));

  test('an agent without read on /Skills gets no `config/skills/**` file: a skill beside the root is /Skills, never /Config', () => {
    expect(readNested(nested({ grants: [grant('/Config', 'read')] }))).toEqual(['config/kortix.yaml', 'config/workflows/plan.md']);
    // The same grant beside a root at the top: no skill file either.
    expect(readSet(facts({ grants: [grant('/Config', 'read')] }))).toEqual(['kortix.yaml', 'AGENTS.md', 'notes/plan.md', 'notes/private.md']);
    // `/Config/config/skills` names no path a skill takes its level from.
    expect(readNested(nested({ grants: [grant('/Config/config/skills', 'read')] }))).toEqual([]);
  });

  test('read on /Skills opens the skills beside the root and the top `skills/`; a skill grant opens that skill alone', () => {
    const both = [grant('/Config', 'read'), grant('/Skills', 'read')];
    expect(readNested(nested({ grants: both }))).toEqual(NESTED_FILES.filter((path) => !path.startsWith('config/agents/')));
    expect(readNested(nested({ grants: [grant('/Skills', 'read')] }))).toEqual(['config/skills/research/SKILL.md', 'config/skills/research/notes.md', 'skills/top/SKILL.md']);
    expect(readNested(nested({ grants: [grant('/Config', 'read'), grant('/Skills/research', 'read')] }))).toEqual([
      'config/kortix.yaml',
      'config/skills/research/SKILL.md',
      'config/skills/research/notes.md',
      'config/workflows/plan.md',
    ]);
  });

  test("an agent's prompt beside its file takes the agent file's level (PR6b); a file grant below the root's folder opens that file", () => {
    expect(readNested(nested({ grants: [grant('/Agents/alpha.yaml', 'read')] }))).toEqual(['config/agents/alpha.yaml', 'config/agents/alpha.md']);
    expect(readNested(nested({ grants: [grant('/Config/config/workflows/plan.md', 'read')] }))).toEqual(['config/workflows/plan.md']);
  });

  test("an owner's view reads by `project.file.read` at /Skills and /Config alike: the root moves nothing", () => {
    const ownerNested = (fileRead: boolean) => facts({ root: 'config/kortix.yaml', principal: { kind: 'owner', userId: OWNER }, person: person({ fileRead }) });
    expect(readNested(ownerNested(true))).toEqual(NESTED_FILES);
    expect(readNested(ownerNested(false))).toEqual(['config/agents/alpha.yaml', 'config/agents/alpha.md']);
  });
});

describe('a config grant opens config paths only (PR6b): workspace content is in /Project', () => {
  test('a /Config grant, or an owner with `project.file.read`, reads no `memory/` and no `apps/<slug>/` file', () => {
    const CONTENT = ['memory/notes.md', 'apps/site/index.html'];
    const readsAny = (f: ConfigViewFacts) => CONTENT.some((path) => viewOf(f).readable(path));
    expect(readsAny(facts({ grants: [grant('/Config', 'write')] }))).toBe(false);
    expect(readsAny(facts({ grants: [grant('/Config/memory', 'read'), grant('/Config/apps', 'read')] }))).toBe(false);
    expect(readsAny(owner())).toBe(false);
    // A file directly in `apps/` is no app's: it is config.
    expect(viewOf(facts({ grants: [grant('/Config', 'read')] })).readable('apps/README.md')).toBe(true);
  });
});

describe("the owner's view (`view:*`, a workspace with no agents): PR5's read rule with IAM's answers", () => {
  test('a session gets its owner’s view; My Kortix keeps its own variant; no agent and agents declared is `none`', () => {
    expect(viewVariantFor(null, { readable: true, governed: false })).toBe('view:*');
    expect(viewVariantFor('default', { readable: true, governed: false })).toBe('view:*');
    expect(viewVariantFor('alpha', { readable: true, governed: true })).toBe('view:alpha');
    expect(viewVariantFor(null, { readable: true, governed: true })).toBe('none');
    expect(viewVariantFor('mykortix', { readable: true, governed: true })).toBe('mykortix');
    expect(viewPrincipalOf('view:*', OWNER)).toEqual({ kind: 'owner', userId: OWNER });
    expect(viewPrincipalOf('view:alpha', OWNER)).toEqual({ kind: 'agent', agent: 'alpha' });
    expect(viewPrincipalOf('project', OWNER)).toBeNull();
    expect(viewOf(owner()).principal).toBe(`owner:${OWNER}`);
  });

  test('`project.file.read` reads /Skills and /Config; without it, neither (/Agents reads with no action)', () => {
    expect(readSet(owner())).toEqual(FILES);
    expect(readSet(owner({ fileRead: false }))).toEqual(['agents/alpha.yaml', 'agents/beta.yaml']);
  });

  test('a closed agent or skill marks the view: its files are hidden at each version (`viewReaderAt`), and no clone', () => {
    const closedSkill: ObjectRule = { usable: (id) => id !== 'vault', everyUsable: false };
    const view = viewOf(owner({ skill: closedSkill, objects: '*|+,vault-' }));
    expect(view.closed).toEqual({ agent: EVERY, skill: closedSkill });
    expect(viewReadsWholeConfig(view, 'kortix.yaml')).toBe(false);
    expect(viewReadsWholeConfig(viewOf(owner()), 'kortix.yaml')).toBe(true);
  });

  test('`view:*` cuts the whole compile by what the owner reads', () => {
    const compiled = JSON.stringify({ agent: { build: {} }, skills: { research: 'skills/research', vault: 'skills/vault' } });
    const cut = JSON.parse(cutViewGovernance(compiled, null, (path) => path !== 'skills/vault/SKILL.md')!);
    expect(cut.skills).toEqual({ research: 'skills/research' });
  });
});

describe('the use set U always ships (OQ1 / AD31)', () => {
  test('the switch is on', () => {
    expect(VIEW_SHIPS_USE_SET).toBe(true);
  });

  test("an agent's view compile keeps its granted skills and tools whatever it reads, and drops every other name", () => {
    const compiled = JSON.stringify({
      agent: { alpha: { permission: { skill: { '*': 'deny', research: 'allow' } }, tools: { '*': false, report: true } } },
      skills: { research: 'skills/research', vault: 'skills/vault' },
      project_tools: { report: 'tools/report.ts', wipe: 'tools/wipe.ts' },
      manifest_issues: [
        { path: 'agents.alpha.model', message: 'own issue', severity: 'warning' },
        { path: 'agents.beta.prompt_file', message: 'another agent', severity: 'error' },
        { path: 'skills.vault', message: 'a dropped skill', severity: 'warning' },
        { path: 'skills.research', message: 'a kept skill', severity: 'warning' },
        { path: 'project', message: 'a root section', severity: 'warning' },
      ],
    });
    const cut = JSON.parse(cutViewGovernance(compiled, 'alpha', null)!);
    expect(cut.skills).toEqual({ research: 'skills/research' });
    expect(cut.project_tools).toEqual({ report: 'tools/report.ts' });
    expect(cut.manifest_issues.map((issue: { path: string }) => issue.path)).toEqual(['agents.alpha.model', 'skills.research', 'project']);
    expect(JSON.stringify(cut)).not.toContain('vault');
    expect(JSON.stringify(cut)).not.toContain('wipe');
    expect(JSON.stringify(cut)).not.toContain('agents.beta');
  });
});

describe('the manifest issues of a view: only those in its files, none that names another agent', () => {
  const compiled = JSON.stringify({
    agent: { alpha: { permission: { skill: { '*': 'deny', research: 'allow' } } } },
    skills: { research: 'skills/research' },
    manifest_issues: [
      { path: 'agents.alpha.model', message: 'own issue', severity: 'error', file: 'agents/alpha.yaml' },
      { path: 'agents', message: 'agents.beta: duplicate of agents/beta.yaml', severity: 'error' },
      { path: 'agents', message: 'agents must be a map', severity: 'error' },
      { path: 'default_agent', message: 'default_agent gamma is not declared', severity: 'error' },
      { path: 'project', message: 'a root section', severity: 'error' },
      { path: 'skills.research', message: 'no description', severity: 'error', file: 'skills/research/SKILL.md' },
      { path: 'tools', message: 'a module of beta-tools is missing', severity: 'error', file: 'notes/private.md' },
      { path: 'tools', message: 'a module is missing', severity: 'error', file: 'notes/private.md' },
      { path: 'agents.gamma.prompt', message: 'an agent the runtime dropped', severity: 'error' },
    ],
  });
  const kept = (readable: (path: string) => boolean) =>
    (JSON.parse(cutViewGovernance(compiled, 'alpha', null, { readable, root: 'kortix.yaml', agents: new Set(['alpha', 'beta']) })!).manifest_issues ?? []).map(
      (issue: { path: string; message: string }) => `${issue.path}: ${issue.message}`,
    );

  test('an agent that reads no config file keeps its own issues and those of its use set alone', () => {
    expect(kept(() => false)).toEqual(['agents.alpha.model: own issue', 'skills.research: no description']);
  });

  test('an agent that reads the root keeps the root issues that name no other agent (an issue path names one too)', () => {
    expect(kept((path) => path === 'kortix.yaml')).toEqual([
      'agents.alpha.model: own issue',
      'agents: agents must be a map',
      'project: a root section',
      'skills.research: no description',
    ]);
  });

  test("an issue of its own agent that names another agent is dropped; a name the cut set already holds is kept", () => {
    const own = JSON.stringify({
      agent: { alpha: {}, helper: {} },
      manifest_issues: [
        { path: 'agents.alpha.subagents', message: 'subagent "secret-billing" is off', severity: 'error' },
        { path: 'agents.alpha.subagents', message: 'subagent "helper" has no model', severity: 'warning' },
        { path: 'agents.alpha.model', message: 'own issue', severity: 'error' },
      ],
    });
    const cut = JSON.parse(cutViewGovernance(own, 'alpha', null, { readable: () => true, root: 'kortix.yaml', agents: new Set(['alpha', 'helper', 'secret-billing']) })!);
    expect(cut.manifest_issues.map((issue: { message: string }) => issue.message)).toEqual(['subagent "helper" has no model', 'own issue']);
    expect(JSON.stringify(cut)).not.toContain('secret-billing');
  });

  test("the owner's view (`view:*`): no stub and no issue names a declared agent whose file the owner cannot read; a built-in's stub stays", () => {
    const owner = JSON.stringify({
      agent: { 'secret-billing': { disable: true }, open: { disable: true }, plan: { disable: true }, build: { disable: true } },
      manifest_issues: [
        { path: 'default_agent', message: '"secret-billing" has `enabled: false`; the default agent must be enabled.', severity: 'error' },
        { path: 'project', message: 'see "open"', severity: 'warning' },
        { path: 'project', message: 'see "plan"', severity: 'warning' },
      ],
    });
    const closed = new Set(['agents/secret-billing.yaml', 'agents/plan.yaml']);
    const readable = (path: string) => !closed.has(path);
    const cut = JSON.parse(cutViewGovernance(owner, null, readable, { readable, root: 'kortix.yaml', agents: new Set(['secret-billing', 'open', 'plan']) })!);
    expect(Object.keys(cut.agent).sort()).toEqual(['build', 'open', 'plan']);
    expect(cut.manifest_issues.map((issue: { message: string }) => issue.message)).toEqual(['see "open"']);
    expect(JSON.stringify(cut)).not.toContain('secret-billing');
  });

  test("a file it reads keeps its issues; `beta-tools` is no mention of `beta`", () => {
    expect(kept(() => true)).toContain('tools: a module of beta-tools is missing');
    expect(kept(() => true)).toContain('tools: a module is missing');
    expect(kept(() => true).some((line: string) => /\bbeta\b|gamma/.test(line.replace('beta-tools', '')))).toBe(false);
  });
});

describe('the other named switches', () => {
  const on = { projectId: AGENT_SA, metadata: { experimental: { config_volume: true, path_access: true } } };

  test('OQ2 / AD32: outside view mode (flag off, or on and unseeded) no change is refused, with no query', async () => {
    expect(AGENT_SWITCH_NEEDS_NEW_SESSION).toBe(true);
    const off = { projectId: AGENT_SA, metadata: { experimental: { config_volume: true, path_access: false }, path_access_seed: SEED } };
    for (const project of [off, on]) {
      for (const change of ['store', 'turn'] as const) {
        expect(await viewAgentSwitchRefusal(project, 'alpha', 'beta', change)).toBeNull();
        expect(await viewAgentSwitchRefusal(project, 'alpha', 'default', change)).toBeNull();
        expect(await viewAgentSwitchRefusal(project, 'default', 'beta', change)).toBeNull();
      }
    }
  });

  test('OQ2 / AD32: no change is no refusal (no query): the same agent; a turn that names `default` or none; My Kortix', async () => {
    const seeded = { ...on, metadata: { ...on.metadata, path_access_seed: SEED } };
    for (const change of ['store', 'turn'] as const) {
      expect(await viewAgentSwitchRefusal(seeded, 'alpha', 'alpha', change)).toBeNull();
      expect(await viewAgentSwitchRefusal(seeded, 'alpha', ' alpha ', change)).toBeNull();
      expect(await viewAgentSwitchRefusal(seeded, 'default', 'default', change)).toBeNull();
      expect(await viewAgentSwitchRefusal(seeded, null, 'default', change)).toBeNull();
      expect(await viewAgentSwitchRefusal(seeded, 'mykortix', 'beta', change)).toBeNull();
    }
    for (const requested of [null, '', 'default']) expect(await viewAgentSwitchRefusal(seeded, 'alpha', requested, 'turn')).toBeNull();
  });

  test('OQ2 / AD32: a session keeps the agent it is bound to; `default` never follows the project default, a dropped agent is not re-pointed', () => {
    const roster: DeclaredAgentRoster = { enabled: ['alpha', 'beta'], defaultAgent: 'alpha', readable: true, governed: true, onlyDeclared: true };
    expect(viewSessionAgent('beta', roster)).toBe('beta');
    for (const bound of [null, undefined, '', 'default', ' default ']) expect(viewSessionAgent(bound, roster)).toBeNull();
    // The manifest dropped `gamma`: the flag-off resolver would re-point it to `alpha`.
    expect(viewSessionAgent('gamma', roster)).toBeNull();
    expect(viewVariantFor(viewSessionAgent('default', roster), roster)).toBe('none');
    // A workspace with no agents: the owner's view, whatever the binding.
    const ungoverned: DeclaredAgentRoster = { enabled: [], defaultAgent: null, readable: true, governed: false };
    expect(viewVariantFor(viewSessionAgent('default', ungoverned), ungoverned)).toBe('view:*');
    // A roster no one can read proves nothing: no agent's view (`none`); My Kortix keeps its own release.
    const unreadable: DeclaredAgentRoster = { enabled: [], defaultAgent: null, readable: false, governed: false };
    expect(viewVariantFor(viewSessionAgent('beta', unreadable), unreadable)).toBe('none');
    expect(viewVariantFor(viewSessionAgent('mykortix', unreadable), unreadable)).toBe('mykortix');
  });

  test("OQ2 / AD32: the proxy's agent-switch 409 fails a prompt delivery; any other 409 stays retryable", async () => {
    const refusal = (body: unknown) => new Response(JSON.stringify(body), { status: 409, headers: { 'content-type': 'application/json' } });
    const thrown = await throwIfPromptRefused(refusal({ error: 'Start a new session.', code: AGENT_SWITCH_NEEDS_NEW_SESSION_CODE })).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(PromptDeliveryRefused);
    expect([(thrown as PromptDeliveryRefused).status, (thrown as PromptDeliveryRefused).code]).toEqual([409, AGENT_SWITCH_NEEDS_NEW_SESSION_CODE]);
    expect(await throwIfPromptRefused(refusal({ error: 'busy', code: 'SESSION_BUSY' }))).toBeUndefined();
  });

  test('OQ3 / AD33: a clone needs read on /Agents, /Skills and /Config', () => {
    expect(CLONE_NEEDS_WHOLE_CONFIG_READ).toBe(true);
    expect(viewReadsWholeConfig(viewOf(facts()), 'kortix.yaml')).toBe(false);
    const all = [grant('/Agents', 'read'), grant('/Skills', 'read'), grant('/Config', 'read')];
    expect(viewReadsWholeConfig(viewOf(facts({ grants: all })), 'kortix.yaml')).toBe(true);
    expect(viewReadsWholeConfig(viewOf(facts({ grants: all.slice(0, 2) })), 'kortix.yaml')).toBe(false);
    expect(viewReadsWholeConfig(viewOf(facts({ grants: [grant('/Agents', 'read'), grant('/Skills', 'read'), grant('/Config/notes', 'read')] })), 'kortix.yaml')).toBe(false);
    // A nested root: its agent folder sits beside it.
    expect(viewReadsWholeConfig(viewOf(facts({ root: 'config/kortix.yaml', grants: all })), 'config/kortix.yaml')).toBe(true);
    expect(viewReadsWholeConfig(viewOf(owner({ fileRead: false })), 'kortix.yaml')).toBe(false);
  });

  test('OQ3 / AD33: a clone also needs read on /Project (it holds `memory/` and `apps/<slug>/`): IAM\'s `project.file.read`', () => {
    const all = [grant('/Agents', 'read'), grant('/Skills', 'read'), grant('/Config', 'read')];
    const whole = viewOf(facts({ grants: all }));
    expect([whole.readsProject, viewMayClone(whole, 'kortix.yaml')]).toEqual([true, true]);
    // The whole config tree, no /Project read: no clone.
    expect(viewMayClone({ ...whole, readsProject: false }, 'kortix.yaml')).toBe(false);
    const refused = viewOf(facts({ grants: all, agentFileRead: false }));
    expect([refused.readsProject, viewMayClone(refused, 'kortix.yaml')]).toEqual([false, false]);
    expect([viewOf(owner()).readsProject, viewMayClone(viewOf(owner()), 'kortix.yaml')]).toEqual([true, true]);
    expect([viewOf(owner({ fileRead: false })).readsProject, viewMayClone(viewOf(owner({ fileRead: false })), 'kortix.yaml')]).toEqual([false, false]);
  });
});

describe("the use set ships what the agent's config names; what its files reach ships only where the view reads it (#14190)", () => {
  /** One synthetic tree: a skill text that links out, a tool that imports out, a one-file package beside a private file. */
  const TREE: Record<string, string> = {
    'AGENTS.md': '# Rules\n',
    'apps/site/index.html': 'APP\n',
    'memory/notes.md': 'MEMORY\n',
    'pkg/index.ts': 'export {}\n',
    'pkg/private.md': 'PKG-PRIVATE\n',
    'prompts/key.ts': 'export const key = 1\n',
    'prompts/plan.md': 'The plan.\n',
    'prompts/private.md': 'PRIVATE\n',
    'shared/pack/a.md': 'A\n',
    'skills/research/SKILL.md':
      'See [vault](../vault), [private](../../prompts/private.md), [plan](../../prompts/plan.md), [memory](../../memory/notes.md), [app](../../apps/site/index.html).\n',
    'skills/vault/SKILL.md': 'VAULT\n',
    'tools/lib/http.ts': 'export const http = 1\n',
    'tools/search.ts': "import { key } from '../prompts/key'\nimport { http } from './lib/http'\nexport default { key, http }\n",
  };
  const treeView = (): ReleaseTreeView => {
    const files = new Map<string, ConfigReleaseFile>(Object.keys(TREE).sort().map((path) => [path, [path, '100644', `blob:${path}`]]));
    return {
      files: async () => files,
      read: async (blobs) => new Map(blobs.map((blob) => [blob, Buffer.from(TREE[blob.slice('blob:'.length)] ?? '')])),
      memo: { imports: new Map(), references: new Map() },
    };
  };
  const INPUT: AgentFileListInput = {
    toolModules: ['tools/search.ts'],
    skillFolders: ['skills/research'],
    packageSources: ['pkg/index.ts', './shared/pack/'],
    rootFiles: ['AGENTS.md', 'CLAUDE.md'],
    scope: 'exact',
  };
  const selected = async () => (await agentReleaseFilesFrom(treeView(), INPUT)).map(([path]) => path);

  test("the selection of a release that is no view is today's: every link target, import and package folder", async () => {
    expect(await selected()).toEqual(Object.keys(TREE).sort());
  });

  test('named: the root files, every file of a skill folder or a package source, each tool module; never a path only reached', () => {
    const named = namedByInput(INPUT);
    expect(Object.keys(TREE).sort().filter(named)).toEqual(['AGENTS.md', 'pkg/index.ts', 'shared/pack/a.md', 'skills/research/SKILL.md', 'tools/search.ts']);
  });

  test("a view keeps a reached path only where it reads it, and never workspace content (`memory/`, `apps/<slug>/`)", async () => {
    // The view reads the plan and the tool's helper; it "reads" workspace content too, which still never ships.
    const reads = new Set(['prompts/plan.md', 'tools/lib/http.ts', 'memory/notes.md', 'apps/site/index.html']);
    const keep = viewUseKeeps(INPUT, (path) => reads.has(path));
    expect((await selected()).filter(keep)).toEqual([
      'AGENTS.md',
      'pkg/index.ts',
      'prompts/plan.md',
      'shared/pack/a.md',
      'skills/research/SKILL.md',
      'tools/lib/http.ts',
      'tools/search.ts',
    ]);
  });
});

describe('the ledger variant fits `config_releases.variant` (varchar 255)', () => {
  const KEY = 'f'.repeat(64);
  test('the longest legal agent name: `view:<128 characters>#<key>`, as is', () => {
    const longest = `a${'b'.repeat(127)}`;
    expect(SLUG_RE.test(longest)).toBe(true);
    expect(SLUG_RE.test(`${longest}c`)).toBe(false);
    const variant = ledgerVariant(`view:${longest}`, false, { key: KEY });
    expect(variant).toBe(`view:${longest}#${KEY}`);
    expect(variant.length).toBe(198);
    expect(variant.length).toBeLessThanOrEqual(LEDGER_VARIANT_MAX_LENGTH);
  });

  test('a longer stored `agent_name` (no manifest rule binds it) ships its sha256: at most 255, one per name', () => {
    const long = ledgerVariant(`view:${'x'.repeat(300)}`, true, { key: KEY });
    expect(long).toMatch(/^view:sha256:[0-9a-f]{64}#f{64}$/);
    expect(long.length).toBeLessThanOrEqual(LEDGER_VARIANT_MAX_LENGTH);
    expect(ledgerVariant(`view:${'x'.repeat(300)}`, false, { key: KEY })).toBe(long);
    expect(ledgerVariant(`view:${'y'.repeat(300)}`, true, { key: KEY })).not.toBe(long);
  });

  test('flag off: the variants of today', () => {
    expect(ledgerVariant('project', true)).toBe('project');
    expect(ledgerVariant(`agent:${'a'.repeat(128)}`, false)).toBe(`agent:${'a'.repeat(128)}#governance-only`);
  });
});
