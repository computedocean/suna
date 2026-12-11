import { describe, expect, test } from 'bun:test';
import type { FolderGrant, FolderSubject } from '../drives/folders';
import type { Verdict } from './authorize';
import type { Credential } from './actor';
import type { AgentGrant } from '@kortix/db';
import {
  AD20_COMPARES_PATH_GRANTS,
  AGENT_CONTENT_KEYS,
  AGENT_WRITE_KEYS,
  skillReadLevel,
  skillsAdded,
  agentFileDeclarationIssue,
  agentHoldsAgent,
  agentPermissionLinesChanged,
  joinRequirements,
  mayAcceptSuggestion,
  readRequirements,
  requirementShortfall,
  type SuggestionAccepter,
  type SuggestionRequirements,
  BORROWED_CONFIG_LEVEL_CAP,
  configRouteGateActions,
  decideWrite,
  routeReadLevel,
  gateReadLevel,
  gateReadsUnder,
  roleRuleReadsEveryTop,
  configRoleRuleOthersLevel,
  sectionFileLevel,
  SUGGESTION_ACCEPT_LEVEL,
  treeLevel,
  treeWriteAction,
  writeLevel,
  type WriteLevelFacts,
  agentRule,
  agentSeedGrants,
  agentSeedLevels,
  type ConfigAccessFacts,
  configAccessLevel,
  configShareLevel,
  configWriteTargets as writeTargetsOf,
  configPathOf,
  configTreeTopLevel,
  type ConfigPathFacts,
  configPrincipalKind,
  configWriteAction,
  configWriteTargets,
  grantLevel,
  grantWithinScope,
  levelTreeOf,
  levelTreePath,
  loadConfigTreeWrites,
  loadConfigWriteFacts,
  NO_CONFIG_WRITES,
  pathLevel,
  pathLevelAtLeast,
  projectFolderLevelOf,
  roleRule,
  treePath,
} from './path-access';

const AGENT = 'project.agent.write';
const SKILL = 'project.skill.write';
const FILE = 'project.file.write';

const config = (writes: string[], hidden: ConfigPathFacts['hidden'] = null, root?: string) => ({ config: { writes: new Set(writes), hidden, ...(root ? { root } : {}) } });

describe('config write: each path needs its folder’s action', () => {
  test('agents/ needs project.agent.write, and nothing else gives it', () => {
    expect(pathLevel(config([AGENT]), 'config', 'agents/ana.md')).toBe('write');
    expect(pathLevel(config([SKILL, FILE]), 'config', 'agents/ana.md')).toBe('read');
  });

  test('skills/ needs project.skill.write, and nothing else gives it', () => {
    expect(pathLevel(config([SKILL]), 'config', 'skills/research/SKILL.md')).toBe('write');
    expect(pathLevel(config([AGENT, FILE]), 'config', 'skills/research/SKILL.md')).toBe('read');
  });

  test('every other config path needs project.file.write', () => {
    for (const path of ['tools/fetch.ts', 'workflows/daily.md', 'harnesses/opencode/opencode.json', '.kortix/opencode/agent/a.md', 'AGENTS.md', 'notes/prompt.md']) {
      expect(configWriteAction(path)).toBe(FILE);
      expect(pathLevel(config([FILE]), 'config', path)).toBe('write');
      expect(pathLevel(config([AGENT, SKILL]), 'config', path)).toBe('read');
    }
  });

  test('a file named as a folder takes that folder’s action', () => {
    expect(configWriteAction('agents')).toBe(AGENT);
    expect(configWriteAction('skills')).toBe(SKILL);
    expect(configWriteAction('agentsmith/a.md')).toBe(FILE);
  });

  test('a remove in skills/ also needs write on agents; any other path needs only itself', () => {
    expect(configWriteTargets('skills/research/SKILL.md', 'remove')).toEqual(['skills/research/SKILL.md', 'agents']);
    expect(configWriteTargets('skills/research/SKILL.md', 'write')).toEqual(['skills/research/SKILL.md']);
    expect(configWriteTargets('agents/ana.md', 'remove')).toEqual(['agents/ana.md']);
    expect(configWriteTargets('tools/fetch.ts', 'remove')).toEqual(['tools/fetch.ts']);
  });

  test('config has no manage', () => {
    expect(pathLevel(config([AGENT, SKILL, FILE]), 'config', 'agents/ana.md')).toBe('write');
  });
});

describe('config write with the root in a folder: the config folders are beside the root', () => {
  const ROOT = 'config/kortix.yaml';

  test('a path in the agents, skills or another config folder beside the root takes that folder\'s action', () => {
    expect(configWriteAction('config/agents/ana.md', ROOT)).toBe(AGENT);
    expect(configWriteAction('config/agents/ana.yaml', ROOT)).toBe(AGENT);
    expect(configWriteAction('config/agents', ROOT)).toBe(AGENT);
    expect(configWriteAction('config/skills/research/SKILL.md', ROOT)).toBe(SKILL);
    expect(configWriteAction('config/workflows/daily.md', ROOT)).toBe(FILE);
    expect(configWriteAction('config/notes/agents/a.md', ROOT)).toBe(FILE);
    expect(configWriteAction('/config/agents/ana.md', ROOT)).toBe(AGENT);
  });

  test('a path outside the root\'s folder keeps the answer of the fixed folder at the repository root', () => {
    expect(configWriteAction('agents/ana.md', ROOT)).toBe(AGENT);
    expect(configWriteAction('skills/research/SKILL.md', ROOT)).toBe(SKILL);
    expect(configWriteAction('configs/agents/ana.md', ROOT)).toBe(FILE);
  });

  test('a root at the top, or no root, answers as before', () => {
    for (const root of [undefined, null, 'kortix.yaml', 'kortix.toml', './kortix.yaml']) {
      expect(configWriteAction('agents/ana.md', root)).toBe(AGENT);
      expect(configWriteAction('config/agents/ana.md', root)).toBe(FILE);
      expect(configWriteTargets('skills/research/SKILL.md', 'remove', root)).toEqual(['skills/research/SKILL.md', 'agents']);
    }
  });

  test('a remove in the skills folder beside the root also needs write on the agents folder beside it', () => {
    expect(configWriteTargets('config/skills/research/SKILL.md', 'remove', ROOT)).toEqual(['config/skills/research/SKILL.md', 'config/agents']);
    expect(configWriteTargets('config/skills/research/SKILL.md', 'write', ROOT)).toEqual(['config/skills/research/SKILL.md']);
    expect(configWriteTargets('config/agents/ana.md', 'remove', ROOT)).toEqual(['config/agents/ana.md']);
    expect(configWriteAction('config/agents', ROOT)).toBe(AGENT);
  });

  test('a root inside a fixed config folder never loosens the answer from the repository root', () => {
    expect(configWriteAction('agents/bob.md', 'agents/kortix.yaml')).toBe(AGENT);
    expect(configWriteAction('agents/sub/bob.md', 'agents/sub/kortix.yaml')).toBe(AGENT);
    expect(configWriteAction('skills/x/SKILL.md', 'skills/kortix.yaml')).toBe(SKILL);
    expect(configWriteTargets('skills/x/SKILL.md', 'remove', 'skills/kortix.yaml')).toEqual(['skills/x/SKILL.md', 'agents']);
    // Both folders: the repository's top `skills/` and the `skills/` beside the root.
    expect(configWriteTargets('skills/skills/x/SKILL.md', 'remove', 'skills/kortix.yaml')).toEqual(['skills/skills/x/SKILL.md', 'agents', 'skills/agents']);
    // The repository's answer wins when it is not the file right.
    expect(configWriteAction('skills/agents/a.md', 'skills/kortix.yaml')).toBe(SKILL);
  });

  test('a root two folders down: only the folders beside it are config folders', () => {
    expect(configWriteAction('config/agents/a.md', 'config/sub/kortix.yaml')).toBe(FILE);
    expect(configWriteAction('config/sub/agents/a.md', 'config/sub/kortix.yaml')).toBe(AGENT);
    expect(configWriteTargets('config/sub/skills/x/SKILL.md', 'remove', 'config/sub/kortix.yaml')).toEqual(['config/sub/skills/x/SKILL.md', 'config/sub/agents']);
  });

  test('a root spelled with a leading ./ is the same root', () => {
    expect(configWriteAction('config/agents/a.md', './config/kortix.yaml')).toBe(AGENT);
    expect(configWriteTargets('config/skills/x/SKILL.md', 'remove', './config/kortix.yaml')).toEqual(['config/skills/x/SKILL.md', 'config/agents']);
  });

  test('pathLevel and loadConfigWriteFacts take the root: the agent right writes an agent prompt beside it, the file right does not', async () => {
    expect(pathLevel(config([AGENT], null, ROOT), 'config', 'config/agents/ana.md')).toBe('write');
    expect(pathLevel(config([SKILL, FILE], null, ROOT), 'config', 'config/agents/ana.md')).toBe('read');
    const asked: string[] = [];
    const ask = async (action: string): Promise<Verdict> => {
      asked.push(action);
      return action === AGENT ? { allowed: false, reason: 'project_role_insufficient' } : { allowed: true, reason: 'role' };
    };
    const targets = ['config/workflows/daily.md', ...configWriteTargets('config/skills/research/notes.md', 'remove', ROOT)];
    const { facts } = await loadConfigWriteFacts(targets, ask, ROOT);
    expect(asked).toEqual([FILE, SKILL, AGENT]);
    expect(targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'))).toBe('config/agents');
  });
});

describe('config read: the agent and skill scope', () => {
  const hidden = (path: string) => path.startsWith('skills/secret/') || path === 'agents/closed.md';

  test('a path the scope hides is none, whatever the writes', () => {
    expect(pathLevel(config([], hidden), 'config', 'skills/secret/SKILL.md')).toBe('none');
    expect(pathLevel(config([AGENT, SKILL, FILE], hidden), 'config', 'agents/closed.md')).toBe('none');
  });

  test('every other path is read', () => {
    expect(pathLevel({ config: { writes: NO_CONFIG_WRITES, hidden } }, 'config', 'skills/open/SKILL.md')).toBe('read');
    expect(pathLevel({ config: { writes: NO_CONFIG_WRITES, hidden: null } }, 'config', 'agents/closed.md')).toBe('read');
  });

  test('a store with no facts answers none', () => {
    expect(pathLevel({}, 'config', 'agents/ana.md')).toBe('none');
    expect(pathLevel(config([AGENT]), 'files', '/Users/ana')).toBe('none');
  });
});

describe('loadConfigWriteFacts asks IAM as the direct routes do', () => {
  const iam = (refused: string[]) => {
    const asked: string[] = [];
    const ask = async (action: string): Promise<Verdict> => {
      asked.push(action);
      return refused.includes(action) ? { allowed: false, reason: 'project_role_insufficient' } : { allowed: true, reason: 'role' };
    };
    return { asked, ask };
  };

  test('each action once, in the order of the paths', async () => {
    const { asked, ask } = iam([]);
    const targets = ['skills/a/SKILL.md', 'agents/x.md', 'skills/b/SKILL.md', 'tools/t.ts', 'agents'];
    const { facts, verdicts } = await loadConfigWriteFacts(targets, ask);
    expect(asked).toEqual([SKILL, AGENT, FILE]);
    expect([...facts.writes]).toEqual([SKILL, AGENT, FILE]);
    expect(facts.hidden).toBeNull();
    expect(verdicts.size).toBe(3);
    for (const path of targets) expect(pathLevel({ config: facts }, 'config', path)).toBe('write');
  });

  test('stops at the first refusal: the first path below write is the refused one', async () => {
    const { asked, ask } = iam([AGENT]);
    const targets = ['skills/a/SKILL.md', 'agents/x.md', 'tools/t.ts'];
    const { facts, verdicts } = await loadConfigWriteFacts(targets, ask);
    expect(asked).toEqual([SKILL, AGENT]);
    const below = targets.find((path) => !pathLevelAtLeast(pathLevel({ config: facts }, 'config', path), 'write'));
    expect(below).toBe('agents/x.md');
    expect(verdicts.get(AGENT)).toEqual({ allowed: false, reason: 'project_role_insufficient' });
    // Not asked: counts as not held.
    expect(pathLevel({ config: facts }, 'config', 'tools/t.ts')).toBe('read');
  });

  test('no paths, no question', async () => {
    const { asked, ask } = iam([]);
    expect((await loadConfigWriteFacts([], ask)).verdicts.size).toBe(0);
    expect(asked).toEqual([]);
  });
});

describe('files: the folder rules', () => {
  const grants: FolderGrant[] = [
    { path: '/Users/ana', level: 'write', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Research', level: 'read', principalType: 'agent', principalId: 'sa-1' },
    { path: '/Research/Q3', level: 'write', principalType: 'agent', principalId: 'sa-1' },
    { path: '/Project', level: 'read', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Project/Apps', level: 'write', principalType: 'agent', principalId: 'sa-1' },
  ];
  const files = (subject: FolderSubject) => ({ files: { grants, subject } });

  test('a grant covers its folder and everything below it, at its best level', () => {
    const agent = files({ agentId: 'sa-1', projectFolderMade: false });
    expect(pathLevel(agent, 'files', '/Research/notes.md')).toBe('read');
    expect(pathLevel(agent, 'files', '/Research/Q3/plan.md')).toBe('write');
    expect(pathLevel(agent, 'files', '/Company')).toBe('none');
  });

  test('a person’s own folder takes only its own grants; an admin manages the rest', () => {
    const admin = files({ userId: 'root', admin: true, projectFolderMade: false });
    expect(pathLevel(admin, 'files', '/Company/a.md')).toBe('manage');
    expect(pathLevel(admin, 'files', '/Users/ana/a.md')).toBe('none');
    expect(pathLevel(files({ userId: 'ana', projectFolderMade: false }), 'files', '/Users/ana/a.md')).toBe('write');
  });

  test('once the import made /Project, only the grant Kortix computes reaches it', () => {
    const made = { userId: 'ana', agentId: 'sa-1', admin: true, projectFolderMade: true };
    expect(pathLevel(files(made), 'files', '/Project/Apps/x')).toBe('read');
    expect(pathLevel(files({ ...made, userId: 'bob' }), 'files', '/Project/Apps/x')).toBe('none');
    expect(pathLevel(files({ ...made, projectFolderMade: false }), 'files', '/Project/Apps/x')).toBe('manage');
  });

  test('a person’s /Project level: write with file write and push, read with file read, else none', () => {
    expect(projectFolderLevelOf({ read: true, write: true, push: true })).toBe('write');
    expect(projectFolderLevelOf({ read: true, write: true, push: false })).toBe('read');
    expect(projectFolderLevelOf({ read: false, write: true, push: true })).toBe('write');
    expect(projectFolderLevelOf({ read: true, write: false, push: true })).toBe('read');
    expect(projectFolderLevelOf({ read: false, write: false, push: true })).toBeNull();
  });
});

// ─── path_access on (Drive-style Access Plan A2.2) ─────────────────────────

describe('treePath: config paths in the config tree', () => {
  test('root at the top: agent files beside it are /Agents, skills /Skills, every other path /Config', () => {
    expect(treePath('agents/alpha.yaml', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(treePath('agents/alpha.yml', 'kortix.yaml')).toBe('/Agents/alpha.yml');
    expect(treePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Skills/triage/SKILL.md');
    expect(treePath('skills', 'kortix.yaml')).toBe('/Skills');
    expect(treePath('workflows/daily.md', 'kortix.yaml')).toBe('/Config/workflows/daily.md');
    expect(treePath('kortix.yaml', 'kortix.yaml')).toBe('/Config/kortix.yaml');
  });

  test('the agent folder holds agent files one level deep, .yaml or .yml only; the rest of it is /Config', () => {
    expect(treePath('agents/sub/alpha.yaml', 'kortix.yaml')).toBe('/Config/agents/sub/alpha.yaml');
    expect(treePath('agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.md');
    expect(treePath('agents', 'kortix.yaml')).toBe('/Config/agents');
    expect(treePath('agentsmith/alpha.yaml', 'kortix.yaml')).toBe('/Config/agentsmith/alpha.yaml');
  });

  test('root in a folder (#14151): the agent and skill folders beside it are /Agents and /Skills; the repository root\'s are /Config', () => {
    const nested = 'config/kortix.yaml';
    expect(treePath('config/agents/alpha.yaml', nested)).toBe('/Agents/alpha.yaml');
    expect(treePath('agents/alpha.yaml', nested)).toBe('/Config/agents/alpha.yaml');
    expect(treePath('config/kortix.yaml', nested)).toBe('/Config/config/kortix.yaml');
    expect(treePath('config/skills/triage/SKILL.md', nested)).toBe('/Skills/triage/SKILL.md');
    expect(treePath('config/skills', nested)).toBe('/Skills');
    expect(treePath('skills/triage/SKILL.md', nested)).toBe('/Config/skills/triage/SKILL.md');
    expect(treePath('config/skillset/a.md', nested)).toBe('/Config/config/skillset/a.md');
    // At the top, the skills folder beside the root is the repository's own.
    expect(treePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Skills/triage/SKILL.md');
  });
});

/** `may` holding exactly `actions`. */
const holds = (...actions: string[]) => (action: string) => actions.includes(action);

describe('roleRule: today\'s write action decides, per top folder', () => {
  test('/Agents: manage with project.agent.write, else read', () => {
    expect(roleRule(holds(AGENT), 'agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('manage');
    expect(roleRule(holds(SKILL, FILE), 'agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('read');
  });

  test('/Skills: write with project.skill.write, else read', () => {
    expect(roleRule(holds(SKILL), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md')).toBe('write');
    expect(roleRule(holds(AGENT, FILE), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md')).toBe('read');
  });

  test('/Config: the action of the config path, as today (project.file.write; agents/ files project.agent.write)', () => {
    expect(roleRule(holds(FILE), 'workflows/daily.md', '/Config/workflows/daily.md')).toBe('write');
    expect(roleRule(holds(AGENT, SKILL), 'workflows/daily.md', '/Config/workflows/daily.md')).toBe('read');
    expect(roleRule(holds(AGENT), 'agents/alpha.md', '/Config/agents/alpha.md')).toBe('write');
    expect(roleRule(holds(FILE), 'agents/alpha.md', '/Config/agents/alpha.md')).toBe('read');
  });

  test('root in a folder: an agent file beside it takes project.agent.write, as agents/<n>.yaml does; flag off, check 2 still asks project.file.write', () => {
    expect(configWriteAction('config/agents/alpha.yaml')).toBe(FILE);
    expect(roleRule(holds(AGENT), 'config/agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('manage');
    expect(roleRule(holds(FILE), 'config/agents/alpha.yaml', '/Agents/alpha.yaml')).toBe('read');
  });

  test('root in a folder: an agent file there takes project.agent.write, as beside a root at the top; manage with it, read without it', () => {
    const root = 'config/kortix.yaml';
    expect(configWriteAction('config/agents/alpha.yaml', root)).toBe(AGENT);
    expect(roleRule(holds(AGENT), 'config/agents/alpha.yaml', '/Agents/alpha.yaml', true, root)).toBe('manage');
    expect(roleRule(holds(FILE), 'config/agents/alpha.yaml', '/Agents/alpha.yaml', true, root)).toBe('read');
    expect(agentRule(holds(AGENT), 'config/agents/alpha.yaml', '/Agents/alpha.yaml', true, root)).toBe('manage');
    expect(roleRule(holds(AGENT), 'config/agents/alpha.md', '/Config/config/agents/alpha.md', true, root)).toBe('write');
    expect(roleRule(holds(FILE), 'config/agents/alpha.md', '/Config/config/agents/alpha.md', true, root)).toBe('read');
    expect(roleRule(holds(SKILL), 'config/skills/triage/SKILL.md', '/Config/config/skills/triage/SKILL.md', true, root)).toBe('write');
  });
});

describe('agentRule: its list ∩ ceiling holds the path\'s write action, or it reads', () => {
  const paths: Array<[string, string, string]> = [
    ['agents/alpha.yaml', '/Agents/alpha.yaml', AGENT],
    ['skills/triage/SKILL.md', '/Skills/triage/SKILL.md', SKILL],
    ['workflows/daily.md', '/Config/workflows/daily.md', FILE],
  ];
  for (const [path, tree, action] of paths) {
    test(`${path}: write (manage in /Agents) with ${action}, read without it`, () => {
      const up = action === AGENT ? 'manage' : 'write';
      expect(agentRule(holds(action), path, tree)).toBe(up);
      expect(agentRule(holds(AGENT, SKILL, FILE), path, tree)).toBe(up);
      expect(agentRule(holds(...[AGENT, SKILL, FILE].filter((a) => a !== action)), path, tree)).toBe('read');
      expect(agentRule(holds(), path, tree)).toBe('read');
    });
  }
});

describe('configPrincipalKind: the principal behind a credential', () => {
  const session = (extra: Partial<Extract<Credential, { kind: 'agent_session' }>>): Credential => ({
    kind: 'agent_session',
    tokenId: 't',
    projectId: 'p',
    sessionId: 's',
    agentGrant: null,
    serviceAccountId: 'sa',
    activated: false,
    ...extra,
  });

  test('people, service accounts, agents and borrowed sessions', () => {
    expect(configPrincipalKind({ kind: 'jwt' }, null)).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: null }, { sessionId: null, agentGrant: null })).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: null }, null)).toBe('person');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: 'p' }, { sessionId: 's', agentGrant: null })).toBe('borrowed');
    expect(configPrincipalKind({ kind: 'pat', tokenId: 't', projectId: 'p' }, { sessionId: null, agentGrant: { agent: 'mykortix', permissions: 'all', connectors: 'all', env: 'all' } })).toBe('borrowed');
    expect(configPrincipalKind({ kind: 'service_account', serviceAccountId: 'sa' }, null)).toBe('service_account');
    expect(configPrincipalKind(session({ agentPrincipal: true }), null)).toBe('agent');
    // An agent key: no session, governed.
    expect(configPrincipalKind(session({ sessionId: null, serviceAccountKey: true, agentPrincipal: true }), null)).toBe('agent');
    // A bot key: no session, no governed grant.
    expect(configPrincipalKind(session({ sessionId: null, serviceAccountKey: true }), null)).toBe('service_account');
    // A session that is no governed agent and is not activated acts as its launcher.
    expect(configPrincipalKind(session({}), null)).toBe('borrowed');
    // An activated session (its service account has a role) acts as its agent; an activated bot key stays a service account.
    expect(configPrincipalKind(session({ activated: true }), null)).toBe('agent');
    expect(configPrincipalKind(session({ activated: true, sessionId: null, serviceAccountKey: true }), null)).toBe('service_account');
    expect(configPrincipalKind({ kind: 'sandbox' }, null)).toBe('person');
  });
});

describe('grantLevel: a grant covers its path and below it', () => {
  const grants: FolderGrant[] = [
    { path: '/Config', level: 'read', principalType: 'user', principalId: 'ana' },
    { path: '/Config/workflows/team', level: 'write', principalType: 'user', principalId: 'ana' },
    { path: '/Agents/alpha.yaml', level: 'manage', principalType: 'user', principalId: 'ana' },
  ];

  test('a folder grant reaches every depth below it; a deeper grant raises its own subtree only', () => {
    expect(grantLevel(grants, '/Config/workflows/daily.md')).toBe('read');
    expect(grantLevel(grants, '/Config/workflows/team/a/b.md')).toBe('write');
    expect(grantLevel(grants, '/Config/workflows/teammate.md')).toBe('read');
  });

  test('a file grant covers that file alone', () => {
    expect(grantLevel(grants, '/Agents/alpha.yaml')).toBe('manage');
    expect(grantLevel(grants, '/Agents/beta.yaml')).toBe('none');
    expect(grantLevel(grants, '/Agents/alpha.yaml.bak')).toBe('none');
    expect(grantLevel(grants, '/Agents')).toBe('none');
  });

  test('no grant: none', () => {
    expect(grantLevel([], '/Skills/triage/SKILL.md')).toBe('none');
  });
});

describe('configAccessLevel: the best of the rule and the grants', () => {
  const access = (kind: ConfigAccessFacts['kind'], grants: FolderGrant[] = [], root = 'kortix.yaml'): ConfigAccessFacts => ({ kind, root, grants });
  const facts = (writes: string[], hidden: ConfigPathFacts['hidden'] = null) => ({ writes: new Set(writes), hidden });

  test('a grant raises a path the rule reads; the rule keeps a level above a grant', () => {
    const grants: FolderGrant[] = [{ path: '/Skills/triage', level: 'write', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('skills/triage/SKILL.md', facts([]), access('person', grants))).toBe('write');
    expect(configAccessLevel('skills/other/SKILL.md', facts([]), access('person', grants))).toBe('read');
    const low: FolderGrant[] = [{ path: '/Agents', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('agents/alpha.yaml', facts([AGENT]), access('person', low))).toBe('manage');
  });

  test('the read scope takes the rule away; a grant still opens the path', () => {
    const hidden = (path: string) => path === 'agents/closed.yaml';
    expect(configAccessLevel('agents/closed.yaml', facts([AGENT], hidden), access('person'))).toBe('none');
    const grants: FolderGrant[] = [{ path: '/Agents/closed.yaml', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(configAccessLevel('agents/closed.yaml', facts([AGENT], hidden), access('person', grants))).toBe('read');
  });

  test('a borrowed session resolves as the person it acts for, at every path, for every set of write actions', () => {
    const paths = ['agents/alpha.yaml', 'agents/alpha.md', 'skills/triage/SKILL.md', 'workflows/daily.md', 'kortix.yaml', 'agents', 'skills'];
    const grants: FolderGrant[] = [{ path: '/Config/workflows', level: 'write', principalType: 'user', principalId: 'ana' }];
    for (const writes of subsets([AGENT, SKILL, FILE])) {
      for (const path of paths) {
        expect([path, writes, configAccessLevel(path, facts(writes), access('borrowed', grants))]).toEqual([path, writes, configAccessLevel(path, facts(writes), access('person', grants))]);
      }
    }
  });
});

describe('the read terms of the rule (A4.1): /Agents reads with no action, /Skills and /Config need project.file.read', () => {
  const access = (kind: ConfigAccessFacts['kind'], fileRead?: boolean, grants: FolderGrant[] = []): ConfigAccessFacts => ({ kind, root: 'kortix.yaml', grants, ...(fileRead === undefined ? {} : { fileRead }) });
  const facts = (writes: string[], hidden: ConfigPathFacts['hidden'] = null) => ({ writes: new Set(writes), hidden });

  test('without project.file.read and below write: an agent file reads, a skill file and every other config file are none', () => {
    for (const rule of [roleRule, agentRule]) {
      expect(rule(holds(), 'agents/alpha.yaml', '/Agents/alpha.yaml', false)).toBe('read');
      expect(rule(holds(), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md', false)).toBe('none');
      expect(rule(holds(), 'workflows/daily.md', '/Config/workflows/daily.md', false)).toBe('none');
      expect(rule(holds(), 'kortix.yaml', '/Config/kortix.yaml', false)).toBe('none');
      expect(rule(holds(), 'agents/alpha.md', '/Config/agents/alpha.md', false)).toBe('none');
    }
  });

  test('a write action decides before the read term: write (manage on an agent file) with or without project.file.read', () => {
    for (const rule of [roleRule, agentRule]) {
      expect(rule(holds(AGENT), 'agents/alpha.yaml', '/Agents/alpha.yaml', false)).toBe('manage');
      expect(rule(holds(SKILL), 'skills/triage/SKILL.md', '/Skills/triage/SKILL.md', false)).toBe('write');
      expect(rule(holds(FILE), 'workflows/daily.md', '/Config/workflows/daily.md', false)).toBe('write');
    }
  });

  test('with project.file.read, or a decision point that asked its own read right (fileRead absent): read, as today', () => {
    for (const path of ['agents/alpha.yaml', 'skills/triage/SKILL.md', 'workflows/daily.md', 'kortix.yaml']) {
      expect(configAccessLevel(path, facts([]), access('person', true))).toBe('read');
      expect(configAccessLevel(path, facts([]), access('person'))).toBe('read');
      expect(configAccessLevel(path, facts([]), access('agent'))).toBe('read');
    }
    expect(configAccessLevel('workflows/daily.md', facts([]), access('person', false))).toBe('none');
    expect(configAccessLevel('workflows/daily.md', facts([]), access('agent', false))).toBe('none');
  });

  test('the usable term (`hidden`) closes the path whatever the read term; a grant opens it, and opens a path the read term closes', () => {
    const hidden = (path: string) => path.startsWith('skills/triage/');
    expect(configAccessLevel('skills/triage/SKILL.md', facts([SKILL], hidden), access('person', true))).toBe('none');
    const grants: FolderGrant[] = [
      { path: '/Skills/triage', level: 'read', principalType: 'user', principalId: 'ana' },
      { path: '/Config/workflows', level: 'read', principalType: 'user', principalId: 'ana' },
    ];
    expect(configAccessLevel('skills/triage/SKILL.md', facts([], hidden), access('person', true, grants))).toBe('read');
    expect(configAccessLevel('workflows/daily.md', facts([]), access('person', false, grants))).toBe('read');
    expect(configAccessLevel('tools/x.ts', facts([]), access('person', false, grants))).toBe('none');
  });
});

/** Every subset of `items`. */
function subsets<T>(items: T[]): T[][] {
  return items.reduce<T[][]>((all, item) => [...all, ...all.map((s) => [...s, item])], [[]]);
}

describe('flag off: today\'s function, untouched; flag on with no grant: the same write answers', () => {
  const paths = [
    'agents/alpha.yaml',
    'agents/alpha.md',
    'agents/sub/alpha.yaml',
    'agents',
    'skills/triage/SKILL.md',
    'skills',
    'workflows/daily.md',
    'tools/fetch.ts',
    'kortix.yaml',
    'config/agents/alpha.yaml',
    'config/agents/alpha.md',
    'config/skills/triage/SKILL.md',
    'config/workflows/daily.md',
    'harnesses/opencode/opencode.json',
  ];

  test('facts without `access` answer by today\'s rule: config has no manage, every path below write reads', () => {
    expect(pathLevel(config([AGENT, SKILL, FILE]), 'config', 'agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([FILE]), 'config', 'config/agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([AGENT], null, 'config/kortix.yaml'), 'config', 'config/agents/alpha.yaml')).toBe('write');
    expect(pathLevel(config([FILE], null, 'config/kortix.yaml'), 'config', 'config/agents/alpha.yaml')).toBe('read');
    expect(pathLevel(config([]), 'config', 'agents/alpha.yaml')).toBe('read');
  });

  test('for every principal kind, root and set of write actions, write or not is today\'s answer, beside a root at the top and in a folder (#14151)', () => {
    for (const root of ['kortix.yaml', 'config/kortix.yaml']) {
      for (const kind of ['person', 'service_account', 'agent', 'borrowed'] as const) {
        for (const writes of subsets([AGENT, SKILL, FILE])) {
          for (const path of paths) {
            const today = pathLevelAtLeast(pathLevel(config(writes, null, root), 'config', path), 'write');
            const on = pathLevelAtLeast(pathLevel({ config: { writes: new Set(writes), hidden: null, access: { kind, root, grants: [] } } }, 'config', path), 'write');
            expect([root, kind, writes, path, on]).toEqual([root, kind, writes, path, today]);
          }
        }
      }
    }
  });
});

describe('levelTreePath: a path of the agents folder takes its agent file\'s level', () => {
  test('the agent file, its prompt and its folder take /Agents/<n>.yaml; `agents` takes /Agents; every other path its own tree path', () => {
    expect(levelTreePath('agents/alpha.yaml', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/alpha.yml', 'kortix.yaml')).toBe('/Agents/alpha.yml');
    expect(levelTreePath('agents/alpha.md', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/alpha/prompt.md', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/sub/alpha.yaml', 'kortix.yaml')).toBe('/Agents/sub.yaml');
    expect(levelTreePath('agents', 'kortix.yaml')).toBe('/Agents');
    expect(levelTreePath('agents/.hidden', 'kortix.yaml')).toBe('/Agents');
    expect(levelTreePath('agentsmith/alpha.md', 'kortix.yaml')).toBe('/Config/agentsmith/alpha.md');
    expect(levelTreePath('skills/triage/SKILL.md', 'kortix.yaml')).toBe('/Skills/triage/SKILL.md');
    expect(levelTreePath('prompts/x.md', 'kortix.yaml')).toBe('/Config/prompts/x.md');
    // The Files tree still shows the prompt where treePath puts it.
    expect(treePath('agents/alpha.md', 'kortix.yaml')).toBe('/Config/agents/alpha.md');
    expect(levelTreeOf('/Config/agents/alpha.md', 'kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(levelTreeOf('/Config/agents', 'kortix.yaml')).toBe('/Agents');
    expect(levelTreeOf('/Config/prompts/x.md', 'kortix.yaml')).toBe('/Config/prompts/x.md');
    expect(levelTreeOf('/Agents', 'kortix.yaml')).toBe('/Agents');
  });

  test('a /Config grant never opens an agent\'s prompt; its agent file\'s grant does; the closed-agent scope hides it', () => {
    const facts = { writes: new Set<string>(), hidden: null };
    const grant = (path: string): FolderGrant[] => [{ path, level: 'write', principalType: 'user', principalId: 'ana' }];
    const person = (grants: FolderGrant[], fileRead = false): ConfigAccessFacts => ({ kind: 'person', root: 'kortix.yaml', grants, fileRead });
    for (const path of ['agents/alpha.md', 'agents/alpha/prompt.md']) {
      expect([path, configAccessLevel(path, facts, person(grant('/Config')))]).toEqual([path, 'read']);
      expect([path, configAccessLevel(path, facts, person(grant('/Config/agents')))]).toEqual([path, 'read']);
      expect([path, configAccessLevel(path, facts, person(grant('/Agents/alpha.yaml')))]).toEqual([path, 'write']);
      const hidden = { writes: new Set<string>(), hidden: () => true };
      expect([path, configAccessLevel(path, hidden, person(grant('/Config')))]).toEqual([path, 'none']);
      expect([path, configAccessLevel(path, hidden, person(grant('/Agents/alpha.yaml')))]).toEqual([path, 'write']);
    }
  });
});

describe('configPathOf: the inverse of treePath, for the Files tree', () => {
  test('every config path comes back from its tree path, for a root at the top and in a folder', () => {
    const paths: Array<[string, string]> = [
      ['agents/alpha.yaml', 'kortix.yaml'],
      ['agents/alpha.yml', 'kortix.yaml'],
      ['agents/alpha.md', 'kortix.yaml'],
      ['agents/sub/alpha.yaml', 'kortix.yaml'],
      ['skills/triage/SKILL.md', 'kortix.yaml'],
      ['skills/triage', 'kortix.yaml'],
      ['workflows/daily.md', 'kortix.yaml'],
      ['kortix.yaml', 'kortix.yaml'],
      ['config/agents/alpha.yaml', 'config/kortix.yaml'],
      ['agents/alpha.yaml', 'config/kortix.yaml'],
      ['config/kortix.yaml', 'config/kortix.yaml'],
      ['skills/triage/SKILL.md', 'config/kortix.yaml'],
    ];
    for (const [path, root] of paths) expect([path, root, configPathOf(treePath(path, root), root)]).toEqual([path, root, path]);
  });

  test('a tree path no config path maps to: null', () => {
    for (const tree of ['/Agents', '/Skills', '/Config', '/Agents/notes.md', '/Agents/sub/alpha.yaml', '/Config/agents/alpha.yaml', '/Config/skills/triage/SKILL.md', '/Config/../x', '/Project/a.md', '/agents/alpha.yaml']) {
      expect([tree, configPathOf(tree, 'kortix.yaml')]).toEqual([tree, null]);
    }
  });
});

describe('the seed invariant: a seeded agent\'s level equals its live level, at every path, for every action set', () => {
  const READ = 'project.file.read';
  // The agent is `alpha`. A skill remove also needs write on `agents` (configWriteTargets): the skill-remove target.
  const layouts: Array<{ root: string; agentFile: string; paths: string[] }> = [
    {
      root: 'kortix.yaml',
      agentFile: 'agents/alpha.yaml',
      paths: [
        'agents',
        'agents/alpha.yaml',
        'agents/alpha.md',
        'agents/alpha/prompt.md',
        'agents/beta.yaml',
        'agents/beta.md',
        ...writeTargetsOf('skills/triage/SKILL.md', 'remove'),
        'skills/triage',
        'skills',
        'prompts/x.md',
        'workflows/daily.md',
        'kortix.yaml',
      ],
    },
    {
      // A root in a folder: its agents folder is `config/agents`; the repository root's `agents` folder stays an agents folder too.
      root: 'config/kortix.yaml',
      agentFile: 'config/agents/alpha.yaml',
      paths: [
        'config/agents',
        'config/agents/alpha.yaml',
        'config/agents/alpha.md',
        'config/agents/alpha/prompt.md',
        'config/agents/beta.yaml',
        'config/agents/notes/x.yaml',
        'agents',
        'agents/alpha.md',
        ...writeTargetsOf('skills/triage/SKILL.md', 'remove'),
        'skills/triage',
        'config/skills/x.md',
        'config/workflows/daily.md',
        'prompts/x.md',
        'config/kortix.yaml',
      ],
    },
  ];
  const combos = subsets([AGENT, SKILL, FILE, READ, 'automerge']);

  for (const { root, agentFile, paths } of layouts) {
    test(`root ${root}: ${paths.length} paths × ${combos.length} action sets (agent.write, skill.write, file.write, file.read, automerge)`, () => {
      expect(levelTreePath(agentFile, root)).toBe('/Agents/alpha.yaml');
      for (const held of combos) {
        const may = (action: string) => held.includes(action);
        const automerge = held.includes('automerge');
        const seededGrants = agentSeedGrants(agentSeedLevels(may, automerge), levelTreePath(agentFile, root)).map(
          (g): FolderGrant => ({ ...g, principalType: 'agent', principalId: 'sa-alpha' }),
        );
        const seeded: ConfigAccessFacts = { kind: 'agent', root, grants: seededGrants, seeded: true };
        // The live agent rule, the automerge term included (agentSeedLevels): a write action counts with automerge only.
        const live: ConfigAccessFacts = { kind: 'agent', root, grants: [], fileRead: may(READ) };
        const liveWrites = new Set([AGENT, SKILL, FILE].filter((a) => may(a) && automerge));
        for (const path of paths) {
          const atSeed = configAccessLevel(path, { writes: new Set(held), hidden: null }, seeded);
          const atLive = configAccessLevel(path, { writes: liveWrites, hidden: null }, live);
          expect([root, path, held, atSeed]).toEqual([root, path, held, atLive]);
        }
      }
    });
  }

  test('root in a folder: its agents folder takes its agent files\' level, as `agents` does beside kortix.yaml', () => {
    const root = 'config/kortix.yaml';
    expect(levelTreePath('config/agents', root)).toBe('/Agents');
    expect(levelTreePath('config/agents/alpha.md', root)).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('config/agents/alpha/prompt.md', root)).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('config/agentsmith/a.md', root)).toBe('/Config/config/agentsmith/a.md');
    expect(levelTreeOf('/Config/config/agents/alpha.md', root)).toBe('/Agents/alpha.yaml');
    expect(treePath('config/agents/alpha.md', root)).toBe('/Config/config/agents/alpha.md');
  });
});

describe('a workspace key\'s scope caps what a config grant gives', () => {
  const grants: FolderGrant[] = [{ path: '/Config/workflows', level: 'write', principalType: 'user', principalId: 'ana' }];
  const facts = { writes: new Set<string>(), hidden: null };

  test('no key scope: the grant gives write; a scope without the write action: read at most; with it: write; without project.file.read, or refused the read by IAM: none', () => {
    const person = (keyScopes?: ConfigAccessFacts['keyScopes'], fileRead?: boolean): ConfigAccessFacts => ({
      kind: 'person',
      root: 'kortix.yaml',
      grants,
      ...(keyScopes ? { keyScopes } : {}),
      ...(fileRead === undefined ? {} : { fileRead }),
    });
    expect(configAccessLevel('workflows/x.md', facts, person())).toBe('write');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.read', 'project.gitops.push'] }))).toBe('read');
    expect(configAccessLevel('workflows/x.md', facts, person({ preset: 'read' }))).toBe('read');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.read', 'project.file.write'] }))).toBe('write');
    // A key that may not read files reads nothing through a grant, as the raw read routes (F2).
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.write'] }, false))).toBe('none');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.session.read'] }, false))).toBe('none');
    expect(configAccessLevel('workflows/x.md', facts, person({ permissions: ['project.file.read', 'project.file.write'] }, false))).toBe('none');
    // No key scope: IAM's read answer does not move a grant (S4: the grant stands for the read).
    expect(configAccessLevel('workflows/x.md', facts, person(undefined, false))).toBe('write');
    expect(grantWithinScope('write', '/Config/workflows', FILE, { permissions: ['project.file.read'] })).toBe('read');
    expect(grantWithinScope('write', '/Config/workflows', FILE, { permissions: ['workspace.read'] })).toBe('none');
    expect(grantWithinScope('read', '/Skills/triage', SKILL, { permissions: ['workspace.read'] })).toBe('none');
    expect(grantWithinScope('read', '/Config/workflows', FILE, { permissions: ['project.file.read'] }, false)).toBe('none');
    // /Agents reads with no file read (every member reads the agents): only the write action caps a grant there.
    expect(grantWithinScope('manage', '/Agents/alpha.yaml', AGENT, { permissions: ['workspace.read'] })).toBe('read');
    expect(grantWithinScope('manage', '/Agents/alpha.yaml', AGENT, null)).toBe('manage');
    expect(grantWithinScope('manage', '/Config', FILE, null, false)).toBe('manage');
  });
});

describe('configShareLevel: the read scope and the key scope', () => {
  const may = holds(AGENT, 'project.file.read');
  const person = (grants: FolderGrant[] = [], keyScopes?: ConfigAccessFacts['keyScopes']) => ({ kind: 'person' as const, grants, ...(keyScopes ? { keyScopes } : {}) });
  const self: FolderGrant[] = [{ path: '/Agents', level: 'manage', principalType: 'user', principalId: 'ana' }];

  test('a closed agent\'s file: none by the rule, a grant opens it; /Agents while an agent is closed: write by the rule, never manage', () => {
    expect(configShareLevel('/Agents/hidden.yaml', 'kortix.yaml', may, person())).toBe('manage');
    expect(configShareLevel('/Agents/hidden.yaml', 'kortix.yaml', may, person(), { closed: true, holdsClosed: false })).toBe('none');
    expect(configShareLevel('/Agents/hidden.yaml', 'kortix.yaml', may, person(self), { closed: true, holdsClosed: false })).toBe('manage');
    expect(configShareLevel('/Agents', 'kortix.yaml', may, person(), { closed: false, holdsClosed: true })).toBe('write');
    expect(configShareLevel('/Agents', 'kortix.yaml', may, person())).toBe('manage');
  });

  test('a key scope without the path\'s write action: the grant gives read at most', () => {
    expect(configShareLevel('/Agents/alpha.yaml', 'kortix.yaml', holds(), person(self, { permissions: ['workspace.read'] }))).toBe('read');
    expect(configShareLevel('/Agents/alpha.yaml', 'kortix.yaml', holds(), person(self, { permissions: [AGENT] }))).toBe('manage');
  });
});

describe('configTreeTopLevel: a top folder of the Files tree takes the rule at its config folder and its grants', () => {
  const access = (fileRead: boolean, grants: FolderGrant[] = [], kind: ConfigAccessFacts['kind'] = 'person'): ConfigAccessFacts => ({ kind, root: 'kortix.yaml', grants, fileRead });
  const tops = (writes: string[], facts: ConfigAccessFacts) => Object.fromEntries(['/Agents', '/Skills', '/Config'].map((top) => [top, configTreeTopLevel(top, new Set(writes), facts)]));

  test('the read terms of roleRule: /Agents reads with no action, /Skills and /Config with project.file.read; a write action writes', () => {
    expect(tops([AGENT, SKILL, FILE], access(true))).toEqual({ '/Agents': 'manage', '/Skills': 'write', '/Config': 'write' });
    expect(tops([], access(false))).toEqual({ '/Agents': 'read', '/Skills': 'none', '/Config': 'none' });
    expect(tops([], access(true))).toEqual({ '/Agents': 'read', '/Skills': 'read', '/Config': 'read' });
    expect(tops([SKILL], access(false))).toEqual({ '/Agents': 'read', '/Skills': 'write', '/Config': 'none' });
    // An agent's live rule is the same rule.
    expect(tops([FILE], access(false, [], 'agent'))).toEqual({ '/Agents': 'read', '/Skills': 'none', '/Config': 'write' });
  });

  test('a grant on the top folder raises it; a grant below it does not; a path below a top folder is none here', () => {
    const grants: FolderGrant[] = [
      { path: '/Config', level: 'read', principalType: 'user', principalId: 'ana' },
      { path: '/Skills/triage', level: 'write', principalType: 'user', principalId: 'ana' },
    ];
    expect(tops([], access(false, grants))).toEqual({ '/Agents': 'read', '/Skills': 'none', '/Config': 'read' });
    expect(configTreeTopLevel('/Config/kortix.yaml', new Set([FILE]), access(true))).toBe('none');
  });

  test('a seeded agent (Q5): its grants decide the top folders, its list does not; a key scope caps a grant', () => {
    const seeded = (grants: FolderGrant[] = []): ConfigAccessFacts => ({ kind: 'agent', root: 'kortix.yaml', grants, fileRead: true, seeded: true });
    expect(tops([AGENT, SKILL, FILE], seeded())).toEqual({ '/Agents': 'none', '/Skills': 'none', '/Config': 'none' });
    const grants: FolderGrant[] = [
      { path: '/Agents', level: 'read', principalType: 'agent', principalId: 'sa' },
      { path: '/Config', level: 'write', principalType: 'agent', principalId: 'sa' },
    ];
    expect(tops([AGENT, SKILL, FILE], seeded(grants))).toEqual({ '/Agents': 'read', '/Skills': 'none', '/Config': 'write' });
    // A person is not an agent: the seed moves no role rule.
    expect(tops([FILE], { ...access(true), seeded: true })).toEqual({ '/Agents': 'read', '/Skills': 'read', '/Config': 'write' });
    const configWrite: FolderGrant[] = [{ path: '/Config', level: 'write', principalType: 'user', principalId: 'ana' }];
    expect(tops([], { ...access(true, configWrite), keyScopes: { permissions: ['project.file.read'] } })['/Config']).toBe('read');
    expect(tops([], access(true, configWrite))['/Config']).toBe('write');
  });

  test('a root manifest in a folder: /Agents takes project.agent.write beside it, not project.file.write (#14151)', () => {
    const nested = (kind: ConfigAccessFacts['kind'] = 'person'): ConfigAccessFacts => ({ kind, root: 'config/kortix.yaml', grants: [], fileRead: true });
    expect(tops([AGENT], nested())).toEqual({ '/Agents': 'manage', '/Skills': 'read', '/Config': 'read' });
    expect(tops([FILE], nested())).toEqual({ '/Agents': 'read', '/Skills': 'read', '/Config': 'write' });
    expect(tops([AGENT], nested('agent'))).toEqual({ '/Agents': 'manage', '/Skills': 'read', '/Config': 'read' });
  });

  test('loadConfigTreeWrites asks each config write action once and keeps the ones IAM grants', async () => {
    const asked: string[] = [];
    const writes = await loadConfigTreeWrites(async (action) => {
      asked.push(action);
      return action !== SKILL;
    });
    expect(asked.sort()).toEqual([AGENT, FILE, SKILL].sort());
    expect([...writes].sort()).toEqual([AGENT, FILE].sort());
  });
});

describe('root in a folder (#14151): skills and agents beside it, and the repository root\'s, never take /Config\'s level', () => {
  const nested = 'config/kortix.yaml';
  const grant = (path: string, level: FolderGrant['level'] = 'write'): FolderGrant => ({ path, level, principalType: 'user', principalId: 'ana' });
  const person = (grants: FolderGrant[]): ConfigAccessFacts => ({ kind: 'person', root: nested, grants, fileRead: true });
  const none = { writes: new Set<string>(), hidden: null };

  test('levelTreePath: config/skills/** and skills/** take /Skills/**; config/agents/** and agents/** take /Agents/<n>.yaml', () => {
    expect(levelTreePath('config/skills/triage/SKILL.md', nested)).toBe('/Skills/triage/SKILL.md');
    expect(levelTreePath('config/skills', nested)).toBe('/Skills');
    expect(levelTreePath('skills/triage/SKILL.md', nested)).toBe('/Skills/triage/SKILL.md');
    expect(levelTreePath('skills', nested)).toBe('/Skills');
    expect(levelTreePath('config/agents/alpha.yaml', nested)).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('config/agents/alpha.md', nested)).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/alpha.yaml', nested)).toBe('/Agents/alpha.yaml');
    expect(levelTreePath('agents/alpha/prompt.md', nested)).toBe('/Agents/alpha.yaml');
    expect(levelTreeOf('/Config/skills/triage/SKILL.md', nested)).toBe('/Skills/triage/SKILL.md');
  });

  test('configPathOf and configTreeSource: /Skills is the skills folder beside the root; the old /Config/config/skills is no path', () => {
    expect(configPathOf('/Skills/triage/SKILL.md', nested)).toBe('config/skills/triage/SKILL.md');
    expect(configPathOf('/Agents/alpha.yaml', nested)).toBe('config/agents/alpha.yaml');
    expect(configPathOf('/Config/skills/triage/SKILL.md', nested)).toBe('skills/triage/SKILL.md');
    expect(configPathOf('/Config/config/skills/triage/SKILL.md', nested)).toBeNull();
    expect(configPathOf('/Config/config/agents/alpha.yaml', nested)).toBeNull();
  });

  test('read level (PR6b): a /Config write grant opens neither skills folder; a /Skills grant opens both', () => {
    for (const path of ['config/skills/triage/SKILL.md', 'skills/triage/SKILL.md']) {
      expect(configAccessLevel(path, none, person([grant('/Config')]))).toBe('read');
      expect(configAccessLevel(path, none, person([grant('/Skills')]))).toBe('write');
    }
    for (const path of ['config/agents/alpha.yaml', 'config/agents/alpha.md', 'agents/alpha.md']) {
      expect(configAccessLevel(path, none, person([grant('/Config')]))).toBe('read');
      expect(configAccessLevel(path, none, person([grant('/Agents/alpha.yaml')]))).toBe('write');
    }
  });

  test('write level (PR4 with PR6b): the same paths, the same answer: a /Config grant writes none of them', () => {
    for (const path of ['config/skills/triage/SKILL.md', 'skills/triage/SKILL.md', 'config/agents/alpha.md', 'agents/alpha.md', 'config/agents/alpha.yaml']) {
      expect(writeLevel(path, facts({ root: nested, may: holds(FILE), grants: [grant('/Config')] }))).toBe('read');
    }
    expect(writeLevel('skills/triage/SKILL.md', facts({ root: nested, grants: [grant('/Skills')] }))).toBe('write');
    expect(writeLevel('agents/alpha.md', facts({ root: nested, grants: [grant('/Agents/alpha.yaml')] }))).toBe('write');
  });
});

// ─── PR4: the write decision with path_access on ─────────────────────────────

const facts = (over: Partial<WriteLevelFacts> = {}): WriteLevelFacts => ({
  kind: 'person',
  root: 'kortix.yaml',
  grants: [],
  may: () => false,
  automerge: false,
  agent: null,
  holds: () => true,
  ...over,
});

describe('PR4 treeWriteAction and treeLevel: the tree path decides the action', () => {
  test('a root in a folder: config/agents/<n>.yaml is /Agents and asks project.agent.write (PR3 kept project.file.write)', () => {
    expect(treePath('config/agents/alpha.yaml', 'config/kortix.yaml')).toBe('/Agents/alpha.yaml');
    expect(treeWriteAction('/Agents/alpha.yaml', 'kortix.yaml')).toBe(AGENT);
    expect(treeLevel('/Agents/alpha.yaml', facts({ may: holds(AGENT) }))).toBe('manage');
    expect(treeLevel('/Agents/alpha.yaml', facts({ may: holds(FILE) }))).toBe('read');
    // Flag off and PR3 keep today's action for the config path.
    expect(configWriteAction('config/agents/alpha.yaml')).toBe(FILE);
  });

  test('a root in a folder (#14151): /Config paths in the agent and skill folders beside it ask their own write right, never file write', () => {
    const nested = 'config/kortix.yaml';
    expect(treePath('config/agents/alpha.md', nested)).toBe('/Config/config/agents/alpha.md');
    expect(treeWriteAction('/Config/config/agents/alpha.md', nested)).toBe(AGENT);
    expect(treeWriteAction('/Config/config/skills/triage/SKILL.md', nested)).toBe(SKILL);
    // Never looser than at the top: a top-level agents folder keeps its right beside a nested root.
    expect(treeWriteAction('/Config/agents/alpha.md', nested)).toBe(AGENT);
    // A file-only role reads them; the agent and skill roles write them.
    const fileOnly = facts({ root: nested, may: holds(FILE) });
    expect(writeLevel('config/agents/alpha.md', fileOnly)).toBe('read');
    expect(writeLevel('config/skills/triage/SKILL.md', fileOnly)).toBe('read');
    expect(writeLevel('config/workflows/daily.md', fileOnly)).toBe('write');
    // An agent's prompt takes its agent file's level (PR6b `levelTreePath`): manage with project.agent.write.
    expect(writeLevel('config/agents/alpha.md', facts({ root: nested, may: holds(AGENT) }))).toBe('manage');
    expect(writeLevel('config/skills/triage/SKILL.md', facts({ root: nested, may: holds(SKILL) }))).toBe('write');
  });

  test('/Skills asks project.skill.write; /Config the config path\'s action', () => {
    expect(treeWriteAction('/Skills/triage/SKILL.md', 'kortix.yaml')).toBe(SKILL);
    expect(treeWriteAction('/Config/workflows/daily.md', 'kortix.yaml')).toBe(FILE);
    expect(treeWriteAction('/Config/agents', 'kortix.yaml')).toBe(AGENT);
  });

  test('an agent\'s live rule writes only when it may automerge (T3); a grant still raises it', () => {
    const agent = facts({ kind: 'agent', may: holds(SKILL) });
    expect(treeLevel('/Skills/triage/SKILL.md', agent)).toBe('read');
    expect(treeLevel('/Skills/triage/SKILL.md', { ...agent, automerge: true })).toBe('write');
    expect(treeLevel('/Skills/triage/SKILL.md', { ...agent, grants: [{ path: '/Skills', level: 'write' }] })).toBe('write');
  });
});

describe('PR4 with PR6b: the write decision takes the level tree path, the seed and the key scope', () => {
  const grant = (path: string, level: FolderGrant['level'] = 'write') => ({ path, level });

  test('an agent\'s prompt takes its agent file\'s level: a /Config write grant does not write agents/<n>.md; its agent\'s grant does', () => {
    expect(writeLevel('agents/alpha.md', facts({ may: holds(FILE), grants: [grant('/Config')] }))).toBe('read');
    expect(writeLevel('agents/alpha/prompt.md', facts({ grants: [grant('/Config/agents')] }))).toBe('read');
    expect(writeLevel('agents/alpha.md', facts({ grants: [grant('/Agents/alpha.yaml')] }))).toBe('write');
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')] }))).toBe('write');
  });

  test('AD20 holds for another agent\'s prompt: an agent that does not hold it writes neither its file nor its prompt', () => {
    const writer = facts({ kind: 'agent', agent: 'me', automerge: true, may: holds(AGENT), holds: (name) => name !== 'wider' });
    expect(writeLevel('agents/wider.yaml', writer)).toBe('read');
    expect(writeLevel('agents/wider.md', writer)).toBe('read');
    expect(writeLevel('agents/wider/prompt.md', writer)).toBe('read');
    expect(writeLevel('agents/me.md', writer)).toBe('manage');
    expect(writeLevel('agents/held.md', writer)).toBe('manage');
  });

  test('a seeded agent: its grants decide, its list and automerge do not (A2.3); unseeded: the live rule', () => {
    const agent = (over: Partial<WriteLevelFacts>) => facts({ kind: 'agent', agent: 'me', automerge: true, may: holds(AGENT, SKILL, FILE), ...over });
    expect(writeLevel('workflows/daily.md', agent({}))).toBe('write');
    expect(writeLevel('workflows/daily.md', agent({ seeded: true }))).toBe('none');
    expect(writeLevel('workflows/daily.md', agent({ seeded: true, grants: [grant('/Config', 'read')] }))).toBe('read');
    expect(writeLevel('workflows/daily.md', agent({ seeded: true, grants: [grant('/Config')] }))).toBe('write');
    expect(writeLevel('agents/me.yaml', agent({ seeded: true, grants: [grant('/Agents', 'read')] }))).toBe('read');
    // A person and a service account keep their role rule on a seeded workspace.
    expect(writeLevel('workflows/daily.md', facts({ may: holds(FILE), seeded: true }))).toBe('write');
    expect(writeLevel('workflows/daily.md', facts({ kind: 'service_account', may: holds(FILE), seeded: true }))).toBe('write');
  });

  test('a key scope caps what a grant gives, at read; a rule IAM grants stays', () => {
    const scoped = { permissions: ['project.file.read'] };
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')], keyScopes: scoped }))).toBe('read');
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')], keyScopes: { permissions: ['project.file.read', FILE] } }))).toBe('write');
    // A key that may not read files: a grant gives it nothing (the save route asks project.file.read first); the rule's read stays.
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')], keyScopes: { permissions: [FILE] } }))).toBe('read');
    expect(writeLevel('workflows/daily.md', facts({ grants: [grant('/Config')] }))).toBe('write');
    expect(treeLevel('/Agents/alpha.yaml', facts({ grants: [grant('/Agents', 'manage')], keyScopes: scoped }))).toBe('read');
  });

  test('accepting a suggestion (AD17): the level of a prompt is its agent file\'s, and the key scope caps the grants', async () => {
    const req = (tree: string): SuggestionRequirements => ({ paths: [{ tree, need: 'write' }], actions: [], agents: [], skills: [] });
    const accepter = (grants: SuggestionAccepter['grants'], keyScopes?: SuggestionAccepter['keyScopes']): SuggestionAccepter => ({ grants, may: async () => false, ...(keyScopes ? { keyScopes } : {}) });
    expect(await requirementShortfall(req('/Config/agents/alpha.md'), accepter([grant('/Config')]), 'kortix.yaml')).toEqual({ tree: '/Config/agents/alpha.md', need: 'write', level: 'read' });
    expect(await requirementShortfall(req('/Config/agents/alpha.md'), accepter([grant('/Agents/alpha.yaml')]), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(req('/Config/skills/triage/SKILL.md'), accepter([grant('/Config')]), 'config/kortix.yaml')).toEqual({
      tree: '/Config/skills/triage/SKILL.md',
      need: 'write',
      level: 'read',
    });
    expect(await requirementShortfall(req('/Config/workflows/a.md'), accepter([grant('/Config')], { permissions: ['project.file.read'] }), 'kortix.yaml')).toEqual({
      tree: '/Config/workflows/a.md',
      need: 'write',
      level: 'read',
    });
  });
});

describe('PR4 writeLevel: AD26 borrowed cap and AD20 agent-on-agent', () => {
  test('AD26: a borrowed session is capped at read, whatever its rule and grants', () => {
    expect(BORROWED_CONFIG_LEVEL_CAP).toBe('read');
    const borrowed = facts({ kind: 'borrowed', may: holds(AGENT, SKILL, FILE), grants: [{ path: '/Config', level: 'manage' }] });
    for (const path of ['agents/alpha.yaml', 'skills/triage/SKILL.md', 'workflows/daily.md']) expect(writeLevel(path, borrowed)).toBe('read');
  });

  test('AD20: agent X at write on /Agents/<B>.yaml reads it when it does not hold B; its own file and a held B keep the level', () => {
    const agent = facts({ kind: 'agent', agent: 'alpha', may: holds(AGENT), automerge: true, holds: (name) => name === 'narrow' });
    expect(writeLevel('agents/alpha.yaml', agent)).toBe('manage');
    expect(writeLevel('agents/narrow.yaml', agent)).toBe('manage');
    expect(writeLevel('agents/wide.yaml', agent)).toBe('read');
  });

  test('people: no AD20 block', () => {
    expect(writeLevel('agents/wide.yaml', facts({ may: holds(AGENT), holds: () => false }))).toBe('manage');
  });
});

describe('PR4 sectionFileLevel (AD29): the root manifest takes section rights only', () => {
  test('a person and a service account: write (the sections decide); an agent: write only with automerge; borrowed: read', () => {
    expect(sectionFileLevel('person', false)).toBe('write');
    expect(sectionFileLevel('service_account', false)).toBe('write');
    expect(sectionFileLevel('agent', true)).toBe('write');
    expect(sectionFileLevel('agent', false)).toBe('read');
    expect(sectionFileLevel('borrowed', true)).toBe('read');
  });
});

describe('PR4 decideWrite: every path at its need, the first short one names the change', () => {
  const tree = (path: string) => `/Config/${path}`;
  test('all at their need: null; the first path below its need is named with both levels', () => {
    const levels: Record<string, 'read' | 'write' | 'manage'> = { a: 'write', b: 'read', c: 'read' };
    expect(decideWrite([{ path: 'a', need: 'write' }], (p) => levels[p]!, tree)).toBeNull();
    expect(decideWrite([{ path: 'a', need: 'write' }, { path: 'b', need: 'write' }, { path: 'c', need: 'write' }], (p) => levels[p]!, tree)).toEqual({
      path: 'b',
      tree: '/Config/b',
      need: 'write',
      level: 'read',
    });
  });

  test('AD13: manage needed, write held: short', () => {
    expect(decideWrite([{ path: 'a', need: 'manage' }], () => 'write', tree)).toMatchObject({ need: 'manage', level: 'write' });
    expect(decideWrite([{ path: 'a', need: 'manage' }], () => 'manage', tree)).toBeNull();
  });

  test('AD17: a merge needs SUGGESTION_ACCEPT_LEVEL on every path', () => {
    expect(SUGGESTION_ACCEPT_LEVEL).toBe('write');
    expect(decideWrite([{ path: 'a', need: 'write' }], () => 'read', tree, SUGGESTION_ACCEPT_LEVEL)).toMatchObject({ need: 'write', level: 'read' });
    expect(decideWrite([{ path: 'a', need: 'write' }], () => 'write', tree, SUGGESTION_ACCEPT_LEVEL)).toBeNull();
  });
});

describe('PR4 agentPermissionLinesChanged (AD13, T19): the raw block per file of origin', () => {
  const file = (block: string) => `agents:\n  alpha:\n${block}`;
  test('a permission line changes: true; the prompt or the model: false; key order and formatting: false', () => {
    const before = file('    prompt: hi\n    connectors: [gmail]\n    tools: all\n');
    expect(agentPermissionLinesChanged(before, file('    prompt: hello\n    connectors: [gmail]\n    tools: all\n'))).toBe(false);
    expect(agentPermissionLinesChanged(before, file('    tools: all\n    connectors:\n      - gmail\n    prompt: hi\n'))).toBe(false);
    expect(agentPermissionLinesChanged(before, file('    prompt: hi\n    connectors: [gmail, slack]\n    tools: all\n'))).toBe(true);
    // T19: lines AgentGrant does not carry still count.
    expect(agentPermissionLinesChanged(before, file('    prompt: hi\n    connectors: [gmail]\n    tools: [bash]\n'))).toBe(true);
    expect(agentPermissionLinesChanged(before, file('    prompt: hi\n    connectors: [gmail]\n    tools: all\n    commands: [deploy]\n'))).toBe(true);
  });

  test('an added agent changes them; a removed agent does not; a side that does not parse does (fail closed)', () => {
    expect(agentPermissionLinesChanged(null, file('    prompt: hi\n'))).toBe(true);
    expect(agentPermissionLinesChanged(file('    prompt: hi\n'), null)).toBe(false);
    expect(agentPermissionLinesChanged(file('    prompt: hi\n'), 'agents: [\n')).toBe(true);
  });

  test('an allowlist: run, permission, subagents, an unknown key, a retired key and every other non-content key change them; content keys do not', () => {
    const before = file('    prompt: hi\n    description: Before\n');
    // The security review's cases: a program agent's command, the tool policy, the subagent list, a key no schema knows.
    for (const line of ['run: ./deploy.sh', 'permission: { bash: allow }', 'subagents: all', 'not_a_key_yet: 1', 'env: { TOKEN: x }']) {
      expect([line, agentPermissionLinesChanged(before, file(`    prompt: hi\n    description: Before\n    ${line}\n`))]).toEqual([line, true]);
    }
    for (const line of ['timeout: 2h', 'enabled: false', 'codemode: on', 'options: { baseURL: x }', 'prompt_file: skills/x/SKILL.md', 'environment: other', 'space: ops']) {
      expect([line, agentPermissionLinesChanged(before, file(`    prompt: hi\n    description: Before\n    ${line}\n`))]).toEqual([line, true]);
    }
    // Content only: the prompt, the description, the title, the model and its tuning.
    const content = file('    prompt: changed\n    description: After\n    title: Alpha\n    model: synthetic/model\n    temperature: 0.2\n    color: blue\n    primary: true\n');
    expect(agentPermissionLinesChanged(before, content)).toBe(false);
    expect([...AGENT_CONTENT_KEYS].sort()).toEqual(['color', 'context', 'description', 'hidden', 'mode', 'model', 'primary', 'prompt', 'steps', 'temperature', 'title', 'top_p', 'variant']);
  });
});

describe('PR4c (A7.5, M4 + AD39): write may change an agent\'s skills list; adding a skill needs read on it', () => {
  const file = (block: string) => `agents:\n  alpha:\n    prompt: hi\n${block}`;
  const ROOT = 'skills:\n  triage: skills/triage\n  vault: skills/vault\n';
  /** A merged manifest: the registry and agent alpha with `skills` as written (absent: no line). */
  const merged = (skills?: string, registry = ROOT) => `${registry}agents:\n  alpha:\n    prompt: hi\n${skills === undefined ? '' : `    skills: ${skills}\n`}`;
  const added = (before: string | null, after: string | null) => skillsAdded(before, after).map((a) => `${a.agent}:${a.skill}:${a.tree}`);

  test('the skills list alone is no permission line (M4); with any other line it still is (AD13)', () => {
    expect(AGENT_WRITE_KEYS.has('skills')).toBe(true);
    expect(agentPermissionLinesChanged(file('    skills: [triage]\n'), file('    skills: [triage, vault]\n'))).toBe(false);
    expect(agentPermissionLinesChanged(file(''), file('    skills: "*"\n'))).toBe(false);
    expect(agentPermissionLinesChanged(file('    skills: [triage]\n'), file('    skills: [triage]\n    secrets: [KEY]\n'))).toBe(true);
    expect(agentPermissionLinesChanged(file('    skills: [triage]\n'), file('    skills: [vault]\n    extensions: [audit]\n'))).toBe(true);
    // An added agent still needs manage, whatever its skills.
    expect(agentPermissionLinesChanged(null, file('    skills: [triage]\n'))).toBe(true);
  });

  test('a name added to the list adds that skill; a removed or kept name adds nothing; a Kortix skill is no workspace file', () => {
    expect(added(merged('[triage]'), merged('[triage, vault]'))).toEqual(['alpha:vault:/Skills/vault']);
    expect(added(merged(), merged('[triage]'))).toEqual(['alpha:triage:/Skills/triage']);
    expect(added(merged('none'), merged('[vault]'))).toEqual(['alpha:vault:/Skills/vault']);
    expect(added(merged('[triage, vault]'), merged('[triage]'))).toEqual([]);
    expect(added(merged('[triage]'), merged('[ triage ]'))).toEqual([]);
    expect(added(merged('[triage]'), merged('[triage, kortix-cli]'))).toEqual([]);
    // A name the registry does not hold takes /Skills/<name> (the save refuses it as invalid anyway).
    expect(added(merged('[triage]'), merged('[triage, ghost]'))).toEqual(['alpha:ghost:/Skills/ghost']);
  });

  test('a list that newly selects every skill adds each registered one it did not select, and `*`: read on /Skills itself', () => {
    expect(added(merged('[triage]'), merged('"*"'))).toEqual(['alpha:vault:/Skills/vault', 'alpha:*:/Skills']);
    expect(added(merged('[triage]'), merged('all'))).toEqual(['alpha:vault:/Skills/vault', 'alpha:*:/Skills']);
    expect(added(merged('[triage]'), merged('[triage, "*"]'))).toEqual(['alpha:vault:/Skills/vault', 'alpha:*:/Skills']);
    // `{ exclude }` selects every name but those, the ones registered later too.
    expect(added(merged('[triage]'), merged('{ exclude: [vault] }'))).toEqual(['alpha:*:/Skills']);
    // Both sides open: only the names it newly selects.
    expect(added(merged('{ exclude: [vault] }'), merged('{ exclude: [] }'))).toEqual(['alpha:vault:/Skills/vault']);
    expect(added(merged('{ exclude: [vault] }'), merged('"*"'))).toEqual(['alpha:vault:/Skills/vault']);
    expect(added(merged('"*"'), merged('{ exclude: [vault] }'))).toEqual([]);
    expect(added(merged('"*"'), merged('"*"'))).toEqual([]);
  });

  test('the tree path is the skill\'s slug, as the read scope names it: a folder outside skills/ by its name, a nested one by its path', () => {
    const registry = 'skills:\n  pdf: vendor/pdf\n  deploy: skills/team/deploy\n  triage: config/skills/triage\n';
    expect(added(merged('none', registry), merged('[pdf, deploy, triage]', registry))).toEqual([
      'alpha:pdf:/Skills/pdf',
      'alpha:deploy:/Skills/team/deploy',
      'alpha:triage:/Skills/triage',
    ]);
  });

  test('an added agent adds every skill of its list; a registry change alone adds nothing to an agent; a side that does not parse fails closed', () => {
    expect(added(`${ROOT}agents: {}\n`, merged('[vault]'))).toEqual(['alpha:vault:/Skills/vault']);
    expect(added(null, merged('[vault]'))).toEqual(['alpha:vault:/Skills/vault']);
    // `*` against the registry after the change on both sides: registering a skill is the skills section's change.
    expect(added(merged('"*"'), merged('"*"', `${ROOT}  extra: skills/extra\n`))).toEqual([]);
    expect(added('agents: [\n', merged('[vault]'))).toEqual(['alpha:vault:/Skills/vault']);
    expect(added(merged('[triage]'), 'agents: [\n')).toEqual(['*:*:/Skills']);
    expect(added(merged('[triage]'), null)).toEqual([]);
  });

  test('skillReadLevel: the read terms of the rule at the skill (write action, project.file.read, IAM\'s skill rule), its grants, the seed and the key scope', () => {
    const base = { kind: 'person' as const, root: 'kortix.yaml', grants: [] as FolderGrant[], writes: NO_CONFIG_WRITES, fileRead: false, closed: false };
    expect(skillReadLevel('/Skills/vault', base)).toBe('none');
    expect(skillReadLevel('/Skills/vault', { ...base, fileRead: true })).toBe('read');
    expect(skillReadLevel('/Skills/vault', { ...base, writes: new Set([SKILL]) })).toBe('write');
    // IAM's skill rule closes the skill: the rule gives nothing, a grant still opens it.
    expect(skillReadLevel('/Skills/vault', { ...base, fileRead: true, closed: true })).toBe('none');
    const read: FolderGrant[] = [{ path: '/Skills/vault', level: 'read', principalType: 'user', principalId: 'ana' }];
    expect(skillReadLevel('/Skills/vault', { ...base, closed: true, grants: read })).toBe('read');
    expect(skillReadLevel('/Skills/triage', { ...base, grants: read })).toBe('none');
    // /Skills itself (every skill, those added later too): its rule, or a grant on it.
    expect(skillReadLevel('/Skills', { ...base, fileRead: true })).toBe('read');
    expect(skillReadLevel('/Skills', { ...base, grants: read })).toBe('none');
    // A seeded agent reads by its grants only (T10).
    expect(skillReadLevel('/Skills/vault', { ...base, kind: 'agent', seeded: true, fileRead: true })).toBe('none');
    expect(skillReadLevel('/Skills/vault', { ...base, kind: 'agent', seeded: true, grants: read })).toBe('read');
    // A key whose scope leaves project.file.read out reads no skill through a grant.
    expect(skillReadLevel('/Skills/vault', { ...base, grants: read, keyScopes: { permissions: ['project.read'] } })).toBe('none');
  });

  test('AD39 on accept: a suggestion that adds a skill asks the accepter for read on it; joins add the reads up; stored reads read back', async () => {
    const accepter = (actions: string[], grants: SuggestionAccepter['grants'] = [], closed: string[] = []): SuggestionAccepter => ({
      grants,
      may: async (action) => actions.includes(action),
      closed: async (tree) => closed.includes(tree),
    });
    const lines = { paths: [{ tree: '/Agents/alpha.yaml', need: 'write' as const }], actions: [], agents: ['alpha'], skills: [], reads: ['/Skills/vault'] };
    expect(await requirementShortfall(lines, accepter([AGENT]), 'kortix.yaml')).toEqual({ tree: '/Skills/vault', need: 'read', level: 'none' });
    expect(await requirementShortfall(lines, accepter([AGENT, 'project.file.read']), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(lines, accepter([AGENT, 'project.file.read'], [], ['/Skills/vault']), 'kortix.yaml')).toEqual({ tree: '/Skills/vault', need: 'read', level: 'none' });
    expect(await requirementShortfall(lines, accepter([AGENT], [{ path: '/Skills', level: 'read' }]), 'kortix.yaml')).toBeNull();
    // A path below its need is named before a read.
    expect(await requirementShortfall(lines, accepter([]), 'kortix.yaml')).toMatchObject({ tree: '/Agents/alpha.yaml', need: 'write' });
    const joined = joinRequirements(lines, { ...lines, reads: ['/Skills', '/Skills/vault'] });
    expect(joined.reads).toEqual(['/Skills', '/Skills/vault']);
    expect(joinRequirements({ ...lines, reads: undefined }, { ...lines, reads: undefined })).not.toHaveProperty('reads');
    expect(readRequirements(JSON.parse(JSON.stringify(lines)))).toEqual(lines);
    expect(readRequirements({ ...lines, reads: [1] })).toBeNull();
  });
});

describe('PR4 agentFileDeclarationIssue (security review 7a): an agent file declares its own agent only', () => {
  test('one agent keyed as the file: no issue; another agent, two agents or none: the issue; any other path: none', () => {
    expect(agentFileDeclarationIssue('/Agents/beta.yaml', 'agents:\n  beta:\n    prompt: hi\n')).toBeNull();
    expect(agentFileDeclarationIssue('/Agents/beta.yaml', 'agents:\n  gamma:\n    prompt: hi\n')).toContain('It declares "gamma".');
    expect(agentFileDeclarationIssue('/Agents/beta.yaml', 'agents:\n  beta: {}\n  gamma: {}\n')).toContain('It declares "beta", "gamma".');
    expect(agentFileDeclarationIssue('/Agents/beta.yaml', 'triggers: []\n')).toContain('It declares no agent.');
    expect(agentFileDeclarationIssue('/Agents/beta.yaml', null)).toBeNull();
    expect(agentFileDeclarationIssue('/Config/workflows/beta.yaml', 'agents:\n  gamma: {}\n')).toBeNull();
  });
});

describe('AD17 (security review 3): what accepting a suggestion asks, stored and tested', () => {
  const accepter = (actions: string[], grants: SuggestionAccepter['grants'] = []): SuggestionAccepter => ({ grants, may: async (action) => actions.includes(action) });
  const req = (over: Partial<SuggestionRequirements>): SuggestionRequirements => ({ paths: [], actions: [], agents: [], skills: [], ...over });

  test('a path at its need by the rule or a grant: none short; below it: that path; a section action IAM refuses: that action', async () => {
    const paths = req({ paths: [{ tree: '/Agents/alpha.yaml', need: 'write' }, { tree: '/Config/workflows/a.md', need: 'write' }] });
    expect(await requirementShortfall(paths, accepter([AGENT, FILE]), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(paths, accepter([AGENT]), 'kortix.yaml')).toEqual({ tree: '/Config/workflows/a.md', need: 'write', level: 'read' });
    expect(await requirementShortfall(paths, accepter([], [{ path: '/Agents/alpha.yaml', level: 'write' }, { path: '/Config/workflows', level: 'write' }]), 'kortix.yaml')).toBeNull();
    // AD13: a permission-line change needs manage; a write grant is short, project.agent.write (manage on /Agents) is not.
    const lines = req({ paths: [{ tree: '/Agents/alpha.yaml', need: 'manage' }] });
    expect(await requirementShortfall(lines, accepter([], [{ path: '/Agents/alpha.yaml', level: 'write' }]), 'kortix.yaml')).toEqual({ tree: '/Agents/alpha.yaml', need: 'manage', level: 'write' });
    expect(await requirementShortfall(lines, accepter([AGENT]), 'kortix.yaml')).toBeNull();
    // AD29: a root section asks its action only; a section-only accepter meets it.
    const section = req({ actions: ['project.connector.write'] });
    expect(await requirementShortfall(section, accepter(['project.connector.write']), 'kortix.yaml')).toBeNull();
    expect(await requirementShortfall(section, accepter([FILE]), 'kortix.yaml')).toEqual({ action: 'project.connector.write' });
  });

  test('a join: the joining write\'s paths take its need, the others keep theirs; actions, agents and skills add up', () => {
    const prior = req({ paths: [{ tree: '/Agents/alpha.yaml', need: 'manage' }, { tree: '/Config/a.md', need: 'write' }], actions: ['project.trigger.create'], agents: ['alpha'] });
    const next = req({ paths: [{ tree: '/Agents/alpha.yaml', need: 'write' }, { tree: '/Skills/triage', need: 'write' }], actions: ['project.connector.write'], skills: ['triage'] });
    expect(joinRequirements(prior, next)).toEqual({
      paths: [{ tree: '/Agents/alpha.yaml', need: 'write' }, { tree: '/Config/a.md', need: 'write' }, { tree: '/Skills/triage', need: 'write' }],
      actions: ['project.connector.write', 'project.trigger.create'],
      agents: ['alpha'],
      skills: ['triage'],
    });
    expect(joinRequirements(null, next)).toBe(next);
  });

  test('stored JSON reads back; any other shape: null (fail closed)', () => {
    const stored = req({ paths: [{ tree: '/Agents/alpha.yaml', need: 'manage' }], actions: ['project.trigger.create'] });
    expect(readRequirements(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(readRequirements({ paths: [{ tree: '/x', need: 'admin' }], actions: [], agents: [], skills: [] })).toBeNull();
    expect(readRequirements({ paths: [] })).toBeNull();
    expect(readRequirements(null)).toBeNull();
  });

  test('security review 6: only a person no session binds accepts a suggestion', () => {
    expect(mayAcceptSuggestion({ person: true, session: false })).toBe(true);
    expect(mayAcceptSuggestion({ person: true, session: true })).toBe(false);
    expect(mayAcceptSuggestion({ person: false, session: false })).toBe(false);
  });
});

describe('PR4 agentHoldsAgent (AD20 + AD28)', () => {
  const grant = (agent: string, over: Partial<AgentGrant> = {}): AgentGrant => ({ agent, permissions: ['project.read'], connectors: [], env: [], ...over });
  const writer = grant('alpha', { connectors: ['gmail'], env: ['ALPHA_KEY'] });
  const may = async (action: string) => action === 'project.read';
  const run = (target: Partial<AgentGrant> | undefined, configGrants: Array<{ path: string; level: 'read' | 'write' | 'manage' }> = [], writerLevel = () => 'read' as const) =>
    agentHoldsAgent({ writer, writerMayPerform: may, target: { name: 'beta', grant: target ? grant('beta', target) : undefined, configGrants }, writerLevel });

  test('T17: the target\'s grant adds nothing the writer lacks → holds; a wider secret or connector → does not', async () => {
    expect(await run({ connectors: ['gmail'], env: ['ALPHA_KEY'] })).toBe(true);
    expect(await run({ env: ['OTHER_KEY'] })).toBe(false);
    expect(await run({ connectors: ['slack'] })).toBe(false);
    expect(await run({ permissions: ['project.read', 'project.secret.write'] })).toBe(false);
    // A new agent (no grant at the base) adds nothing.
    expect(await run(undefined)).toBe(true);
  });

  test('AD28: the writer needs at least the target\'s level on each config path the target has a grant on', async () => {
    expect(AD20_COMPARES_PATH_GRANTS).toBe(true);
    const narrow = {};
    expect(await run(narrow, [{ path: '/Skills', level: 'write' }], () => 'read')).toBe(false);
    expect(
      await agentHoldsAgent({
        writer,
        writerMayPerform: may,
        target: { name: 'beta', grant: grant('beta'), configGrants: [{ path: '/Skills', level: 'write' }] },
        writerLevel: (tree) => (tree === '/Skills' ? 'write' : 'read'),
      }),
    ).toBe(true);
  });
});

describe('PR4 route gates: today\'s actions with the flag off; read on the target with it on', () => {
  test('the actions each gate asserts today, in order', () => {
    expect(configRouteGateActions('agent')).toEqual([AGENT]);
    expect(configRouteGateActions('skill')).toEqual([SKILL]);
    expect(configRouteGateActions('skill_remove')).toEqual([SKILL, AGENT]);
    expect(configRouteGateActions('file')).toEqual([FILE, 'project.gitops.push']);
  });

  test('routeReadLevel: every member reads /Agents; /Skills and /Config need project.file.read or a grant', () => {
    expect(routeReadLevel('/Agents/alpha.yaml', false, [])).toBe('read');
    expect(routeReadLevel('/Skills/triage/SKILL.md', false, [])).toBe('none');
    expect(routeReadLevel('/Skills/triage/SKILL.md', true, [])).toBe('read');
    expect(routeReadLevel('/Config/workflows/daily.md', false, [{ path: '/Config/workflows', level: 'write' }])).toBe('write');
  });
});

describe('A2.11: the read gates take the level of a person whose role lacks project.file.read', () => {
  const ROOT = 'kortix.yaml';
  test('gateReadLevel: read in /Agents (an agent prompt at its agent file), none in /Skills and /Config, raised by a grant', () => {
    expect(gateReadLevel('agents/alpha.yaml', ROOT, [])).toBe('read');
    expect(gateReadLevel('agents/alpha.md', ROOT, [])).toBe('read');
    expect(gateReadLevel('skills/triage/SKILL.md', ROOT, [])).toBe('none');
    expect(gateReadLevel('kortix.yaml', ROOT, [])).toBe('none');
    expect(gateReadLevel('workflows/daily.md', ROOT, [])).toBe('none');
    expect(gateReadLevel('skills/triage/SKILL.md', ROOT, [{ path: '/Skills/triage', level: 'read' }])).toBe('read');
    expect(gateReadLevel('workflows/daily.md', ROOT, [{ path: '/Config', level: 'write' }])).toBe('write');
  });

  test('gateReadsUnder: the whole config, an agents folder, or a folder a grant reaches into', () => {
    expect(gateReadsUnder('', ROOT, [])).toBe(true);
    expect(gateReadsUnder('agents', ROOT, [])).toBe(true);
    expect(gateReadsUnder('skills', ROOT, [])).toBe(false);
    expect(gateReadsUnder('workflows', ROOT, [])).toBe(false);
    expect(gateReadsUnder('skills', ROOT, [{ path: '/Skills/triage/SKILL.md', level: 'read' }])).toBe(true);
    // A nested root: the agents folder beside it is inside its folder.
    expect(gateReadsUnder('config', 'config/kortix.yaml', [])).toBe(true);
    expect(gateReadsUnder('skills', ROOT, [{ path: '/Agents/alpha.yaml', level: 'manage' }])).toBe(false);
  });

  test('roleRuleReadsEveryTop: only with project.file.read; configRoleRuleOthersLevel: what a plain member reads', () => {
    expect(roleRuleReadsEveryTop(true, ROOT)).toBe(true);
    expect(roleRuleReadsEveryTop(false, ROOT)).toBe(false);
    expect(['/Agents', '/Agents/alpha.yaml', '/Skills', '/Skills/triage', '/Config', '/Config/kortix.yaml'].map((tree) => configRoleRuleOthersLevel(tree, ROOT))).toEqual([
      'read',
      'read',
      'none',
      'none',
      'none',
      'none',
    ]);
  });
});
